import { describe, expect, it } from "vitest"

import {
  MAX_HANDOFF_TICKETS,
  MAX_RETIRED,
  handoffNote,
  isRetiredRouter,
  reportTarget,
  switchRouter,
} from "../src/core/routing.js"
import { applyReport, markUndelivered, openTicket } from "../src/core/tickets.js"
import type { Ticket, TicketState } from "../src/core/types.js"

const ticket = (id: string, state: TicketState = "open"): Ticket => ({
  ...openTicket({ id, title: `标题${id}`, request: "r", parentSessionID: "p", workerSessionID: `w-${id}`, now: 1 }),
  state,
})

describe("switchRouter", () => {
  it("第一次：没有记录时直接指过去", () => {
    expect(switchRouter(undefined, "a")).toEqual({ current: "a", retired: [] })
  })

  it("换一个：原来的进 retired", () => {
    expect(switchRouter({ current: "a", retired: [] }, "b")).toEqual({ current: "b", retired: ["a"] })
  })

  it("指向自己：原样返回", () => {
    const record = { current: "a", retired: ["x"] }
    expect(switchRouter(record, "a")).toBe(record)
  })

  it("换回一个旧的：把它从 retired 里拿出来，不会既是现任又是前任", () => {
    const record = switchRouter(switchRouter({ current: "a", retired: [] }, "b"), "a")
    expect(record).toEqual({ current: "a", retired: ["b"] })
  })

  it("retired 有上限，丢最老的", () => {
    let record = switchRouter(undefined, "r0")
    for (let i = 1; i <= MAX_RETIRED + 3; i += 1) record = switchRouter(record, `r${i}`)
    expect(record.retired).toHaveLength(MAX_RETIRED)
    expect(record.retired).not.toContain("r0")
    expect(record.retired.at(-1)).toBe(`r${MAX_RETIRED + 2}`)
  })
})

describe("reportTarget：一张工单的汇报投给谁", () => {
  const record = { current: "now", retired: ["old1", "old2"] }

  it("现任 Router 派的：投给现任", () => {
    expect(reportTarget(record, "now")).toBe("now")
  })

  it("被换下来的 Router 派的：也投给现任", () => {
    expect(reportTarget(record, "old1")).toBe("now")
    expect(reportTarget(record, "old2")).toBe("now")
  })

  it("别的会话直接派的：还投给那个会话，和 Router 换不换无关", () => {
    expect(reportTarget(record, "ses_someone_else")).toBe("ses_someone_else")
  })

  it("没有记录：投给派单的会话", () => {
    expect(reportTarget(undefined, "p")).toBe("p")
  })

  it("isRetiredRouter 只认换下来的，不认现任", () => {
    expect(isRetiredRouter(record, "old1")).toBe(true)
    expect(isRetiredRouter(record, "now")).toBe(false)
    expect(isRetiredRouter(undefined, "old1")).toBe(false)
  })
})

describe("handoffNote：给新 Router 的交接说明", () => {
  it("列出没结束的工单：编号、短名、状态、最近汇报的第一行", () => {
    const reported = applyReport(ticket("T-1"), { status: "progress", message: "读完代码了\n准备改 retry.ts", at: 2 })
    const note = handoffNote({ previous: "ses_old", tickets: [reported, ticket("T-2", "done")] })

    expect(note).toContain("ses_old")
    expect(note).toContain("T-1「标题T-1」[open]")
    expect(note).toContain("读完代码了")
    expect(note).not.toContain("准备改 retry.ts")
    // 已经正常结束的不用交接。
    expect(note).not.toContain("T-2")
  })

  it("已结束但有消息没送到的工单也要交接：前任可能根本没收到那条汇报", () => {
    const undelivered = markUndelivered(ticket("T-3", "done"), 9, { effectID: "e", error: "放弃投递" })
    const note = handoffNote({ tickets: [undelivered] })
    expect(note).toContain("T-3「标题T-3」[done，需要人看]")
  })

  it("没有要留意的工单时照实说", () => {
    expect(handoffNote({ tickets: [ticket("T-1", "done"), ticket("T-2", "stopped")] })).toContain("目前没有未结束的工单")
  })

  it("太多时只内联前几张，并说明还有多少", () => {
    const many = Array.from({ length: MAX_HANDOFF_TICKETS + 4 }, (_, i) => ticket(`T-${i}`))
    const note = handoffNote({ tickets: many })
    expect(note).toContain(`T-${MAX_HANDOFF_TICKETS - 1}「`)
    expect(note).not.toContain(`T-${MAX_HANDOFF_TICKETS}「`)
    expect(note).toContain("另有 4 张")
  })

  it("明确告诉它这条不用回复、不要因此派单", () => {
    expect(handoffNote({ tickets: [] })).toContain("不要因为它去派单")
  })
})
