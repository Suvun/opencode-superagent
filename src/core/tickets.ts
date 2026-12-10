/**
 * Pure ticket transitions: no I/O, no host API. Every function takes what it
 * needs and returns new values, so the rules are testable without OpenCode.
 */
import type { SessionReference } from "./references.js"
import {
  isTerminal,
  MAX_INPUTS,
  type InputRecord,
  type ReportStatus,
  type Ticket,
  type TicketOrigin,
  type TicketState,
} from "./types.js"

const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz"

function randomSuffix(length: number): string {
  let out = ""
  for (let i = 0; i < length; i += 1) {
    out += ALPHABET[Math.floor(Math.random() * ALPHABET.length)]
  }
  return out
}

export function newTicketID(now: number): string {
  return `T-${now.toString(36)}${randomSuffix(3)}`
}

export interface OpenTicketInput {
  readonly id: string
  readonly title: string
  readonly request: string
  readonly parentSessionID: string
  readonly workerSessionID: string
  readonly now: number
  readonly note?: string
  readonly origin?: TicketOrigin
  readonly project?: string
  readonly references?: readonly SessionReference[]
}

export function openTicket(input: OpenTicketInput): Ticket {
  return {
    id: input.id,
    title: input.title,
    request: input.request,
    ...(input.note ? { note: input.note } : {}),
    ...(input.origin ? { origin: input.origin } : {}),
    parentSessionID: input.parentSessionID,
    workerSessionID: input.workerSessionID,
    ...(input.project ? { project: input.project } : {}),
    ...(input.references && input.references.length > 0 ? { references: input.references } : {}),
    state: "open",
    createdAt: input.now,
    updatedAt: input.now,
  }
}

const STATE_AFTER: Record<ReportStatus, TicketState> = {
  progress: "open",
  question: "attention",
  done: "done",
  failed: "failed",
}

/** 这条汇报会把工单带到哪个状态。 */
function stateAfter(status: ReportStatus): TicketState {
  return STATE_AFTER[status]
}

/**
 * 这条汇报工单收不收。已结束的工单只收一种：done 之后的 failed——
 * worker 收尾时报错是有效信息。stopped 是人的决定，不能因为 worker 后补一句就翻案。
 *
 * 不收的汇报既不能改工单，也不能转给 Router：转过去等于叫醒它处理一张已经结束的单，
 * 可能触发重派。调用方两处都要用这同一个判断。
 */
export function acceptsReport(ticket: Ticket, status: ReportStatus): boolean {
  if (!isTerminal(ticket.state)) return true
  // 存储里留下的旧 dropped 工单也是终态，之后什么都不收。
  return ticket.state === "done" && status === "failed"
}

/**
 * 一条汇报怎么处理。两种去向：
 * - refuse：不收，不记录也不转；`reason` 是回给 worker 的话；
 * - deliver：记录并转给 Router。
 */
export type ReportRoute = { readonly kind: "refuse"; readonly reason: string } | { readonly kind: "deliver" }

export function routeReport(ticket: Ticket, status: ReportStatus): ReportRoute {
  if (!acceptsReport(ticket, status)) {
    return {
      kind: "refuse",
      reason: `工单 ${ticket.id} 已经结束（${ticket.state}），这条汇报没有记录，也没有转给 Router。不用再继续这个任务。`,
    }
  }
  return { kind: "deliver" }
}

/**
 * Apply a worker report. A terminal ticket ignores further reports except a
 * failure, which must never be swallowed silently.
 */
export function applyReport(
  ticket: Ticket,
  report: { status: ReportStatus; message: string; at: number },
): Ticket {
  if (!acceptsReport(ticket, report.status)) return ticket
  // 有汇报了：「没汇报就停」的计数清零。
  const { silentStops: _silentStops, ...rest } = ticket
  return {
    ...rest,
    state: stateAfter(report.status),
    updatedAt: report.at,
    report: { status: report.status, message: report.message, at: report.at },
  }
}

/**
 * Fingerprint of one report's content. Two reports with the same status and
 * text count as the same delivery, so a retried tool call does not wake the
 * Router twice.
 */
export function reportKey(status: ReportStatus, message: string): string {
  return `${status}\u0000${message}`
}

/**
 * True when this exact report has already been relayed to the Router **and**
 * relaying it again would tell the Router nothing new.
 *
 * 只比指纹不够：worker 提问 → 有人答复（工单回到 open）→ worker 原样再问一遍，
 * 指纹相同，但工单会从 open 变成 attention。这时不投，就是工单在等人、却没人被通知。
 * 所以还要求这条汇报不会改变工单状态。
 */
