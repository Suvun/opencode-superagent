import { describe, expect, it } from "vitest"
import {
  BASE_DELAY_MS,
  MAX_ATTEMPTS,
  MAX_DELAY_MS,
  backoff,
  deliveryKey,
  due,
  failed,
  hasEquivalent,
  isDead,
  newEffect,
  stats,
  type Effect,
  effectID,
} from "../src/core/effects.js"
import { spill } from "../src/core/spill.js"

function effect(overrides: Partial<Effect> = {}): Effect {
  return {
    id: "e1",
    kind: "wake",
    sessionID: "ses_router",
    text: "汇报来了",
    createdAt: 1_000,
    attempts: 0,
    nextAt: 1_000,
    ...overrides,
  }
}

describe("backoff", () => {
  it("第 1/2/3 次失败分别是 2s/4s/8s", () => {
    expect(backoff(1)).toBe(2_000)
    expect(backoff(2)).toBe(4_000)
    expect(backoff(3)).toBe(8_000)
    expect(backoff(1)).toBe(BASE_DELAY_MS)
  })

  it("按 2 倍递增到 32s，再往上封顶 60s", () => {
    expect(backoff(4)).toBe(16_000)
    expect(backoff(5)).toBe(32_000)
    expect(backoff(6)).toBe(MAX_DELAY_MS)
    expect(backoff(100)).toBe(60_000)
    expect(backoff(100)).toBe(MAX_DELAY_MS)
  })

  it("attempts 为 0 或负数不产生小数延迟", () => {
    expect(backoff(0)).toBe(2_000)
    expect(backoff(-3)).toBe(2_000)
  })
})

describe("newEffect", () => {
  it("attempts 从 0 起，nextAt 等于创建时间", () => {
    const created = newEffect({
      id: "e9",
      kind: "notice",
      sessionID: "ses_worker",
      text: "派单正文",
      now: 5_000,
      ticketID: "T-abc123",
    })
    expect(created).toEqual({
      id: "e9",
      kind: "notice",
      sessionID: "ses_worker",
      text: "派单正文",
      ticketID: "T-abc123",
      createdAt: 5_000,
      attempts: 0,
      nextAt: 5_000,
    })
  })

  it("没有 ticketID 时不带这个字段", () => {
    const created = newEffect({ id: "e10", kind: "wake", sessionID: "ses_router", text: "x", now: 1 })
    expect("ticketID" in created).toBe(false)
  })
})

describe("due", () => {
  it("排除未到期和已死的，按 nextAt 再按 createdAt 排序", () => {
    const notYet = effect({ id: "future", nextAt: 9_000 })
    const dead = effect({ id: "dead", attempts: MAX_ATTEMPTS, nextAt: 0 })
    const laterSame = effect({ id: "same-later", nextAt: 1_000, createdAt: 800 })
    const laterSameNewer = effect({ id: "same-newer", nextAt: 1_000, createdAt: 900 })
    const earliest = effect({ id: "earliest", nextAt: 500, createdAt: 1_500 })

    const ready = due([notYet, dead, laterSame, laterSameNewer, earliest], 1_000)

    expect(ready.map((e) => e.id)).toEqual(["earliest", "same-later", "same-newer"])
    expect(ready.length).toBe(3)
  })

  it("nextAt 恰好等于 now 时算到期", () => {
    expect(due([effect({ nextAt: 1_000 })], 1_000).length).toBe(1)
    expect(due([effect({ nextAt: 1_001 })], 1_000).length).toBe(0)
  })

  it("不改动传入数组", () => {
    const list = [effect({ id: "b", nextAt: 2_000 }), effect({ id: "a", nextAt: 1_000 })]
    due(list, 3_000)
    expect(list.map((e) => e.id)).toEqual(["b", "a"])
  })
})

describe("failed", () => {
  it("attempts 加一，nextAt 按退避后移，并记下错误", () => {
    const once = failed(effect({ attempts: 0, nextAt: 1_000 }), 1_000, "worker 没响应")
    expect(once.attempts).toBe(1)
    expect(once.nextAt).toBe(3_000)
    expect(once.lastError).toBe("worker 没响应")
    expect(once.createdAt).toBe(1_000)

    const twice = failed(once, once.nextAt, "又超时了")
    expect(twice.attempts).toBe(2)
    expect(twice.nextAt).toBe(7_000)
    expect(twice.lastError).toBe("又超时了")
  })

  it("连续 failed 5 次后 isDead 为 true", () => {
    let target = effect()
    for (let i = 0; i < 4; i += 1) {
      target = failed(target, target.nextAt, `第 ${i + 1} 次失败`)
      expect(isDead(target)).toBe(false)
    }
    target = failed(target, target.nextAt, "第 5 次失败")
    expect(target.attempts).toBe(5)
    expect(isDead(target)).toBe(true)
    // 第 5 次仍按 32s 退避，封顶还没轮到
    expect(target.nextAt).toBe(1_000 + 2_000 + 4_000 + 8_000 + 16_000 + 32_000)
  })
})

