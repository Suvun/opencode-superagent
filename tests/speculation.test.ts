/**
 * 投机执行的纯逻辑：dropped 的状态迁移与终态、投机工单各汇报状态怎么走、
 * 没汇报就停 / 停住的分支、时间预算、被接手、信号、提示词。
 */
import { describe, expect, it } from "vitest"

import { newEffect } from "../src/core/effects.js"
import { handoffNote } from "../src/core/routing.js"
import { formatTrigger, type Trigger } from "../src/core/source.js"
import {
  acceptsInput,
  acceptsReport,
  adoptSpeculative,
  applyReport,
  dropTicket,
  escalateByWatchdog,
  formatReport,
  isDuplicateDelivery,
  markUndelivered,
  onWorkerHalted,
  onWorkerIdle,
  openTicket,
  overBudget,
  reopenForInput,
  reportKey,
  routeReport,
  stopTicket,
} from "../src/core/tickets.js"
import { isTerminal, needsAttention, needsPerson, type ReportStatus, type Ticket, type TicketState } from "../src/core/types.js"
import { collectSignals, DEFAULT_THRESHOLDS } from "../src/core/watchdog.js"
import { routerSpeculationSection, workerAssignment } from "../src/prompts.js"

const MIN = 60_000
const T0 = 1_000_000_000

const plain = (state: TicketState = "open"): Ticket => ({
  ...openTicket({ id: "T-1", title: "修登录", request: "r", parentSessionID: "router", workerSessionID: "w-1", now: T0 }),
  state,
})

const guess = (state: TicketState = "open"): Ticket => ({
  ...openTicket({
    id: "T-2",
    title: "登录 500",
    request: "群里说登录页报 500",
    parentSessionID: "router",
    workerSessionID: "w-2",
    now: T0,
    directory: "/tmp/wt/T-2",
    speculative: true,
    speculationReason: "命中规则 1",
  }),
  state,
})

const report = (ticket: Ticket, status: ReportStatus, message = "m") => applyReport(ticket, { status, message, at: T0 + 1 })

describe("dropped：状态与终态", () => {
  it("是终态，不算需要人", () => {
    expect(isTerminal("dropped")).toBe(true)
    expect(needsPerson("dropped")).toBe(false)
    expect(needsAttention(guess("dropped"))).toBe(false)
  })

  it.each(["progress", "question", "done", "failed", "dropped"] as const)("dropped 之后什么都不收（%s）", (status) => {
    const dropped = guess("dropped")
    expect(acceptsReport(dropped, status)).toBe(false)
    expect(report(dropped, status)).toBe(dropped)
    expect(routeReport(dropped, status).kind).toBe("refuse")
  })

  it("不能补话，也不会被重新打开；stop 不改它", () => {
    const dropped = guess("dropped")
    expect(acceptsInput(dropped)).toBe(false)
    expect(reopenForInput(dropped, T0 + 1)).toBe(dropped)
    expect(stopTicket(dropped, T0 + 1)).toBe(dropped)
  })

  it("dropTicket：没结束的进 dropped 并记原因；已结束的原样返回", () => {
    expect(dropTicket(guess(), T0 + 5, "超过时间预算")).toMatchObject({
      state: "dropped",
      updatedAt: T0 + 5,
      dropReason: "超过时间预算",
    })
    const done = guess("done")
    expect(dropTicket(done, T0 + 5, "x")).toBe(done)
  })
})

describe("openTicket：投机标记", () => {
  it("只有投机工单带标记和理由", () => {
    expect(guess()).toMatchObject({ speculative: true, speculationReason: "命中规则 1" })
    expect(plain().speculative).toBeUndefined()
    expect(plain().speculationReason).toBeUndefined()
  })
})

