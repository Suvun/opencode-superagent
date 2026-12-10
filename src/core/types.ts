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
  /** 投机工单没做出值得交付的东西，被无声丢掉。工作树已经删了。 */
  | "dropped"

/** `dropped` 只有投机工单能报：没人要求的事，没做出东西就不用让人知道。 */
export type ReportStatus = "progress" | "question" | "done" | "failed" | "dropped"

/** One message pushed into a running worker, from the Router or from a person. */
export interface InputRecord {
  readonly at: number
  readonly text: string
  readonly from: "router" | "person" | "watchdog"
  readonly urgent: boolean
}

/** 工单是从哪条外部事件来的。直接在 Router 会话里提的请求没有这一项。 */
export interface TicketOrigin {
  readonly source: string
  /** 同一个 PR / 同一个群话题 / 同一封邮件串：后续事件靠它找回这张工单。 */
  readonly threadKey: string
  /** 触发这张工单的那条事件的去重键。 */
  readonly triggerKey: string
}

/** 一条属于这张工单的消息重试到上限后被放弃。投递成功或被重发成功后清掉。 */
export interface DeliveryFailure {
  readonly at: number
  readonly effectID: string
  readonly error: string
}

export interface Ticket {
  readonly id: string
  readonly title: string
  /**
   * 请求的原话：用户说的，或者外部事件的正文。worker 以它为准，
   * 不是 Router 的转述。
   */
  readonly request: string
  /** Router 附的路由背景：只写归属、用户明确的限制，不写实现方案。 */
  readonly note?: string
  readonly origin?: TicketOrigin
  /** worker 干活的目录。只有按工单隔离工作目录时才有；没有就是和别人共用工作区。 */
  readonly directory?: string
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
  /**
   * worker 连续几次「回合结束了但没有汇报」。有汇报或有新输入就清零。
   * 第一次由系统直接催它汇报，再犯才上报给 Router。
   */
  readonly silentStops?: number
  /** 有消息没送到。和 state 无关：已完成的工单也可能汇报没送出去。 */
  readonly deliveryFailure?: DeliveryFailure
  /**
   * 投机工单：没人要求，按人写的规则看到外部事件后提前在后台试做。
   * 只有 `done` 会打扰人，其余结局都是无声丢弃。被 Router 接手（tell）后去掉，按普通工单对待。
   */
  readonly speculative?: true
  /** Router 派投机单时给的理由（命中了哪条规则）。接手后仍保留，用来看出它原本是投机的。 */
  readonly speculationReason?: string
  /** 为什么被丢弃（`dropped`）。worker 自己报的丢弃，原话在 `report` 里。 */
  readonly dropReason?: string
}

export interface ReportSummary {
  readonly status: ReportStatus
  readonly message: string
  readonly at: number
}

export const MAX_INPUTS = 20

export const isTerminal = (state: TicketState): boolean =>
  state === "done" || state === "failed" || state === "stopped" || state === "dropped"

export const needsPerson = (state: TicketState): boolean =>
  state === "attention" || state === "failed"

/**
 * 这张工单现在要不要人看一眼。比 `needsPerson` 多一种情况：有消息没送到——
 * 一张 done 的工单，如果「已完成」那条汇报没送到 Router，看状态是看不出来的。
 */
export const needsAttention = (ticket: Pick<Ticket, "state" | "deliveryFailure" | "speculative">): boolean =>
  needsPerson(ticket.state) || (ticket.deliveryFailure !== undefined && deliveryMatters(ticket))

/**
 * 这张工单的「有消息没送到」值不值得让人知道。投机工单只有 `done` 那条汇报是要送给人的，
 * 别的（催它汇报、Watchdog 的提醒）没送到也不该为一件没人要求的事去打扰人——时间预算到了它自己会被丢掉。
 */
export const deliveryMatters = (ticket: Pick<Ticket, "state" | "speculative">): boolean =>
  ticket.speculative !== true || ticket.state === "done"
