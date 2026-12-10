/**
 * 会话状态监听：不用模型，只听宿主的 `session.status` 事件，在内存里记下每个会话
 * 现在是 idle / busy / retry、从什么时候起。
 *
 * 它补空闲钩子（`watch.ts`）的一个洞：宿主在会话被中断、或模型调用失败之后不触发
 * `experimental.idle`，于是 worker 停住了、工单还挂在 `open`，没有人知道。状态事件在这些
 * 情况下照样会来，所以在这里认：变成 idle、过一小会儿还是 idle、而钩子没来过，就是这种停法。
 *
 * 内存表也给 Watchdog 的信号用（worker 一直 busy 多久、重试多久）。只记插件启动之后的变化，
 * 重启后在下一次状态变化之前，所有会话都是「未知」。
 */
import { effectID, isDead, newEffect } from "../core/effects.js"
import { reportTarget } from "../core/routing.js"
import { onWorkerHalted } from "../core/tickets.js"
import type { ActivityEntry, ActivityStatus } from "../core/watchdog.js"
import { enqueue } from "./queue.js"
import type { Ctx } from "./sessions.js"
import { settleDropped } from "./speculation.js"
import { findByWorkerSession, getRouterRecord, listEffects, saveTicket } from "./store.js"

/** worker 变成 idle 之后等多久再判：空闲钩子和状态事件谁先到没有保证，给钩子留时间。 */
export const DEFAULT_HALT_DELAY_MS = 5_000
/** 钩子处理过的空闲，在这个时间窗内都算「处理过了」。 */
export const DEFAULT_HANDLED_GRACE_MS = 30_000

/** 读状态的那一面：Watchdog、工具只需要这些。 */
export interface ActivityView {
  get(sessionID: string): ActivityEntry | undefined
  snapshot(): ReadonlyMap<string, ActivityEntry>
}

export interface ActivityMonitor extends ActivityView {
  /** 有没有在听：订阅失败、或者事件流结束了，就是 false。 */
  listening(): boolean
  /** 空闲钩子处理了这个会话的这次空闲，状态监听不要再管。 */
  markHandled(sessionID: string): void
  stop(): Promise<void>
}

export interface ActivityOptions {
  readonly haltDelayMs?: number
  readonly handledGraceMs?: number
}

export type HaltOutcome = "not-idle" | "handled" | "not-a-worker" | "pending-input" | "ignored" | "escalated" | "dropped"

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** 从事件里取出会话 id 和状态；形状对不上就当没看见。 */
function readStatus(event: unknown): { sessionID: string; status: ActivityStatus } | undefined {
  if (typeof event !== "object" || event === null) return undefined
  const e = event as { type?: unknown; data?: { sessionID?: unknown; status?: { type?: unknown } } }
  if (e.type !== "session.status") return undefined
  const sessionID = e.data?.sessionID
  const status = e.data?.status?.type
  if (typeof sessionID !== "string") return undefined
  if (status !== "idle" && status !== "busy" && status !== "retry") return undefined
  return { sessionID, status }
}

export function startActivity(ctx: Ctx, options: ActivityOptions = {}): ActivityMonitor {
  const haltDelayMs = options.haltDelayMs ?? DEFAULT_HALT_DELAY_MS
  const graceMs = options.handledGraceMs ?? DEFAULT_HANDLED_GRACE_MS

  const states = new Map<string, ActivityEntry>()
  const handled = new Map<string, number>()
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const controller = new AbortController()
  let stopped = false
  let listening = false
  let iterator: AsyncIterator<unknown> | undefined

  const checkHalted = async (sessionID: string, idleSince: number): Promise<HaltOutcome> => {
    const entry = states.get(sessionID)
    // 这期间又跑起来了（被 tell、被催、被人叫醒），或者已经是另一次空闲：都不是这一次的事。
    if (!entry || entry.status !== "idle" || entry.since !== idleSince) return "not-idle"
    const at = handled.get(sessionID)
    if (at !== undefined && at >= idleSince - graceMs) return "handled"

    const ticket = await findByWorkerSession(ctx.storage, sessionID)
    if (!ticket) return "not-a-worker"
    // 还有消息在路上：送到之后它会再跑一轮，那一轮结束再说。
    const effects = await listEffects(ctx.storage)
    if (effects.some((effect) => effect.sessionID === sessionID && !isDead(effect))) return "pending-input"

    const now = Date.now()
    const verdict = onWorkerHalted(ticket, now)
    if (verdict.kind === "ignore") return "ignored"
    // 投机工单停住了：不上报，直接丢掉并删工作树。
    if (verdict.kind === "drop") {
      await settleDropped(ctx, verdict.ticket)
      return "dropped"
    }
    await saveTicket(ctx.storage, verdict.ticket)
    try {
      await enqueue(
        ctx.storage,
        newEffect({
          id: effectID("halted", ticket.id, now),
          kind: "wake",
          // 不叫醒 worker：停住可能是人手动停的。交给现在的 Router——派单的那个可能已经被换掉了。
          sessionID: reportTarget(await getRouterRecord(ctx.storage), ticket.parentSessionID),
          text: verdict.text,
          now,
          ticketID: ticket.id,
        }),
      )
    } catch (error) {
      // 消息没进队列就把工单改回去：否则工单停在 attention，却没有任何人被通知。
      await saveTicket(ctx.storage, ticket).catch(() => {})
      throw error
    }
    return "escalated"
  }

  const onStatus = (sessionID: string, status: ActivityStatus): void => {
    const previous = states.get(sessionID)
    if (previous?.status === status) return
    const since = Date.now()
    states.set(sessionID, { status, since })
    // 又跑起来了：之前那次空闲钩子的记录作废，下一次停住要重新判。
    if (status !== "idle") {
      handled.delete(sessionID)
      return
    }
    const timer = setTimeout(() => {
      timers.delete(timer)
      if (stopped) return
      checkHalted(sessionID, since).catch((error) => {
        console.error("[superagent] 判断 worker 是否停住时出错：", describe(error))
      })
    }, haltDelayMs)
    timers.add(timer)
  }

  const loop = (async () => {
    try {
      const iterable = ctx.event.subscribe({ types: ["session.status"], signal: controller.signal } as never)
      iterator = (iterable as AsyncIterable<unknown>)[Symbol.asyncIterator]()
      listening = true
      while (!stopped) {
        const next = await iterator.next()
        if (next.done) break
        const parsed = readStatus(next.value)
        if (parsed) onStatus(parsed.sessionID, parsed.status)
      }
    } catch (error) {
      // 停止时 abort 会让等待中的 next() 抛出来，那是正常收尾。
      if (!stopped) {
        console.error("[superagent] 会话状态监听停了，中断/模型失败后停住的 worker 不会再被发现：", describe(error))
      }
    } finally {
      listening = false
    }
  })()

  return {
    get: (sessionID) => states.get(sessionID),
    snapshot: () => new Map(states),
    listening: () => listening,
    markHandled(sessionID) {
      handled.set(sessionID, Date.now())
    },
    async stop() {
      if (stopped) return
      stopped = true
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      controller.abort()
      // return() 不 await：异步生成器在有 next() 挂着时，return 要排在它后面，可能一直不回来。
      try {
        void Promise.resolve(iterator?.return?.()).catch(() => {})
      } catch {
        // 有的实现同步就抛，不要紧。
      }
      // 宿主的事件流不一定理会 abort：最多等一小会儿，不让插件的清理卡在这里。
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([loop, new Promise((resolve) => (timer = setTimeout(resolve, 100)))])
      clearTimeout(timer)
    },
  }
}