describe("stats", () => {
  it("分开统计存活与死亡，nextAt 取存活里最早的", () => {
    const result = stats([
      effect({ id: "a", nextAt: 5_000 }),
      effect({ id: "b", nextAt: 2_000 }),
      effect({ id: "c", attempts: MAX_ATTEMPTS, nextAt: 1_000 }),
    ])
    expect(result).toEqual({ pending: 2, dead: 1, nextAt: 2_000 })
  })

  it("空队列只有两个 0，没有 nextAt 字段", () => {
    const result = stats([])
    expect(result.pending).toBe(0)
    expect(result.dead).toBe(0)
    expect("nextAt" in result).toBe(false)
    expect(Object.keys(result)).toEqual(["pending", "dead"])
  })
})

describe("deliveryKey / hasEquivalent", () => {
  it("同 kind+session+text 返回 true", () => {
    const list = [effect({ kind: "wake", sessionID: "ses_router", text: "汇报来了" })]
    expect(hasEquivalent(list, "wake", "ses_router", "汇报来了")).toBe(true)
  })

  it("text 不同返回 false", () => {
    const list = [effect({ kind: "wake", sessionID: "ses_router", text: "汇报来了" })]
    expect(hasEquivalent(list, "wake", "ses_router", "汇报来了（重复）")).toBe(false)
  })

  it("kind 或 session 不同也算不同投递", () => {
    const list = [effect({ kind: "wake", sessionID: "ses_router", text: "汇报来了" })]
    expect(hasEquivalent(list, "notice", "ses_router", "汇报来了")).toBe(false)
    expect(hasEquivalent(list, "wake", "ses_worker", "汇报来了")).toBe(false)
    expect(deliveryKey("wake", "ses_router", "汇报来了")).not.toBe(
      deliveryKey("notice", "ses_router", "汇报来了"),
    )
  })

  it("空队列一律 false", () => {
    expect(hasEquivalent([], "wake", "ses_router", "汇报来了")).toBe(false)
  })
})

describe("spill", () => {
  it("短文本原样返回", () => {
    expect(spill("短说明", 100, "见 T-abc123")).toEqual({ text: "短说明", spilled: false })
  })

  it("长度正好等于 limit 也不截断", () => {
    const text = "字".repeat(50)
    expect(spill(text, 50, "hint")).toEqual({ text, spilled: false })
  })

  it("长文本截断，切在换行处并带原长度和 hint", () => {
    const line = (i: number): string => `第 ${i} 行：把这段说明补全，方便后面的人接手`
    const lines = Array.from({ length: 40 }, (_, i) => line(i))
    const long = lines.join("\n")
    const kept = lines.slice(0, 5).join("\n")

    const result = spill(long, 120, "见 T-abc123")

    expect(result.spilled).toBe(true)
    expect(result.text).toBe(`${kept}\n…（已截断，全文 ${long.length} 字：见 T-abc123）`)
    expect(result.text.length).toBeLessThan(long.length)
    expect(result.text).toContain("已截断")
    expect(result.text).toContain(String(long.length))
    expect(result.text).toContain("见 T-abc123")
  })

  it("附近没有换行时按 limit 硬切", () => {
    const long = "字".repeat(300)
    const result = spill(long, 100, "hint")
    expect(result.spilled).toBe(true)
    expect(result.text.startsWith("字".repeat(100))).toBe(true)
    expect(result.text).toBe(`${"字".repeat(100)}\n…（已截断，全文 300 字：hint）`)
  })

  it("limit 不为正时原样返回", () => {
    expect(spill("随便一段", 0, "hint")).toEqual({ text: "随便一段", spilled: false })
  })
})

describe("effectID", () => {
  it("同一毫秒、同一张工单连着起两个 id 也不相同", () => {
    const a = effectID("report", "T-1", 1_700_000_000_000)
    const b = effectID("report", "T-1", 1_700_000_000_000)
    expect(a).not.toBe(b)
    expect(a.startsWith("report-T-1-1700000000000-")).toBe(true)
  })
})