describe("投机工单的汇报", () => {
  it("progress：只记录，状态不变", () => {
    expect(routeReport(guess(), "progress")).toEqual({ kind: "silent" })
    expect(report(guess(), "progress")).toMatchObject({ state: "open", report: { status: "progress" } })
  })

  it("question：不收，回复让它报 dropped", () => {
    const route = routeReport(guess(), "question")
    expect(route.kind).toBe("refuse")
    expect(route.kind === "refuse" && route.reason).toContain("dropped")
    expect(acceptsReport(guess(), "question")).toBe(false)
    expect(report(guess(), "question")).toEqual(guess())
  })

  it.each(["failed", "dropped"] as const)("%s：进 dropped，原话留在 report 里", (status) => {
    expect(routeReport(guess(), status)).toEqual({ kind: "drop" })
    const next = report(guess(), status, "复现不了")
    expect(next.state).toBe("dropped")
    expect(next.report).toEqual({ status, message: "复现不了", at: T0 + 1 })
    expect(next.dropReason).toContain(status)
  })

  it("done：照常投给 Router，工单进 done，标记还在", () => {
    expect(routeReport(guess(), "done")).toEqual({ kind: "deliver" })
    expect(report(guess(), "done")).toMatchObject({ state: "done", speculative: true })
  })

  it("done 之后的 failed 照普通工单转给 Router，不无声丢掉", () => {
    const done = guess("done")
    expect(routeReport(done, "failed")).toEqual({ kind: "deliver" })
    expect(report(done, "failed").state).toBe("failed")
  })

  it("重试原样再报一次 failed：判成重复（第一次已经把它带到 dropped）", () => {
    const first = { ...report(guess(), "failed", "x"), lastDelivery: reportKey("failed", "x") }
    expect(isDuplicateDelivery(first, reportKey("failed", "x"), "failed")).toBe(false)
    const dropped = { ...guess("dropped"), lastDelivery: reportKey("dropped", "x") }
    expect(isDuplicateDelivery(dropped, reportKey("dropped", "x"), "dropped")).toBe(true)
  })
})

describe("普通工单不能报 dropped", () => {
  it("不收，回复让它用 done 或 failed", () => {
    const route = routeReport(plain(), "dropped")
    expect(route.kind).toBe("refuse")
    expect(route.kind === "refuse" && route.reason).toMatch(/done.*failed/)
    expect(acceptsReport(plain(), "dropped")).toBe(false)
    expect(report(plain(), "dropped")).toEqual(plain())
  })

  it("其余状态和以前一样：都投；failed 进 failed", () => {
    for (const status of ["progress", "question", "done", "failed"] as const) {
      expect(routeReport(plain(), status)).toEqual({ kind: "deliver" })
    }
    expect(report(plain(), "failed").state).toBe("failed")
  })
})

describe("投机工单没汇报就停 / 停住", () => {
  it("第一次照常催，催的话里提 dropped、不提 question", () => {
    const verdict = onWorkerIdle(guess(), T0 + 1)
    expect(verdict.kind).toBe("nudge")
    if (verdict.kind !== "nudge") return
    expect(verdict.text).toContain("投机任务")
    expect(verdict.text).toContain("dropped")
    expect(verdict.text).not.toContain("question")
    expect(verdict.ticket.silentStops).toBe(1)
  })

  it("再犯：不上报，直接 dropped（原因「没汇报就停了」）", () => {
    const verdict = onWorkerIdle({ ...guess(), silentStops: 1 }, T0 + 2)
    expect(verdict.kind).toBe("drop")
    if (verdict.kind !== "drop") return
    expect(verdict.ticket).toMatchObject({ state: "dropped", dropReason: "没汇报就停了", updatedAt: T0 + 2 })
  })

  it("普通工单不变：再犯照样上报", () => {
    expect(onWorkerIdle({ ...plain(), silentStops: 1 }, T0 + 2).kind).toBe("escalate")
  })

  it("停住（钩子没来）：投机工单直接 dropped；普通的照样上报", () => {
    const verdict = onWorkerHalted(guess(), T0 + 3)
    expect(verdict.kind).toBe("drop")
    if (verdict.kind === "drop") expect(verdict.ticket).toMatchObject({ state: "dropped", dropReason: "停住了，没有汇报" })
    expect(onWorkerHalted(plain(), T0 + 3).kind).toBe("escalate")
  })

  it("不是 open 的不管", () => {
    expect(onWorkerIdle(guess("done"), T0).kind).toBe("ignore")
    expect(onWorkerHalted(guess("dropped"), T0).kind).toBe("ignore")
  })
})

