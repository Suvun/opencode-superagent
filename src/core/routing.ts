/**
 * 「谁是 Router」的记录与切换规则。纯逻辑，没有 I/O。
 *
 * Router 不再等于一个写死的会话 id：它是一个指针，可以指向新建的会话，也可以指向用户
 * 自己挑的会话。换的理由都很实际——原来的会话在界面里找不到了、上下文攒得太长、
 * 或者被聊坏了。换了之后，还在跑的工单必须跟着走：它们的汇报要投给现在的 Router，
 * 而不是派单时的那一个。
 */
import { needsAttention, isTerminal, type Ticket } from "./types.js"

export interface RouterRecord {
  /** 现在的 Router 会话。 */
  readonly current: string
  /** 当过 Router、已经被换下来的会话，旧的在前。用来认出「这张工单是 Router 派的」。 */
  readonly retired: readonly string[]
}

/** 记多少个换下来的。再早的工单，汇报会回到它当初的派单会话——那时多半早就结束了。 */
export const MAX_RETIRED = 20

/** 把 Router 指向另一个会话。原来的进 retired；换回一个旧的，就把它从 retired 里拿出来。 */
export function switchRouter(record: RouterRecord | undefined, next: string): RouterRecord {
  if (!record) return { current: next, retired: [] }
  if (record.current === next) return record
  const retired = [...record.retired.filter((id) => id !== next), record.current].slice(-MAX_RETIRED)
  return { current: next, retired }
}

export function isRetiredRouter(record: RouterRecord | undefined, sessionID: string): boolean {
  return record !== undefined && record.retired.includes(sessionID)
}

/**
 * 一张工单的汇报该投给谁。
 *
 * 派单的是 Router（现在的或换下来的）：投给现在的 Router。
 * 派单的是别的会话（有人在普通会话里直接调了 delegate）：还投给那个会话，
 * Router 换不换和它没关系。
 */
export function reportTarget(record: RouterRecord | undefined, parentSessionID: string): string {
  if (!record) return parentSessionID
  if (parentSessionID === record.current || record.retired.includes(parentSessionID)) return record.current
  return parentSessionID
}

/** 交接时内联多少张工单。更多的让新 Router 自己用工具查。 */
export const MAX_HANDOFF_TICKETS = 12

/**
 * 给新 Router 的交接说明。它没有前任的任何记忆，而手上可能有还在跑的工单——
 * 不告诉它的话，第一条汇报进来时它不知道那是什么。只给编号、短名、状态和最近汇报的第一行，
 * 全文留在工单里，用工具按需取。
 */
export function handoffNote(input: { readonly previous?: string; readonly tickets: readonly Ticket[] }): string {
  const live = input.tickets.filter((ticket) => !isTerminal(ticket.state) || needsAttention(ticket))
  const shown = live.slice(0, MAX_HANDOFF_TICKETS)
  const lines = shown.map((ticket) => {
    const last = ticket.report
      ? `最近汇报（${ticket.report.status}）：${ticket.report.message.split("\n")[0]?.slice(0, 120) ?? ""}`
      : "还没有汇报"
    const flag = needsAttention(ticket) ? "，需要人看" : ""
    // 投机工单要标出来：新 Router 没有前任的记忆，不标的话会把它当成用户交代的事。
    const speculative = ticket.speculative ? "（投机：没人要求，按规则提前在做；没结果会自己无声丢掉）" : ""
    return `- ${ticket.id}「${ticket.title}」[${ticket.state}${flag}]${speculative} ${last}`
  })
  return [
    "[交接] 你现在是这个工作区的 Router。" +
      (input.previous ? `之前的 Router 会话（${input.previous}）已经停用，它的对话你看不到。` : ""),
    live.length === 0
      ? "目前没有未结束的工单，也没有需要人看的。"
      : `手上有 ${live.length} 张要留意的工单，它们之后的汇报会投给你：`,
    ...lines,
    ...(live.length > shown.length ? [`……另有 ${live.length - shown.length} 张，用 superagent_tickets 查。`] : []),
    "细节用 superagent_ticket_detail 看。这条只是交接，不需要回复，也不要因为它去派单。",
  ].join("\n")
}
