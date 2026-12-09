import { describe, expect, it } from "vitest"

import { due, failed, isDead, MAX_ATTEMPTS, newEffect, revive } from "../src/core/effects.js"
import { markAttention, openTicket } from "../src/core/tickets.js"

const baseTicket = (state: "open" | "attention" | "done" = "open") => {
  const ticket = openTicket({
    id: "T-extras",
    title: "t",
    request: "r",
    parentSessionID: "p",
    workerSessionID: "w",
    now: 1,
  })
  return state === "open" ? ticket : { ...ticket, state }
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
    const next = markAttention(baseTicket("open"), 9, "投递失败")
    expect(next.state).toBe("attention")
    expect(next.report?.status).toBe("question")
    expect(next.report?.message).toBe("投递失败")
    expect(next.updatedAt).toBe(9)
  })

  it("已经结束的工单不动", () => {
    const done = baseTicket("done")
    expect(markAttention(done, 9, "x")).toBe(done)
  })
})