describe("Watchdog 不上报投机工单", () => {
  it("escalateByWatchdog：投机工单一律 ignore", () => {
    expect(escalateByWatchdog(guess(), T0, "卡住了").kind).toBe("ignore")
    expect(escalateByWatchdog(plain(), T0, "卡住了").kind).toBe("escalate")
  })
})

describe("时间预算", () => {
  it("open 的投机工单，从派单起超过预算才算", () => {
    expect(overBudget(guess(), T0 + 30 * MIN, 30)).toBe(false)
    expect(overBudget(guess(), T0 + 30 * MIN + 1, 30)).toBe(true)
  })

  it("普通工单、已交付（done）、已丢弃的都不算", () => {
    expect(overBudget(plain(), T0 + 100 * MIN, 30)).toBe(false)
    expect(overBudget(guess("done"), T0 + 100 * MIN, 30)).toBe(false)
    expect(overBudget(guess("dropped"), T0 + 100 * MIN, 30)).toBe(false)
  })

  it("最近有活动也不续期：预算是总花销的上限", () => {
    expect(overBudget({ ...guess(), updatedAt: T0 + 29 * MIN }, T0 + 31 * MIN, 30)).toBe(true)
  })
})

describe("被接手", () => {
  it("去掉标记，理由留着；之后按普通工单走", () => {
    const adopted = adoptSpeculative(guess())
    expect(adopted.speculative).toBeUndefined()
    expect(adopted.speculationReason).toBe("命中规则 1")
    expect(routeReport(adopted, "question")).toEqual({ kind: "deliver" })
    expect(routeReport(adopted, "progress")).toEqual({ kind: "deliver" })
    expect(routeReport(adopted, "dropped").kind).toBe("refuse")
    expect(report(adopted, "failed").state).toBe("failed")
    expect(onWorkerIdle({ ...adopted, silentStops: 1 }, T0).kind).toBe("escalate")
    expect(overBudget(adopted, T0 + 100 * MIN, 30)).toBe(false)
  })

  it("不是投机工单原样返回", () => {
    const ticket = plain()
    expect(adoptSpeculative(ticket)).toBe(ticket)
  })
})

describe("投递失败", () => {
  const failure = { effectID: "e1", error: "会话不存在" }

  it("没结束的投机工单不拉到 attention，也不算需要人；失败照样记下", () => {
    const marked = markUndelivered(guess(), T0 + 1, failure)
    expect(marked.state).toBe("open")
    expect(marked.deliveryFailure).toMatchObject(failure)
    expect(needsAttention(marked)).toBe(false)
  })

  it("done 的投机工单（「提前做好了」没送到）照样需要人", () => {
    expect(needsAttention(markUndelivered(guess("done"), T0 + 1, failure))).toBe(true)
  })

  it("普通工单不变", () => {
    const marked = markUndelivered(plain(), T0 + 1, failure)
    expect(marked.state).toBe("attention")
    expect(needsAttention(marked)).toBe(true)
  })
})

describe("formatReport", () => {
  it("投机工单的 done：标着「提前做好了（没人要求）」，带理由和工作树，要 Router 当成提议转述", () => {
    const text = formatReport(guess("done"), "补了判空", "done")
    expect(text.split("\n")[0]).toBe("[T-2｜登录 500] 提前做好了（没人要求）")
    expect(text).toContain("命中规则 1")
    expect(text).toContain("/tmp/wt/T-2")
    expect(text).toContain("提议")
    expect(text.endsWith("补了判空")).toBe(true)
  })

  it("普通工单的 done 不变", () => {
    expect(formatReport(plain("done"), "改完了", "done")).toBe("[T-1｜修登录] 已完成\n改完了")
  })
})

