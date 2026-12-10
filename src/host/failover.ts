/**
 * 模型失败自动切换：挂在宿主的 `retry` 钩子上。
 *
 * 宿主每次准备重试一次失败的模型调用都会先调这个钩子，带着这次用的模型、错误和第几次重试，
 * 钩子可以改重试决定。宿主每次发请求前都会重新读会话当前选的模型（`SessionRunnerModel.select`
 * 先看会话自己的 model），所以在钩子里 `switchModel` 之后，下一次重试就用新模型。
 *
 * 只管我们的会话：worker（有工单）、现在的 Router、Watchdog。用户自己开的会话不碰。
 * 钩子按项目触发：每个项目的实例各装一个，管各自项目里的会话（见 host/global.ts）。
 */

import {
  decideFailover,
  formatModel,
  preferredModel,
  type FailoverPolicy,
  type ModelChoice,
} from "../core/failover.js"
import type { Ctx } from "./sessions.js"
import { findByWorkerSession, getRouterRecord, isWatchdogSession } from "./store.js"

export type FailoverRole = "worker" | "router" | "watchdog"

export interface FailoverConfig {
  readonly worker: readonly ModelChoice[]
  readonly router: readonly ModelChoice[]
  readonly watchdog: readonly ModelChoice[]
  readonly policy: FailoverPolicy
}

export interface FailoverEvent {
  readonly at: number
  readonly sessionID: string
  readonly role: FailoverRole
  readonly ticketID?: string
  readonly from: string
  readonly to?: string
  /** 失败原因，给人看。 */
  readonly error: string
  readonly attempt: number
  readonly outcome: "switched" | "exhausted" | "switch-failed"
}

export interface FailoverHandle {
  /** 新会话用哪个模型：配置的列表里第一个不在冷却的。没配就是 undefined（用宿主默认）。 */
  preferred(role: FailoverRole, now?: number): ModelChoice | undefined
  /** 最近的切换记录，新的在后。 */
  history(): readonly FailoverEvent[]
  /** 正在冷却的提供商 → 到什么时候。 */
  cooling(now?: number): Record<string, number>
  /** 钩子是否注册上了。宿主没有这个钩子时是 false，自动切换不生效。 */
  active(): boolean
  stop(): Promise<void>
}

const HISTORY_LIMIT = 20

/**
 * 坏掉的提供商冷却表。放在模块里而不是每个项目一份：插件模块在所有项目之间是同一份，
 * 而「中转连不上」是整台机器的事，一个项目里发现了，别的项目派新单时也该跳过它。
 */
const cooldowns = new Map<string, number>()

/** 只给测试用：清掉冷却表。 */
export function resetFailoverState(): void {
  cooldowns.clear()
}

interface RetryInput {
  readonly sessionID: string
  readonly agent?: string
  readonly model: ModelChoice
  readonly error: { readonly type: string; readonly message?: string; readonly status?: number }
  readonly attempt: number
  decision: { retry: false } | { retry: true; delay: number }
}

async function roleOf(ctx: Ctx, sessionID: string): Promise<{ role: FailoverRole; ticketID?: string } | undefined> {
  const ticket = await findByWorkerSession(ctx.storage, sessionID)
  if (ticket) return { role: "worker", ticketID: ticket.id }
  if ((await getRouterRecord(ctx.storage))?.current === sessionID) return { role: "router" }
  if (await isWatchdogSession(ctx.storage, sessionID)) return { role: "watchdog" }
  return undefined
}

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error))

