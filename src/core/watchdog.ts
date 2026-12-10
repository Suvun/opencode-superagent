/**
 * Watchdog 的信号：什么情况值得叫醒一个模型来看一眼。纯逻辑，时间由调用方传进来。
 *
 * 分两层是为了省钱：这里的判断不用模型，每隔几分钟跑一次也不花什么；
 * 只有出现了**新的**信号，才叫醒 Watchdog 会话去看 worker 在干什么、要不要催。
 * 信号只有四种，都是程序能确定的事实，不猜「方向偏没偏」——那是 Watchdog 读轨迹之后的判断。
 */
import { isDead, type Effect } from "./effects.js"
import { deliveryMatters, type Ticket } from "./types.js"

export type ActivityStatus = "idle" | "busy" | "retry"

/** 一个会话现在的状态，以及从什么时候起是这个状态。 */
export interface ActivityEntry {
  readonly status: ActivityStatus
  readonly since: number
}

export interface Thresholds {
  /** worker 一直在跑（busy），却这么久没有汇报也没有新输入 */
  readonly stalledMinutes: number
  /** worker 停在模型重试里这么久 */
  readonly retryMinutes: number
  /** 没暂停，消息到期这么久还没投出去 */
  readonly queueStuckMinutes: number
}

export const DEFAULT_THRESHOLDS: Thresholds = { stalledMinutes: 20, retryMinutes: 5, queueStuckMinutes: 5 }

/** 同一个信号多久之内不重复上报。 */
export const DEFAULT_COOLDOWN_MS = 30 * 60_000

export type SignalKind = "stalled" | "retrying" | "undelivered" | "queue-stuck"

export interface Signal {
  readonly kind: SignalKind
  /** 稳定的指纹：同一件事每次算出来都一样，冷却靠它。 */
  readonly fingerprint: string
  readonly ticketID?: string
  /** 这个情况持续了多久 */
  readonly forMs: number
  /** 一句话说明，给人和 Watchdog 看 */
  readonly detail: string
}

export interface CollectInput {
  readonly tickets: readonly Ticket[]
  readonly effects: readonly Effect[]
  /** 会话 id → 状态。只有插件启动后收到过状态变化的会话才在里面。 */
  readonly activity: ReadonlyMap<string, ActivityEntry>
  readonly now: number
  readonly paused: boolean
  readonly thresholds: Thresholds
}

const MINUTE = 60_000