export function isDuplicateDelivery(ticket: Ticket, key: string, status: ReportStatus): boolean {
  return ticket.lastDelivery === key && stateAfter(status) === ticket.state
}

export function withDelivery(ticket: Ticket, key: string): Ticket {
  return { ...ticket, lastDelivery: key }
}

/** Record a message pushed into the worker; keeps only the newest inputs. */
export function withInput(
  ticket: Ticket,
  input: { at: number; text: string; from: InputRecord["from"]; urgent: boolean },
): Ticket {
  const next: InputRecord[] = [...(ticket.inputs ?? []), input]
  // 有新输入：worker 会被叫起来重新干，「没汇报就停」从头算。
  const { silentStops: _silentStops, ...rest } = ticket
  return {
    ...rest,
    updatedAt: input.at,
    inputs: next.slice(-MAX_INPUTS),
  }
}

/**
 * 能不能往这张工单里补话。只有被人停掉的不行：stopped 是人的决定，
 * 一句补充不能把它翻回来，要接着做得重新派单。
 */
export function acceptsInput(ticket: Ticket): boolean {
  // 存储里留下的旧 dropped 工单也不行：它已经结束了，没有东西可以接着做。
  return ticket.state !== "stopped" && ticket.state !== "dropped"
}

/**
 * 有输入进来，工单回到 open，worker 在原来的会话里接着干。
 * - attention：有人回答了问题；
 * - done / failed：对结果有后续要求。原会话还留着上下文，比重新派一单便宜。
 * open 和 stopped 原样返回。
 */
export function reopenForInput(ticket: Ticket, now: number): Ticket {
  if (ticket.state === "open" || ticket.state === "stopped" || ticket.state === "dropped") return ticket
  return { ...ticket, state: "open", updatedAt: now }
}

/**
 * 一条属于这张工单的消息被放弃投递了。得有人知道，而不是让工单看起来一切正常。
 *
 * 失败记在单独的字段上，不动 `report`：汇报原文是这张工单唯一的全文留底，
 * 不能被一句「投递失败」盖掉。没结束的工单同时拉到 attention（它在等的那条消息没到，
 * 自己推进不下去）；已经结束的保持原状态，靠 `deliveryFailure` 让它出现在「需要人看」里。
 */
export function markUndelivered(
  ticket: Ticket,
  now: number,
  failure: { effectID: string; error: string },
): Ticket {
  const pull = !isTerminal(ticket.state)
  return {
    ...ticket,
    ...(pull ? { state: "attention" as const } : {}),
    updatedAt: now,
    deliveryFailure: { at: now, effectID: failure.effectID, error: failure.error },
  }
}

/** 那条消息后来送到了（重发成功）：清掉标记。别的消息的失败不受影响。 */
export function clearDeliveryFailure(ticket: Ticket, effectID: string): Ticket {
  if (ticket.deliveryFailure?.effectID !== effectID) return ticket
  const { deliveryFailure: _deliveryFailure, ...rest } = ticket
  return rest
}

/* worker 没汇报就停住 */

/** 系统自己催几次。超过就上报给 Router，不无限催。 */
export const MAX_NUDGES = 1

export type IdleVerdict =
  | { readonly kind: "ignore" }
  /** 直接催 worker 汇报，不惊动 Router。 */
  | { readonly kind: "nudge"; readonly ticket: Ticket; readonly text: string }
  /** 催过了还是不汇报：拉到 attention，交给 Router。 */
  | { readonly kind: "escalate"; readonly ticket: Ticket; readonly text: string }

/**
 * worker 的回合结束了、没有后台工作在跑、也没有待处理的输入。
 *
 * 工单还是 open，说明它没有用 report 收尾就停了——不处理的话这张单永远 open，
 * 一直占着并发名额，health 还显示「在跑」。question / done / failed 之后停下是正常的，
 * 那些状态下工单已经不是 open。
 */
