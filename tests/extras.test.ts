import { describe, expect, it } from "vitest"

import { due, failed, isDead, MAX_ATTEMPTS, newEffect, revive } from "../src/core/effects.js"
import {
  applyReport,
  markAttention,
  openTicket,
  reopenForInput,
  stopTicket,
} from "../src/core/tickets.js"
import type { Ticket, TicketState } from "../src/core/types.js"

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

describe("markAttention", () => {
  it("未结束的工单被拉到 attention 并带上原因", () => {
    const next = markAttention(ticketIn("open"), 9, "投递失败")
    expect(next.state).toBe("attention")
    expect(next.report?.status).toBe("question")
    expect(next.report?.message).toBe("投递失败")
    expect(next.updatedAt).toBe(9)
  })

  it("已经结束的工单不动", () => {
    const done = ticketIn("done")
    expect(markAttention(done, 9, "x")).toBe(done)
  })
})

describe("reopenForInput", () => {
  it("attention 回到 open", () => {
    const next = reopenForInput(ticketIn("attention"), 9)
    expect(next.state).toBe("open")
    expect(next.updatedAt).toBe(9)
  })

  it("其余状态原样返回", () => {
    for (const state of ["open", "done", "failed", "stopped"] as const) {
      const ticket = ticketIn(state)
      expect(reopenForInput(ticket, 9)).toBe(ticket)
    }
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