export function formatDuration(ms: number): string {
  const minutes = Math.floor(ms / MINUTE)
  if (minutes < 1) return "不到 1 分钟"
  if (minutes < 60) return `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest === 0 ? `${hours} 小时` : `${hours} 小时 ${rest} 分钟`
}

export function collectSignals(input: CollectInput): Signal[] {
  const { now, thresholds } = input
  const signals: Signal[] = []

  for (const ticket of input.tickets) {
    // 送不到的消息不管暂停与否、工单结束与否都要报：它不会自己好，而且暂停期间也没人会去看队列。
    // 投机工单例外：只有「提前做好了」那条（工单已是 done）是要送给人的，别的没送到不值得叫醒谁。
    if (ticket.deliveryFailure && deliveryMatters(ticket)) {
      signals.push({
        kind: "undelivered",
        // 带上那条消息的 id：重发之后又死了一条别的，是一件新的事。
        fingerprint: `undelivered:${ticket.id}:${ticket.deliveryFailure.effectID}`,
        ticketID: ticket.id,
        forMs: Math.max(0, now - ticket.deliveryFailure.at),
        detail: `有消息没送到：${ticket.deliveryFailure.error}`,
      })
    }

    // 暂停是人的决定，那段时间不动是正常的，别的都不报。
    if (input.paused || ticket.state !== "open") continue
    // 投机工单卡住、重试都不报：不值得为没人要求的工作叫醒一个模型。时间预算到了它会被丢掉。
    if (ticket.speculative) continue
    const activity = input.activity.get(ticket.workerSessionID)
    if (!activity) continue

    if (activity.status === "busy") {
      // 两个时间都要超过：刚被 tell 过（updatedAt 新）或者刚开始这一轮（since 新）都不算卡住。
      const quiet = now - ticket.updatedAt
      const running = now - activity.since
      const limit = thresholds.stalledMinutes * MINUTE
      if (quiet > limit && running > limit) {
        signals.push({
          kind: "stalled",
          fingerprint: `stalled:${ticket.id}`,
          ticketID: ticket.id,
          forMs: Math.min(quiet, running),
          detail: `worker 一直在跑，超过 ${thresholds.stalledMinutes} 分钟没有汇报，也没有收到新输入`,
        })
      }
    } else if (activity.status === "retry") {
      const retrying = now - activity.since
      if (retrying > thresholds.retryMinutes * MINUTE) {
        signals.push({
          kind: "retrying",
          fingerprint: `retrying:${ticket.id}`,
          ticketID: ticket.id,
          forMs: retrying,
          detail: `worker 卡在模型调用的重试里，超过 ${thresholds.retryMinutes} 分钟`,
        })
      }
    }
  }

  if (!input.paused) {
    // 到期很久还在队列里：不是某条消息的问题（那会走退避、最后变死信），是队列自己不转了。
    const limit = thresholds.queueStuckMinutes * MINUTE
    const overdue = input.effects.filter((effect) => !isDead(effect) && now - effect.nextAt > limit)
    if (overdue.length > 0) {
      const oldest = Math.min(...overdue.map((effect) => effect.nextAt))
      signals.push({
        kind: "queue-stuck",
        fingerprint: "queue-stuck",
        forMs: now - oldest,
        detail: `投递队列没在转：${overdue.length} 条消息到期超过 ${thresholds.queueStuckMinutes} 分钟还没投出去`,
      })
    }
  }

  return signals
}

/** 指纹 → 上次上报的时间，以及一共报过几次。 */
export type Reported = Readonly<Record<string, { readonly at: number; readonly times: number }>>

/** 冷却最长拉到多久。 */
export const MAX_COOLDOWN_MS = 24 * 60 * 60_000

/**
 * 同一个信号报过 `times` 次之后，下一次要等多久。每报一次翻一倍，封顶一天。
 *
 * 固定冷却不行：有的信号自己不会消失——一张已完成的工单，汇报怎么重发都送不到——
 * 那样 Watchdog 会每半小时被叫醒一次，没完没了，夜里没人看着也照烧 token。
 * 它头两三次没处理掉的事，再叫它十次也一样，所以越往后越稀。
 */
export function cooldownAfter(times: number, baseMs: number): number {
  return Math.min(baseMs * 2 ** Math.max(0, times - 1), Math.max(baseMs, MAX_COOLDOWN_MS))
}

/**
 * 挑出该报的信号：冷却期内报过的不再报。返回的 `reported` 只保留这次还在的指纹——
 * 一个信号消失又出现，是一件新的事，应该立刻报，不该被上一次的冷却挡住。
 */
export function freshSignals(
  signals: readonly Signal[],
  reported: Reported,
  now: number,
  cooldownMs: number,
): { fresh: Signal[]; reported: Record<string, { at: number; times: number }> } {
  const fresh: Signal[] = []
  const next: Record<string, { at: number; times: number }> = {}
  for (const signal of signals) {
    const last = reported[signal.fingerprint]
    if (last !== undefined && now - last.at < cooldownAfter(last.times, cooldownMs)) {
      next[signal.fingerprint] = last
      continue
    }
    fresh.push(signal)
    next[signal.fingerprint] = { at: now, times: (last?.times ?? 0) + 1 }
  }
  return { fresh, reported: next }
}

const LABEL: Record<SignalKind, string> = {
  stalled: "卡住了",
  retrying: "在重试",
  undelivered: "没送到",
  "queue-stuck": "队列不转",
}

/**
 * 投给 Watchdog 的正文。每个信号一行，只给编号、短名、状态和信号本身；
 * 汇报全文不内联——要看它自己去查，免得每次叫醒都塞一大段它未必需要的东西。
 */
export function watchdogDigest(signals: readonly Signal[], tickets: readonly Ticket[]): string {
  const byID = new Map(tickets.map((ticket) => [ticket.id, ticket]))
  const lines = signals.map((signal) => {
    const ticket = signal.ticketID ? byID.get(signal.ticketID) : undefined
    const head = ticket
      ? `${ticket.id}「${ticket.title}」[${ticket.state}]`
      : signal.ticketID
        ? `${signal.ticketID}（工单记录找不到了）`
        : "调度"
    return `- ${head} ${LABEL[signal.kind]}：${signal.detail}（已持续 ${formatDuration(signal.forMs)}）`
  })
  return [
    `[Watchdog] 程序发现 ${signals.length} 个新信号：`,
    ...lines,
    "先用 superagent_worker_trace({ ticket_id }) 看 worker 最近几步在干什么，需要时用 superagent_ticket_detail 看工单全文，再决定怎么处理。",
  ].join("\n")
}