/* worker 轨迹：给 superagent_worker_trace 用 */

export interface TraceLine {
  /** 消息类型：user / assistant / synthetic / shell / idle …… */
  readonly role: string
  /** 工具调用的名字，可能有好几个 */
  readonly tools: readonly string[]
  readonly text: string
  readonly truncated: boolean
}

export const TRACE_TEXT_LIMIT = 300

const asString = (value: unknown): string => (typeof value === "string" ? value : "")

function stringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

function clip(text: string, limit: number): { text: string; truncated: boolean } {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > limit ? { text: flat.slice(0, limit), truncated: true } : { text: flat, truncated: false }
}

/** 一个工具调用的状态里能拿到的文字：报错优先，其次是输出，最后是输入参数。 */
function toolText(state: unknown): string {
  if (typeof state !== "object" || state === null) return ""
  const s = state as { status?: unknown; error?: unknown; content?: unknown; input?: unknown }
  if (s.status === "error" && s.error !== undefined) return `出错：${stringify(s.error)}`
  if (Array.isArray(s.content)) {
    const text = s.content
      .map((part) => (typeof part === "object" && part !== null ? asString((part as { text?: unknown }).text) : ""))
      .filter(Boolean)
      .join(" ")
    if (text) return text
  }
  return s.input === undefined ? "" : `参数：${typeof s.input === "string" ? s.input : stringify(s.input)}`
}

/**
 * 把一条会话消息压成一行。字段名来自类型定义（`SessionMessageInfo`），没在真实宿主上对过，
 * 所以每一步都按「可能不是这样」来写：认不出的形状退回 JSON 截断，不抛错。
 */
export function summarizeMessage(message: unknown, limit = TRACE_TEXT_LIMIT): TraceLine {
  try {
    if (typeof message !== "object" || message === null) {
      return { role: "unknown", tools: [], ...clip(String(message), limit) }
    }
    const m = message as Record<string, unknown>
    const role = typeof m.type === "string" ? m.type : typeof m.role === "string" ? m.role : "unknown"

    if (role === "assistant" && Array.isArray(m.content)) {
      const tools: string[] = []
      const parts: string[] = []
      for (const part of m.content as unknown[]) {
        if (typeof part !== "object" || part === null) continue
        const p = part as { type?: unknown; text?: unknown; name?: unknown; state?: unknown }
        if (p.type === "text" && typeof p.text === "string") parts.push(p.text)
        else if (p.type === "tool") {
          const name = asString(p.name) || "?"
          tools.push(name)
          parts.push(`[${name}] ${toolText(p.state)}`)
        }
        // reasoning 不放：它长、而且不是 worker 实际做了什么。
      }
      if (m.error !== undefined) parts.push(`出错：${stringify(m.error)}`)
      return { role, tools, ...clip(parts.join(" "), limit) }
    }

    if (role === "shell") {
      const output = (m.output as { output?: unknown } | undefined)?.output
      return { role, tools: ["shell"], ...clip(`${asString(m.command)} → ${asString(m.status)} ${asString(output)}`, limit) }
    }

    if (role === "idle") {
      const error = m.error === undefined ? "" : ` ${stringify(m.error)}`
      return { role, tools: [], ...clip(`${asString(m.outcome)}${error}`, limit) }
    }

    if (typeof m.text === "string") return { role, tools: [], ...clip(m.text, limit) }
    return { role, tools: [], ...clip(stringify(message), limit) }
  } catch {
    return { role: "unknown", tools: [], ...clip(stringify(message), limit) }
  }
}
