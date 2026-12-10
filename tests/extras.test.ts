import { describe, expect, it } from "vitest"

import { due, failed, isDead, MAX_ATTEMPTS, newEffect, revive } from "../src/core/effects.js"
import {
  acceptsReport,
  applyReport,
  clearDeliveryFailure,
  markUndelivered,
  MAX_NUDGES,
  onWorkerIdle,
  acceptsInput,
  openTicket,
  withInput,
  reopenForInput,
  stopTicket,
} from "../src/core/tickets.js"
import { needsAttention, type Ticket, type TicketState } from "../src/core/types.js"

const ticketIn = (state: TicketState): Ticket => {
  const base = openTicket({
    id: "T-extras",
    title: "t",
    request: "r",
    parentSessionID: "p",
    workerSessionID: "w",
    now: 1,
  })
  return { ...base, state }
}

const deadEffect = () => {
  let effect = newEffect({ id: "e1", kind: "wake", sessionID: "s", text: "x", now: 1 })
  for (let i = 0; i < MAX_ATTEMPTS; i += 1) effect = failed(effect, 100 * (i + 1), `err${i}`)
  return effect
}

describe("revive", () => {
  it("把死掉的投递清回可投递状态", () => {
    const dead = deadEffect()
    expect(isDead(dead)).toBe(true)

    const back = revive(dead, 5_000)
    expect(back.attempts).toBe(0)
    expect(back.nextAt).toBe(5_000)
    expect(back.lastError).toBeUndefined()
    expect(isDead(back)).toBe(false)
  })

  it("复活后能被 due 选中", () => {
    const dead = deadEffect()
    expect(due([dead], 10_000)).toHaveLength(0) // dead 即便到期也不投
    const back = revive(dead, 5_000)
    expect(due([back], 5_000)).toHaveLength(1)
    expect(due([back], 4_999)).toHaveLength(0)
  })

  it("保留 id、kind、sessionID 与内容，只重置重试状态", () => {
    const dead = deadEffect()
    const back = revive(dead, 7)
    expect(back.id).toBe(dead.id)
    expect(back.kind).toBe(dead.kind)
    expect(back.sessionID).toBe(dead.sessionID)
    expect(back.text).toBe(dead.text)
    expect(back.createdAt).toBe(dead.createdAt)
  })
})

describe("markUndelivered：有消息被放弃投递", () => {
  const FAILURE = { effectID: "report-T-extras-1", error: "5 次尝试后放弃投递" }

  it("未结束的工单被拉到 attention，失败记在单独的字段上", () => {
    const next = markUndelivered(ticketIn("open"), 9, FAILURE)
    expect(next.state).toBe("attention")
    expect(next.deliveryFailure).toEqual({ at: 9, ...FAILURE })
    expect(next.updatedAt).toBe(9)
  })

  it("不覆盖汇报原文：那是工单上唯一的全文留底", () => {
    const asked = applyReport(ticketIn("open"), { status: "question", message: "用方案 A 还是 B？理由如下……", at: 5 })
    const next = markUndelivered(asked, 9, FAILURE)
    expect(next.report).toEqual(asked.report)
  })

  it.each(["done", "failed", "stopped"] as const)("已经结束（%s）的工单状态不变，但同样被标出来", (state) => {
    const next = markUndelivered(ticketIn(state), 9, FAILURE)
    expect(next.state).toBe(state)
    expect(next.deliveryFailure?.effectID).toBe(FAILURE.effectID)
  })

  it("needsAttention 认这个标记：done 的工单汇报没送到，也要人看", () => {
    expect(needsAttention(ticketIn("done"))).toBe(false)
    expect(needsAttention(markUndelivered(ticketIn("done"), 9, FAILURE))).toBe(true)
    expect(needsAttention(ticketIn("attention"))).toBe(true)
    expect(needsAttention(ticketIn("open"))).toBe(false)
  })

  it("那条消息重发成功后清掉标记；别的消息成功不算", () => {
    const marked = markUndelivered(ticketIn("done"), 9, FAILURE)
    expect(clearDeliveryFailure(marked, "tell-T-extras-2")).toBe(marked)
    const cleared = clearDeliveryFailure(marked, FAILURE.effectID)
    expect(cleared).not.toHaveProperty("deliveryFailure")
    expect(cleared.state).toBe("done")
  })
})

describe("reopenForInput", () => {
  it("attention 回到 open", () => {
    const next = reopenForInput(ticketIn("attention"), 9)
    expect(next.state).toBe("open")
    expect(next.updatedAt).toBe(9)
  })

  it.each(["done", "failed"] as const)("%s 也回到 open：对结果有后续，在原会话里续上", (state) => {
    const next = reopenForInput(ticketIn(state), 9)
    expect(next.state).toBe("open")
    expect(next.updatedAt).toBe(9)
  })

  it("open 和 stopped 原样返回", () => {
    for (const state of ["open", "stopped"] as const) {
      const ticket = ticketIn(state)
      expect(reopenForInput(ticket, 9)).toBe(ticket)
    }
  })

  it("acceptsInput：只有被人停掉的不收补话", () => {
    for (const state of ["open", "attention", "done", "failed"] as const) {
      expect(acceptsInput(ticketIn(state))).toBe(true)
    }
    expect(acceptsInput(ticketIn("stopped"))).toBe(false)
  })
})