describe("collectSignals：投机工单", () => {
  const collect = (tickets: Ticket[], status: "busy" | "retry") =>
    collectSignals({
      tickets,
      effects: [],
      activity: new Map(tickets.map((t) => [t.workerSessionID, { status, since: T0 }])),
      now: T0 + 60 * MIN,
      paused: false,
      thresholds: DEFAULT_THRESHOLDS,
    })

  it.each(["busy", "retry"] as const)("%s 很久：普通工单报，投机工单不报", (status) => {
    const signals = collect([plain(), guess()], status)
    expect(signals.map((s) => s.ticketID)).toEqual(["T-1"])
  })

  it("undelivered：没结束的投机工单不报，done 的照报", () => {
    const failure = { effectID: "e1", error: "x" }
    const open = markUndelivered(guess(), T0, failure)
    const done = { ...markUndelivered(guess("done"), T0, failure), id: "T-3", workerSessionID: "w-3" }
    const signals = collectSignals({
      tickets: [open, done],
      effects: [],
      activity: new Map(),
      now: T0 + MIN,
      paused: false,
      thresholds: DEFAULT_THRESHOLDS,
    })
    expect(signals).toEqual([expect.objectContaining({ kind: "undelivered", ticketID: "T-3" })])
  })

  it("queue-stuck 不受影响", () => {
    const effect = newEffect({ id: "x", kind: "wake", sessionID: "w-2", text: "t", now: T0, ticketID: "T-2" })
    const signals = collectSignals({
      tickets: [guess()],
      effects: [effect],
      activity: new Map(),
      now: T0 + 10 * MIN,
      paused: false,
      thresholds: DEFAULT_THRESHOLDS,
    })
    expect(signals.map((s) => s.kind)).toEqual(["queue-stuck"])
  })
})

describe("handoffNote：投机工单标出来", () => {
  it("新 Router 看得出哪张是没人要求的", () => {
    const note = handoffNote({ tickets: [plain(), guess()] })
    const lines = note.split("\n")
    expect(lines.find((line) => line.includes("T-2"))).toContain("投机：没人要求")
    expect(lines.find((line) => line.includes("T-1"))).not.toContain("投机")
  })
})

describe("提示词", () => {
  const TRIGGER: Trigger = { id: "m1", source: "im", threadKey: "g", title: "登录 500", body: "登录页报 500", at: T0 }

  it("formatTrigger：只有投机开着时才多一句", () => {
    expect(formatTrigger(TRIGGER, { key: "im|m1" })).not.toContain("speculative")
    const on = formatTrigger(TRIGGER, { key: "im|m1", speculation: true })
    expect(on).toContain('speculative: true')
    expect(on).toContain('trigger_id: "im|m1"')
    expect(on).toContain("拿不准就不做")
  })

  it("Router 那一节：规则逐条原样列出，说清明确请求不标投机", () => {
    const section = routerSpeculationSection(["规则甲", "规则乙"])
    expect(section).toContain("1. 规则甲\n2. 规则乙")
    expect(section).toContain("明确的请求")
    expect(section).toContain("提前做好了（没人要求）")
  })

  it("worker 派单说明：投机的多一节，普通的没有", () => {
    const base = { ticketID: "T-2", title: "登录 500", request: "登录页报 500", directory: "/tmp/wt/T-2" }
    const speculative = workerAssignment({ ...base, speculative: { reason: "命中规则 1" } })
    expect(speculative).toContain("这是一个投机任务")
    expect(speculative).toContain("命中规则 1")
    expect(speculative).toContain("不问人")
    expect(speculative).toContain("权限确认框")
    expect(speculative).toContain("报 dropped")
    expect(workerAssignment(base)).not.toContain("投机")
  })
})
