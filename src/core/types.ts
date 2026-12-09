/**
 * Domain types. No OpenCode API types leak in here — this file would move to
 * another host unchanged.
 */

export type TicketState =
  /** 已派单，worker 在跑 */
  | "open"
  /** 需要人拍板：worker 提了问题，或报告卡住 */
  | "attention"
  | "done"
  | "failed"
  | "stopped"

export type ReportStatus = "progress" | "question" | "done" | "failed"

/** One message pushed into a running worker, from the Router or from a person. */
export interface InputRecord {
  readonly at: number
  readonly text: string
  readonly from: "router" | "person"
  readonly urgent: boolean
}

export interface Ticket {
  readonly id: string
  readonly title: string
  readonly request: string
  /** 提出请求的会话，也就是 Router */
  readonly parentSessionID: string
  /** 干活的会话 */
  readonly workerSessionID: string
  readonly state: TicketState
  readonly createdAt: number
  readonly updatedAt: number
  /** 最近一次 worker 汇报 */
  readonly report?: ReportSummary
  /**
   * 最近一次投递给 Router 的汇报内容指纹。用来挡住重试造成的重复投递，
   * 而不是挡住内容不同的同类汇报。
   */
  readonly lastDelivery?: string
  /** 最近 20 条投进 worker 的输入 */
  readonly inputs?: readonly InputRecord[]
}

export interface ReportSummary {
  readonly status: ReportStatus
  readonly message: string
  readonly at: number
}

export const MAX_INPUTS = 20

export const isTerminal = (state: TicketState): boolean =>
  state === "done" || state === "failed" || state === "stopped"

export const needsPerson = (state: TicketState): boolean =>
  state === "attention" || state === "failed"
