/**
 * Watchdog 会话：由信号触发的那一层。
 *
 * 定时跑一次 tick：用 `core/watchdog.ts` 收集信号、按冷却过滤出新的；没有新的就什么都不做——
 * 不叫醒模型，一个 token 都不花。有新的才确保 Watchdog 会话存在，往投递队列里放一条 wake。
 * Watchdog 自己只能通过 superagent 工具行动（看轨迹、催一句、交给 Router），不能动手改东西。
 */
import { effectID, newEffect } from "../core/effects.js"
import {
  collectSignals,
  DEFAULT_COOLDOWN_MS,
  freshSignals,
  watchdogDigest,
  type Signal,
  type Thresholds,
} from "../core/watchdog.js"
import { WATCHDOG_AGENT_ID } from "../prompts.js"
import type { ActivityView } from "./activity.js"
import type { ModelRef } from "./models.js"
import { cloneRules, DISPATCHER_PERMISSIONS } from "./permissions.js"
import { enqueue } from "./queue.js"
import type { Ctx } from "./sessions.js"
import { getWatchdogRecord, isPaused, listEffects, listTickets, saveWatchdogRecord } from "./store.js"

export const WATCHDOG_TITLE = "⚡ Super Watchdog"

/**
 * 和 Router 用同一份规则：结构上不能动手，只读的动作放行。
 * 放行对它尤其要紧——它是被定时叫醒的，没有人在看；规则里没写的动作宿主会弹框问人，
 * 那个框没人点，它就一直卡在那里，等于没有 Watchdog。
 */
export const WATCHDOG_PERMISSIONS = [...DISPATCHER_PERMISSIONS]

export interface WatchdogOptions {
  readonly activity: ActivityView
  readonly thresholds: Thresholds
  /** 建 Watchdog 会话时用的模型。给函数的话每次建会话时现取（模型失败切换会让首选变化）。 */
  readonly model?: ModelRef | (() => ModelRef | undefined)
  readonly cooldownMs?: number
  /** 家目录：Watchdog 会话和 Router 一样住在这里，不属于任何项目。不给就建在当前实例的项目里。 */
  readonly home?: string
}

export type TickOutcome =
  | { readonly kind: "quiet"; readonly signals: number }
  | { readonly kind: "sent"; readonly sessionID: string; readonly signals: readonly Signal[] }

/** 现在有哪些信号（不管报没报过）。health 也用这一份。 */
export async function currentSignals(ctx: Ctx, options: WatchdogOptions, now: number): Promise<Signal[]> {
  return collectSignals({
    tickets: await listTickets(ctx.storage),
    effects: await listEffects(ctx.storage),
    activity: options.activity.snapshot(),
    now,
    paused: await isPaused(ctx.storage),
    thresholds: options.thresholds,
  })
}

/**
 * 存的会话还在就用它，没了（被删了、从没建过）就建一个，id 让宿主给。
 *
 * 不用派生的固定 id：固定 id 的会话建好就一直复用，仓库根提交被改写之后它会挂在旧项目下，
 * 界面里找不到（Router 踩过这个坑）。宿主给的 id，丢了就重建一个，新建的总归在当前项目下。
 */
async function ensureWatchdogSession(ctx: Ctx, stored: string | undefined, model?: ModelRef, home?: string): Promise<string> {
  if (stored) {
    try {
      await ctx.session.get({ sessionID: stored as never })
      return stored
    } catch {
      // 取不到就当它没了。瞬时错误会多建一个会话，比信号投进一个不存在的会话、谁都看不到要好。
    }
  }
  const created = await ctx.session.create({
    title: WATCHDOG_TITLE,
    agent: WATCHDOG_AGENT_ID as never,
    ...(home ? { location: { directory: home } as never } : {}),
    permissions: cloneRules(WATCHDOG_PERMISSIONS) as never,
    ...(model ? { model: model as never } : {}),
  })
  return created.id as string
}

/** 跑一次：收集 → 过滤 → 有新的才建会话、投消息。异常抛给调用方（定时器那边只记日志）。 */
export async function watchdogTick(ctx: Ctx, options: WatchdogOptions, now = Date.now()): Promise<TickOutcome> {
  const signals = await currentSignals(ctx, options, now)
  const record = await getWatchdogRecord(ctx.storage)
  const { fresh, reported } = freshSignals(signals, record.reported, now, options.cooldownMs ?? DEFAULT_COOLDOWN_MS)

  if (fresh.length === 0) {
    // 只在有指纹过期时落一次盘：消失过的信号再出现要能立刻报。不建会话，不投消息。
    if (Object.keys(reported).length !== Object.keys(record.reported).length) {
      await saveWatchdogRecord(ctx.storage, { ...record, reported })
    }
    return { kind: "quiet", signals: signals.length }
  }

  const model = typeof options.model === "function" ? options.model() : options.model
  const sessionID = await ensureWatchdogSession(ctx, record.sessionID, model, options.home)
  // 会话先记下来：就算下面入队失败，下次也不会再建一个。
  if (sessionID !== record.sessionID) await saveWatchdogRecord(ctx.storage, { ...record, sessionID })

  const tickets = await listTickets(ctx.storage)
  await enqueue(
    ctx.storage,
    newEffect({
      id: effectID("watchdog", "signals", now),
      kind: "wake",
      sessionID,
      text: watchdogDigest(fresh, tickets),
      now,
      // 不挂 ticketID：这条消息属于 Watchdog，不属于哪张工单。挂上的话 stop_ticket 会把它删掉，
      // 投递失败还会把工单标成「有消息没送到」。
    }),
  )
  // 入队成功才记「报过了」：没进队列就当没报，下一次 tick 再来。
  await saveWatchdogRecord(ctx.storage, { sessionID, reported })
  return { kind: "sent", sessionID, signals: fresh }
}

export interface WatchdogHandle {
  readonly enabled: boolean
  tick(now?: number): Promise<TickOutcome | undefined>
  stop(): void
}

/**
 * 起定时器。`intervalMinutes` 为 0 时不起：不建会话，也不叫醒任何东西
 * （状态监听照常工作，那一块不依赖这里）。tick 里的异常只记日志。
 */
export function startWatchdog(ctx: Ctx, options: WatchdogOptions & { readonly intervalMinutes: number }): WatchdogHandle {
  let running = false
  const tick = async (now?: number): Promise<TickOutcome | undefined> => {
    // 上一次还没跑完（比如宿主建会话很慢）就跳过，别叠着叫醒两次。
    if (running) return undefined
    running = true
    try {
      return await watchdogTick(ctx, options, now ?? Date.now())
    } catch (error) {
      console.error("[superagent] Watchdog 这一轮出错：", error instanceof Error ? error.message : String(error))
      return undefined
    } finally {
      running = false
    }
  }

  if (options.intervalMinutes <= 0) return { enabled: false, tick: async () => undefined, stop: () => {} }
  const timer = setInterval(() => {
    void tick()
  }, options.intervalMinutes * 60_000)
  return {
    enabled: true,
    tick,
    stop: () => clearInterval(timer),
  }
}
