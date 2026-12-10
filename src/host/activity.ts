/**
 * 会话状态监听：不用模型，只听宿主的事件流，在内存里记下每个会话现在是 idle / busy / retry、
 * 从什么时候起，并认出「不是正常收尾的停住」。
 *
 * 它补空闲钩子（`watch.ts`）的一个洞：宿主在会话被中断、或模型调用失败之后不触发
 * `experimental.idle`，于是 worker 停住了、工单还挂在 `open`，没有人知道。
 *
 * 听的是 `session.execution.*`，不是 `session.status`。类型定义里两种都有，但实测这个宿主
 * （2.5.1）一条 `session.status` 都不发——第一版听的是它，于是订阅成功、`listening` 是 true，
 * 却永远收不到任何东西：异常停住发现不了，Watchdog 的「卡住」「在重试」信号也永远不触发。
 * `session.execution.*` 是实际在发的，而且说得更准：一次执行是成功结束、失败、还是被中断
 * （连原因都带着），不用再靠「变 idle 了而钩子没来」去猜。
 *
 * 内存表也给 Watchdog 的信号用。只记插件启动之后的变化，重启后在下一次执行开始之前，
 * 所有会话都是「未知」。
 */
import { effectID, isDead, newEffect } from "../core/effects.js"
import { reportTarget } from "../core/routing.js"
import { onWorkerHalted } from "../core/tickets.js"
import type { ActivityEntry, ActivityStatus } from "../core/watchdog.js"
import { enqueue } from "./queue.js"
import type { Ctx } from "./sessions.js"
import { findByWorkerSession, getRouterRecord, listEffects, saveTicket } from "./store.js"

/**
 * 认定停住之后等多久再处理。`stop_ticket` 是先中断会话、再把工单存成 stopped——
 * 中断事件可能比工单落盘先到，马上判的话会把一张正在被停掉的工单当成异常停住上报。
 */
export const DEFAULT_HALT_DELAY_MS = 5_000

/** 读状态的那一面：Watchdog、工具只需要这些。 */
export interface ActivityView {
  get(sessionID: string): ActivityEntry | undefined
  snapshot(): ReadonlyMap<string, ActivityEntry>
}

export interface ActivityMonitor extends ActivityView {
  /** 订阅有没有建起来：订阅失败、或者事件流结束了，就是 false。建起来不等于收得到东西，看 `seen()`。 */
  listening(): boolean
  /** 一共认出过多少条会话执行事件。一直是 0，说明这个宿主不发我们听的这些事件。 */
  seen(): number
  stop(): Promise<void>
}

export interface ActivityOptions {
  readonly haltDelayMs?: number
}

export type HaltOutcome = "not-idle" | "not-a-worker" | "pending-input" | "ignored" | "escalated"

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** 我们听的事件。订阅时把它们列出来；宿主不按类型过滤也没关系，下面还会再认一遍。 */
const EVENT_TYPES = [
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.retry.scheduled",
] as const

type Reading =
  | { readonly sessionID: string; readonly kind: "started" | "succeeded" | "retry" }
  /** 不是正常收尾：`cause` 是给人看的原因。 */
  | { readonly sessionID: string; readonly kind: "halted"; readonly cause: string }
  /** 停了，但不需要管：马上会有新的一次执行，或者整个服务正在关。 */
  | { readonly sessionID: string; readonly kind: "stopped" }

function errorText(error: unknown): string {
  if (typeof error === "string") return error
  if (typeof error === "object" && error !== null) {
    const message = (error as { message?: unknown }).message
    if (typeof message === "string" && message) return message
    try {
      return JSON.stringify(error)
    } catch {
      return String(error)
    }
  }
  return String(error ?? "")
}