export async function startFailover(ctx: Ctx, config: FailoverConfig): Promise<FailoverHandle> {
  const events: FailoverEvent[] = []
  const record = (event: FailoverEvent): void => {
    events.push(event)
    if (events.length > HISTORY_LIMIT) events.splice(0, events.length - HISTORY_LIMIT)
  }
  const candidatesOf = (role: FailoverRole): readonly ModelChoice[] => config[role]
  /**
   * 会话上一次换到了哪个模型、当时宿主的 attempt 是几。宿主的计数在一次执行里一直往上加，
   * 换了模型也不归零；不扣掉的话，新模型第一次失败就已经「过了门槛」，一次机会都没有。
   */
  const switchedAt = new Map<string, { readonly model: ModelChoice; readonly attempt: number }>()

  const onRetry = async (input: RetryInput): Promise<void> => {
    const owner = await roleOf(ctx, input.sessionID)
    if (!owner) return
    const candidates = candidatesOf(owner.role)
    if (candidates.length === 0) return
    const now = Date.now()
    // 宿主的 `attempt` 是「接下来要做的第几次尝试」：计数从 1 起，进钩子前先加一，
    // 所以第一次失败后钩子拿到的是 2（读宿主代码确认，真机上第一次失败就看到了 2）。失败次数 = attempt - 1。
    // 换过模型的话从换的那次重新算：那次的 attempt 是 A，新模型第一次失败时钩子拿到 A + 1。
    const last = switchedAt.get(input.sessionID)
    const failures =
      last && last.model.providerID === input.model.providerID && last.model.id === input.model.id && input.attempt > last.attempt
        ? input.attempt - last.attempt
        : Math.max(1, input.attempt - 1)
    const decision = decideFailover({ ...input, attempt: failures }, candidates, cooldowns, config.policy, now)
    if (decision.kind === "none") return

    cooldowns.set(decision.cool, Math.max(cooldowns.get(decision.cool) ?? 0, decision.coolUntil))
    const base = {
      at: now,
      sessionID: input.sessionID,
      role: owner.role,
      ...(owner.ticketID ? { ticketID: owner.ticketID } : {}),
      from: formatModel(input.model),
      error: `${input.error.type}${input.error.status ? ` ${input.error.status}` : ""}：${(input.error.message ?? "").slice(0, 160)}`,
      attempt: failures,
    }

    if (decision.kind === "exhausted") {
      // 没有能换的：不动宿主的重试决定。Watchdog 的「卡在重试」信号会在超过门槛后接手。
      // 同一会话连续重试时只记第一次，免得历史被同一件事刷满。
      const last = events[events.length - 1]
      if (!(last && last.sessionID === input.sessionID && last.outcome === "exhausted")) {
        record({ ...base, outcome: "exhausted" })
        console.warn(`[superagent] ${input.sessionID} 的模型 ${base.from} 连不上，候选模型也都不可用，交给宿主继续重试`)
      }
      return
    }

    try {
      await ctx.session.switchModel({ sessionID: input.sessionID as never, model: decision.to as never })
    } catch (error) {
      record({ ...base, to: formatModel(decision.to), outcome: "switch-failed" })
      console.error(`[superagent] 给 ${input.sessionID} 换模型失败：`, describe(error))
      return
    }
    switchedAt.set(input.sessionID, { model: decision.to, attempt: input.attempt })
    // 已经换了模型，不用再等宿主的退避时间。
    input.decision = { retry: true, delay: 0 }
    record({ ...base, to: formatModel(decision.to), outcome: "switched" })
    console.warn(`[superagent] ${input.sessionID}（${owner.role}）的模型 ${base.from} 失败 ${input.attempt} 次，换成 ${formatModel(decision.to)}`)
  }

  let registration: { dispose(): Promise<void> } | undefined
  try {
    registration = await ctx.session.hook("retry", (input) =>
      onRetry(input as unknown as RetryInput).catch((error) => {
        // 钩子里出错不能影响宿主自己的重试。
        console.error("[superagent] 处理模型重试时出错：", describe(error))
      }),
    )
  } catch (error) {
    console.error("[superagent] 注册模型重试钩子失败，模型失败时不会自动切换：", describe(error))
  }

  return {
    preferred: (role, now = Date.now()) => preferredModel(candidatesOf(role), cooldowns, now),
    history: () => [...events],
    cooling: (now = Date.now()) =>
      Object.fromEntries([...cooldowns.entries()].filter(([, until]) => until > now)),
    active: () => registration !== undefined,
    async stop() {
      await registration?.dispose().catch(() => {})
      registration = undefined
    },
  }
}
