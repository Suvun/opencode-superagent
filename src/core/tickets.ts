/**
 * Pure ticket transitions: no I/O, no host API. Every function takes what it
 * needs and returns new values, so the rules are testable without OpenCode.
 */
import { isTerminal, MAX_INPUTS, type InputRecord, type ReportStatus, type Ticket, type TicketState } from "./types.js"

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
}

export function openTicket(input: OpenTicketInput): Ticket {
  return {
    id: input.id,
    title: input.title,
    request: input.request,
    parentSessionID: input.parentSessionID,
    workerSessionID: input.workerSessionID,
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

/**
 * Apply a worker report. A terminal ticket ignores further reports except a
 * failure, which must never be swallowed silently.
 */
export function applyReport(
  ticket: Ticket,
  report: { status: ReportStatus; message: string; at: number },
): Ticket {
  if (isTerminal(ticket.state)) {
    // 只有 done 允许被 failed 覆盖：worker 收尾时报错是有效信息。
    // stopped 是人的决定，不能因为 worker 后补一句 failed 就翻案——
    // 否则工单会跳成「待人拍板」并叫醒 Router，可能触发重派。
    if (!(ticket.state === "done" && report.status === "failed")) return ticket
  }
  return {
    ...ticket,
    state: STATE_AFTER[report.status],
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

/** True when this exact report has already been relayed to the Router. */
export function isDuplicateDelivery(ticket: Ticket, key: string): boolean {
  return ticket.lastDelivery === key
}

export function withDelivery(ticket: Ticket, key: string): Ticket {
  return { ...ticket, lastDelivery: key }
}

/** Record a message pushed into the worker; keeps only the newest inputs. */
export function withInput(
  ticket: Ticket,
  input: { at: number; text: string; from: "router" | "person"; urgent: boolean },
): Ticket {
  const next: InputRecord[] = [...(ticket.inputs ?? []), input]
  return {
    ...ticket,
    updatedAt: input.at,
    inputs: next.slice(-MAX_INPUTS),
  }
}

/**
 * 有人回答了 attention 上的问题：工单回到 open，继续推进。
 * 只有 attention 会动，其余状态原样返回。
 */
export function reopenForInput(ticket: Ticket, now: number): Ticket {
  if (ticket.state !== "attention") return ticket
  return { ...ticket, state: "open", updatedAt: now }
}

/**
 * 投递失败时要有人知道：把工单拉到 attention，而不是让它看起来正常。
 * 已经结束的工单不动。
 */
export function markAttention(ticket: Ticket, now: number, message: string): Ticket {
  if (isTerminal(ticket.state)) return ticket
  return applyReport(ticket, { status: "question", message, at: now })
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
    status === "question"
      ? "需要你决定"
      : status === "done"
        ? "已完成"
        : status === "failed"
          ? "失败了"
          : "进展"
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