/** 从事件里认出会话和发生了什么；形状对不上、或者不是我们听的类型，就当没看见。 */
function readEvent(event: unknown): Reading | undefined {
  if (typeof event !== "object" || event === null) return undefined
  const e = event as { type?: unknown; data?: { sessionID?: unknown; reason?: unknown; error?: unknown } }
  const sessionID = e.data?.sessionID
  if (typeof sessionID !== "string") return undefined
  switch (e.type) {
    case "session.execution.started":
      return { sessionID, kind: "started" }
    case "session.execution.succeeded":
      return { sessionID, kind: "succeeded" }
    case "session.retry.scheduled":
      return { sessionID, kind: "retry" }
    case "session.execution.failed":
      return { sessionID, kind: "halted", cause: `模型调用失败：${errorText(e.data?.error).slice(0, 200)}` }
    case "session.execution.interrupted": {
      const reason = e.data?.reason
      // superseded：有新输入顶掉了当前这次执行，紧接着就是下一次，不是停住。
      // shutdown：服务在关，重启后的恢复会处理，这时上报也送不出去。
      if (reason === "superseded" || reason === "shutdown") return { sessionID, kind: "stopped" }
      return {
        sessionID,
        kind: "halted",
        cause: reason === "inactivity" ? "太久没有动静，被宿主中断了" : "被中断了（可能是有人手动停的）",
      }
    }
    default:
      return undefined
  }
}

export function startActivity(ctx: Ctx, options: ActivityOptions = {}): ActivityMonitor {
  const haltDelayMs = options.haltDelayMs ?? DEFAULT_HALT_DELAY_MS

  const states = new Map<string, ActivityEntry>()
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const controller = new AbortController()
  let stopped = false
  let listening = false
  let seen = 0
  let iterator: AsyncIterator<unknown> | undefined

  const checkHalted = async (sessionID: string, idleSince: number, cause: string): Promise<HaltOutcome> => {
    const entry = states.get(sessionID)
    // 这期间又跑起来了（被 tell、被人叫醒），或者已经是另一次停住：都不是这一次的事。
    if (!entry || entry.status !== "idle" || entry.since !== idleSince) return "not-idle"

    // 事件是整个服务的：不是 worker 的会话（用户自己的、Router）查不到工单，到这里就结束了。
    const ticket = await findByWorkerSession(ctx.storage, sessionID)
    if (!ticket) return "not-a-worker"
    // 还有消息在路上：送到之后它会再跑一轮，那一轮结束再说。
    const effects = await listEffects(ctx.storage)
    if (effects.some((effect) => effect.sessionID === sessionID && !isDead(effect))) return "pending-input"

    const now = Date.now()
    const verdict = onWorkerHalted(ticket, now, cause)
    if (verdict.kind === "ignore") return "ignored"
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

  const setStatus = (sessionID: string, status: ActivityStatus): number => {
    const previous = states.get(sessionID)
    // 状态没变就不动 `since`：连着几次重试，要算的是从第一次开始卡了多久。
    if (previous?.status === status) return previous.since
    const since = Date.now()
    states.set(sessionID, { status, since })
    return since
  }

  const onReading = (reading: Reading): void => {
    seen += 1
    switch (reading.kind) {
      case "started":
        setStatus(reading.sessionID, "busy")
        return
      case "retry":
        setStatus(reading.sessionID, "retry")
        return
      case "succeeded":
      case "stopped":
        // 正常收尾归空闲钩子管（没汇报就停会被它催）；这里只更新状态。
        setStatus(reading.sessionID, "idle")
        return
      case "halted": {
        const since = setStatus(reading.sessionID, "idle")
        const { sessionID, cause } = reading
        const timer = setTimeout(() => {
          timers.delete(timer)
          if (stopped) return
          checkHalted(sessionID, since, cause).catch((error) => {
            console.error("[superagent] 处理停住的 worker 时出错：", describe(error))
          })
        }, haltDelayMs)
        timers.add(timer)
      }
    }
  }

  const loop = (async () => {
    try {
      const iterable = ctx.event.subscribe({ types: [...EVENT_TYPES], signal: controller.signal } as never)
      iterator = (iterable as AsyncIterable<unknown>)[Symbol.asyncIterator]()
      listening = true
      while (!stopped) {
        const next = await iterator.next()
        if (next.done) break
        const reading = readEvent(next.value)
        if (reading) onReading(reading)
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
    seen: () => seen,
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