export function onWorkerIdle(ticket: Ticket, now: number): IdleVerdict {
  if (ticket.state !== "open") return { kind: "ignore" }
  const stops = (ticket.silentStops ?? 0) + 1
  const head = `[${ticket.id}｜${ticket.title}]`
  if (stops <= MAX_NUDGES) {
    return {
      kind: "nudge",
      ticket: { ...ticket, silentStops: stops, updatedAt: now },
      text: [
        `${head} 你的回合结束了，但这个任务还没有汇报。`,
        "做完了就用 superagent_report 报 done；需要人拍板报 question；做不下去报 failed；",
        "还没做完就接着做。不汇报的话，没有人知道这个任务现在是什么状态。",
      ].join("\n"),
    }
  }
  const last = ticket.report
    ? `最近一次汇报（${ticket.report.status}）：${ticket.report.message.split("\n")[0]?.slice(0, 200) ?? ""}`
    : "它从头到尾没有汇报过。"
  return {
    kind: "escalate",
    ticket: { ...ticket, state: "attention", silentStops: stops, updatedAt: now },
    text: [
      `${head} 没汇报就停了`,
      `worker 的回合结束了 ${stops} 次都没有汇报，催过 ${MAX_NUDGES} 次没用。${last}`,
      `用 superagent_tell 追问或给指示（会把它叫起来接着干），或者 superagent_stop_ticket 停掉。`,
    ].join("\n"),
  }
}

export type HaltVerdict =
  | { readonly kind: "ignore" }
  /** 拉到 attention，交给 Router。 */
  | { readonly kind: "escalate"; readonly ticket: Ticket; readonly text: string }

/**
 * worker 变成空闲，但空闲钩子没有来过——宿主在会话被中断、或模型调用失败之后不触发那个钩子。
 *
 * 和 `onWorkerIdle` 不同，这里不催 worker：停住可能是人在界面里手动按的停，
 * 自动把它叫起来等于跟人对着干。所以直接交给 Router，由它（或人）决定叫不叫醒。
 * `silentStops` 不动：那是「回合正常结束但没汇报」的计数，和这里是两回事。
 */
export function onWorkerHalted(ticket: Ticket, now: number, cause?: string): HaltVerdict {
  if (ticket.state !== "open") return { kind: "ignore" }
  const last = ticket.report
    ? `最近一次汇报（${ticket.report.status}）：${ticket.report.message.split("\n")[0]?.slice(0, 200) ?? ""}`
    : "它从头到尾没有汇报过。"
  return {
    kind: "escalate",
    ticket: { ...ticket, state: "attention", updatedAt: now },
    text: [
      `[${ticket.id}｜${ticket.title}] 停住了，没有汇报`,
      `worker 停下了，但不是正常收尾：${cause ?? "可能是被中断（包括有人手动停掉），也可能是模型调用失败"}。${last}`,
      "系统没有叫醒它。要它接着干用 superagent_tell（会把它叫起来），不要了就 superagent_stop_ticket。",
    ].join("\n"),
  }
}

/**
 * Watchdog 把一张工单交给 Router。已结束的不收：那上面没有要人决定的事，
 * 转过去只会叫醒 Router 处理一张结束了的单。
 *
 * 不碰 `report`：汇报原文是唯一的全文留底，Watchdog 的判断只放在投给 Router 的消息里。
 */
export type EscalateVerdict = HaltVerdict

export function escalateByWatchdog(ticket: Ticket, now: number, reason: string): EscalateVerdict {
  if (isTerminal(ticket.state)) return { kind: "ignore" }
  return {
    kind: "escalate",
    ticket: { ...ticket, state: "attention", updatedAt: now },
    text: `[${ticket.id}｜${ticket.title}] Watchdog 上报\n${reason}`,
  }
}

/** A ticket whose worker session disappeared can no longer be worked on. */
export function markFailed(ticket: Ticket, now: number, message: string): Ticket {
  return applyReport(ticket, { status: "failed", message, at: now })
}

export function stopTicket(ticket: Ticket, now: number): Ticket {
  if (isTerminal(ticket.state)) return ticket
  return { ...ticket, state: "stopped", updatedAt: now }
}

/** True when the message must wake the Router instead of waiting. */
export function isUrgent(status: ReportStatus): boolean {
  return status === "question" || status === "failed" || status === "done"
}

export function formatReport(ticket: Ticket, message: string, status: ReportStatus): string {
  const label =
    status === "question" ? "需要你决定" : status === "done" ? "已完成" : status === "failed" ? "失败了" : "进展"
  return [`[${ticket.id}｜${ticket.title}] ${label}`, message].join("\n")
}

export function resumeNote(ticket: Ticket): string {
  return [
    `[${ticket.id}｜${ticket.title}] 进程重启过，你现在是恢复后的同一个会话。`,
    `原任务：${ticket.request}`,
    "如果之前的工作已完成，用 report 汇报（status=done）；没完成就继续做；",
    "已经无法继续，用 report 报 failed 并说明卡在哪。不要重复已完成的部分。",
  ].join("\n")
}