describe("onWorkerIdle：worker 回合结束了但工单还是 open", () => {
  it("第一次：直接催 worker，不惊动 Router，工单仍是 open", () => {
    const verdict = onWorkerIdle(ticketIn("open"), 9)
    expect(verdict.kind).toBe("nudge")
    if (verdict.kind !== "nudge") return
    expect(verdict.ticket.state).toBe("open")
    expect(verdict.ticket.silentStops).toBe(1)
    expect(verdict.text).toContain("T-extras")
    expect(verdict.text).toContain("superagent_report")
  })

  it("催过还是不汇报：拉到 attention，交给 Router", () => {
    let ticket = ticketIn("open")
    for (let i = 0; i < MAX_NUDGES; i += 1) {
      const verdict = onWorkerIdle(ticket, 9 + i)
      expect(verdict.kind).toBe("nudge")
      if (verdict.kind === "nudge") ticket = verdict.ticket
    }
    const verdict = onWorkerIdle(ticket, 99)
    expect(verdict.kind).toBe("escalate")
    if (verdict.kind !== "escalate") return
    expect(verdict.ticket.state).toBe("attention")
    expect(verdict.text).toContain("没汇报就停了")
    expect(verdict.text).toContain("它从头到尾没有汇报过")
  })

  it("上报时带上最近一次汇报的第一行，Router 不用再查", () => {
    const reported = applyReport(ticketIn("open"), { status: "progress", message: "读完代码了\n准备改 retry.ts", at: 5 })
    const nudged = onWorkerIdle(reported, 6)
    if (nudged.kind !== "nudge") throw new Error("应该先催一次")
    const verdict = onWorkerIdle(nudged.ticket, 7)
    if (verdict.kind !== "escalate") throw new Error("应该上报")
    expect(verdict.text).toContain("读完代码了")
    expect(verdict.text).not.toContain("准备改 retry.ts")
    // 状态变了，汇报原文还在。
    expect(verdict.ticket.report).toEqual(reported.report)
  })

  it.each(["attention", "done", "failed", "stopped"] as const)("%s 的工单停下是正常的，不管", (state) => {
    expect(onWorkerIdle(ticketIn(state), 9)).toEqual({ kind: "ignore" })
  })

  it("有汇报或有新输入，计数清零：下次停住重新从催开始", () => {
    const nudged = onWorkerIdle(ticketIn("open"), 9)
    if (nudged.kind !== "nudge") throw new Error("应该先催一次")

    const afterReport = applyReport(nudged.ticket, { status: "progress", message: "还在做", at: 10 })
    expect(afterReport).not.toHaveProperty("silentStops")
    expect(onWorkerIdle(afterReport, 11).kind).toBe("nudge")

    const afterInput = withInput(nudged.ticket, { at: 10, text: "先做 A", from: "router", urgent: true })
    expect(afterInput).not.toHaveProperty("silentStops")
    expect(onWorkerIdle(afterInput, 11).kind).toBe("nudge")
  })
})

describe("终态工单的报告规则", () => {
  it("stopped 不会被 worker 后补的 failed 翻案", () => {
    const stopped = stopTicket(ticketIn("open"), 5)
    const next = applyReport(stopped, { status: "failed", message: "收尾报错", at: 6 })
    expect(next).toBe(stopped)
    expect(next.state).toBe("stopped")
  })

  it("stopped 也不会被 done 改动", () => {
    const stopped = stopTicket(ticketIn("open"), 5)
    expect(applyReport(stopped, { status: "done", message: "好了", at: 6 })).toBe(stopped)
  })

  it("done 允许被 failed 覆盖", () => {
    const done = ticketIn("done")
    const next = applyReport(done, { status: "failed", message: "其实是坏的", at: 6 })
    expect(next.state).toBe("failed")
    expect(next.report?.status).toBe("failed")
  })

  it("failed 之后不再变", () => {
    const failedTicket = ticketIn("failed")
    expect(applyReport(failedTicket, { status: "done", message: "其实好了", at: 6 })).toBe(failedTicket)
  })
})

describe("acceptsReport：工单收不收这条汇报", () => {
  const STATUSES = ["progress", "question", "done", "failed"] as const

  it("没结束的工单什么都收", () => {
    for (const state of ["open", "attention"] as const) {
      for (const status of STATUSES) expect(acceptsReport(ticketIn(state), status)).toBe(true)
    }
  })

  it("stopped 和 failed 之后什么都不收", () => {
    for (const state of ["stopped", "failed"] as const) {
      for (const status of STATUSES) expect(acceptsReport(ticketIn(state), status)).toBe(false)
    }
  })

  it("done 之后只收 failed", () => {
    expect(acceptsReport(ticketIn("done"), "failed")).toBe(true)
    for (const status of ["progress", "question", "done"] as const) {
      expect(acceptsReport(ticketIn("done"), status)).toBe(false)
    }
  })

  it("和 applyReport 永远一致：不收的原样返回，收的一定换了对象", () => {
    for (const state of ["open", "attention", "done", "failed", "stopped"] as const) {
      for (const status of STATUSES) {
        const ticket = ticketIn(state)
        const unchanged = applyReport(ticket, { status, message: "m", at: 9 }) === ticket
        expect(unchanged).toBe(!acceptsReport(ticket, status))
      }
    }
  })
})

describe("Effect 的投递方式", () => {
  it("不指定就不带这个字段（旧记录兼容，按 queue 处理）", () => {
    expect(newEffect({ id: "e", kind: "wake", sessionID: "s", text: "x", now: 1 })).not.toHaveProperty("delivery")
  })

  it("指定 steer 会一路带到重试和复活之后", () => {
    const effect = newEffect({ id: "e", kind: "wake", sessionID: "s", text: "x", now: 1, delivery: "steer" })
    expect(effect.delivery).toBe("steer")
    expect(failed(effect, 10, "boom").delivery).toBe("steer")
    expect(revive(failed(effect, 10, "boom"), 20).delivery).toBe("steer")
  })
})
