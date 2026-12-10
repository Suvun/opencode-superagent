/**
 * Domain types. No OpenCode API types leak in here — this file would move to
 * another host unchanged.
 */

import type { SessionReference } from "./references.js"

export type TicketState =
  /** 已派单，worker 在跑 */
  | "open"
  /** 需要人拍板：worker 提了问题，或报告卡住 */
  | "attention"
  | "done"
  | "failed"
  | "stopped"
  /**
   * 只为读旧数据保留：投机执行已经移除，新工单不会再进这个状态。
   * 存储里留下的 dropped 工单按终态对待。
   */
  | "dropped"

export type ReportStatus = "progress" | "question" | "done" | "failed"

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
  /** 提出请求的会话，也就是 Router */
  readonly parentSessionID: string
  /** 干活的会话 */
  readonly workerSessionID: string
  /** worker 在哪个项目目录里干活。全局 Router 之前建的工单没有这一项。 */
  readonly project?: string
  /**
   * 请求里用 `@session:<id>` 引用的会话。worker 只能读这里列出的会话——
   * 它拿到的是完整权限，但「读谁的对话」得是用户点了名的。
   */
  readonly references?: readonly SessionReference[]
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
export const needsAttention = (ticket: Pick<Ticket, "state" | "deliveryFailure">): boolean =>
  needsPerson(ticket.state) || ticket.deliveryFailure !== undefined
