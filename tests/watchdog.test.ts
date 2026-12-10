import { describe, expect, it } from "vitest"

import { MAX_ATTEMPTS, newEffect, type Effect } from "../src/core/effects.js"
import { applyReport, escalateByWatchdog, onWorkerHalted, openTicket } from "../src/core/tickets.js"
import type { Ticket, TicketState } from "../src/core/types.js"
import {
  collectSignals,
  DEFAULT_THRESHOLDS,
  formatDuration,
  MAX_COOLDOWN_MS,
  cooldownAfter,
  freshSignals,
  watchdogDigest,
  type ActivityEntry,
  type CollectInput,
  type Signal,
} from "../src/core/watchdog.js"

const MIN = 60_000
const T0 = 1_000_000_000

const ticket = (id: string, state: TicketState = "open", updatedAt = T0): Ticket => ({
  ...openTicket({ id, title: `标题${id}`, request: "r", parentSessionID: "router", workerSessionID: `w-${id}`, now: T0 }),
  state,
  updatedAt,
})

const activity = (entries: Record<string, ActivityEntry>): ReadonlyMap<string, ActivityEntry> =>
  new Map(Object.entries(entries))

const collect = (input: Partial<CollectInput>): Signal[] =>
  collectSignals({
    tickets: [],
    effects: [],
    activity: new Map(),
    now: T0,
    paused: false,
    thresholds: DEFAULT_THRESHOLDS,
    ...input,
  })

const effect = (id: string, nextAt: number, attempts = 0): Effect => ({
  ...newEffect({ id, kind: "wake", sessionID: "s", text: "t", now: nextAt }),
  attempts,
})

describe("collectSignals：stalled", () => {
  const busyFrom = (since: number) => activity({ "w-T1": { status: "busy", since } })

  it("busy 且两个时间都超过阈值：报", () => {
    const signals = collect({ tickets: [ticket("T1")], activity: busyFrom(T0), now: T0 + 20 * MIN + 1 })
    expect(signals).toEqual([expect.objectContaining({ kind: "stalled", fingerprint: "stalled:T1", ticketID: "T1" })])
  })

  it("刚好等于阈值：不报（要超过）", () => {
    expect(collect({ tickets: [ticket("T1")], activity: busyFrom(T0), now: T0 + 20 * MIN })).toEqual([])
  })

  it("最近有汇报或输入（updatedAt 新）：不报", () => {
    const fresh = ticket("T1", "open", T0 + 10 * MIN)
    expect(collect({ tickets: [fresh], activity: busyFrom(T0), now: T0 + 25 * MIN })).toEqual([])
  })

  it("这一轮刚开始跑（busy 的起点新）：不报", () => {
    expect(collect({ tickets: [ticket("T1")], activity: busyFrom(T0 + 10 * MIN), now: T0 + 25 * MIN })).toEqual([])
  })

  it("idle 或没有状态记录：不报", () => {
    const now = T0 + 60 * MIN
    expect(collect({ tickets: [ticket("T1")], activity: activity({ "w-T1": { status: "idle", since: T0 } }), now })).toEqual([])
    expect(collect({ tickets: [ticket("T1")], now })).toEqual([])
  })

  it("工单不是 open（attention / done）：不报", () => {
    const now = T0 + 60 * MIN
    expect(collect({ tickets: [ticket("T1", "attention")], activity: busyFrom(T0), now })).toEqual([])
    expect(collect({ tickets: [ticket("T1", "done")], activity: busyFrom(T0), now })).toEqual([])
  })

  it("阈值可配", () => {
    const thresholds = { ...DEFAULT_THRESHOLDS, stalledMinutes: 3 }
    expect(collect({ tickets: [ticket("T1")], activity: busyFrom(T0), now: T0 + 3 * MIN + 1, thresholds })).toHaveLength(1)
  })

  it("暂停时：不报", () => {
    expect(collect({ tickets: [ticket("T1")], activity: busyFrom(T0), now: T0 + 60 * MIN, paused: true })).toEqual([])
  })
})

describe("collectSignals：retrying", () => {
  const retryFrom = (since: number) => activity({ "w-T1": { status: "retry", since } })

  it("重试超过阈值：报", () => {
    expect(collect({ tickets: [ticket("T1")], activity: retryFrom(T0), now: T0 + 5 * MIN + 1 })).toEqual([
      expect.objectContaining({ kind: "retrying", fingerprint: "retrying:T1" }),
    ])
  })

  it("刚好等于阈值：不报", () => {
    expect(collect({ tickets: [ticket("T1")], activity: retryFrom(T0), now: T0 + 5 * MIN })).toEqual([])
  })

  it("暂停时、工单已结束时：不报", () => {
    const now = T0 + 30 * MIN
    expect(collect({ tickets: [ticket("T1")], activity: retryFrom(T0), now, paused: true })).toEqual([])
    expect(collect({ tickets: [ticket("T1", "failed")], activity: retryFrom(T0), now })).toEqual([])
  })
})

describe("collectSignals：undelivered", () => {
  const failed = (state: TicketState): Ticket => ({
    ...ticket("T1", state),
    deliveryFailure: { at: T0, effectID: "e1", error: "5 次尝试后放弃投递" },
  })

  it.each(["open", "attention", "done", "failed", "stopped"] as const)("工单 %s 也报", (state) => {
    expect(collect({ tickets: [failed(state)], now: T0 + MIN })).toEqual([
      expect.objectContaining({ kind: "undelivered", fingerprint: "undelivered:T1:e1", forMs: MIN }),
    ])
  })

  it("暂停时照样报，而且是唯一会报的", () => {
    const busy = activity({ "w-T1": { status: "busy", since: T0 } })
    const signals = collect({
      tickets: [failed("open")],
      activity: busy,
      effects: [effect("stuck", T0)],
      now: T0 + 60 * MIN,
      paused: true,
    })
    expect(signals.map((signal) => signal.kind)).toEqual(["undelivered"])
  })

  it("没有失败标记：不报", () => {
    expect(collect({ tickets: [ticket("T1", "done")] })).toEqual([])
  })
})

describe("collectSignals：queue-stuck", () => {
  it("到期超过阈值还没投：报一条，指纹固定", () => {
    const signals = collect({ effects: [effect("a", T0), effect("b", T0 + MIN)], now: T0 + 5 * MIN + 1 })
    expect(signals).toEqual([expect.objectContaining({ kind: "queue-stuck", fingerprint: "queue-stuck", forMs: 5 * MIN + 1 })])
    expect(signals[0]!.detail).toContain("1 条")
  })

  it("刚好等于阈值、还没到期的：不报", () => {
    expect(collect({ effects: [effect("a", T0)], now: T0 + 5 * MIN })).toEqual([])
    expect(collect({ effects: [effect("a", T0 + 10 * MIN)], now: T0 + 5 * MIN })).toEqual([])
  })

  it("死信不算：那是投递失败，不是队列不转", () => {
    expect(collect({ effects: [effect("a", T0, MAX_ATTEMPTS)], now: T0 + 60 * MIN })).toEqual([])
  })

  it("暂停时：不报", () => {
    expect(collect({ effects: [effect("a", T0)], now: T0 + 60 * MIN, paused: true })).toEqual([])
  })
})

describe("freshSignals", () => {
  const signal = (fingerprint: string): Signal => ({ kind: "stalled", fingerprint, forMs: 0, detail: "" })
  const COOLDOWN = 30 * MIN

  it("第一次出现：报，并记下时间", () => {
    const result = freshSignals([signal("a")], {}, T0, COOLDOWN)
    expect(result.fresh.map((s) => s.fingerprint)).toEqual(["a"])
    expect(result.reported).toEqual({ a: { at: T0, times: 1 } })
  })

  it("冷却期内：不报，保留原来的记录", () => {
    const result = freshSignals([signal("a")], { a: { at: T0, times: 1 } }, T0 + COOLDOWN - 1, COOLDOWN)
    expect(result.fresh).toEqual([])
    expect(result.reported).toEqual({ a: { at: T0, times: 1 } })
  })

  it("冷却期过了：再报一次，时间更新，次数加一", () => {
    const result = freshSignals([signal("a")], { a: { at: T0, times: 1 } }, T0 + COOLDOWN, COOLDOWN)
    expect(result.fresh).toHaveLength(1)
    expect(result.reported).toEqual({ a: { at: T0 + COOLDOWN, times: 2 } })
  })

  it("已经不存在的指纹被清掉：消失又出现的信号立刻再报，次数从头算", () => {
    const once = { at: T0, times: 3 }
    const gone = freshSignals([signal("b")], { a: once, b: once }, T0 + MIN, COOLDOWN)
    expect(gone.reported).toEqual({ b: once })
    const back = freshSignals([signal("a"), signal("b")], gone.reported, T0 + 2 * MIN, COOLDOWN)
    expect(back.fresh.map((s) => s.fingerprint)).toEqual(["a"])
    expect(back.reported.a).toEqual({ at: T0 + 2 * MIN, times: 1 })
  })

  it("一直不消失的信号越报越稀：每报一次冷却翻倍", () => {
    // 报过 2 次之后要等 60 分钟，不是 30。
    const twice = { a: { at: T0, times: 2 } }
    expect(freshSignals([signal("a")], twice, T0 + 2 * COOLDOWN - 1, COOLDOWN).fresh).toEqual([])
    expect(freshSignals([signal("a")], twice, T0 + 2 * COOLDOWN, COOLDOWN).fresh).toHaveLength(1)
    expect(cooldownAfter(1, COOLDOWN)).toBe(COOLDOWN)
    expect(cooldownAfter(3, COOLDOWN)).toBe(4 * COOLDOWN)
  })

  it("冷却封顶一天：再怎么报也不会变成永远不报", () => {
    expect(cooldownAfter(50, COOLDOWN)).toBe(MAX_COOLDOWN_MS)
    const many = { a: { at: T0, times: 50 } }
    expect(freshSignals([signal("a")], many, T0 + MAX_COOLDOWN_MS, COOLDOWN).fresh).toHaveLength(1)
  })

  it("一个持续一整夜的信号，12 小时里只叫醒 Watchdog 5 次（固定冷却会是 24 次）", () => {
    let reported = {}
    let wakes = 0
    for (let t = T0; t <= T0 + 12 * 60 * MIN; t += 5 * MIN) {
      const result = freshSignals([signal("a")], reported, t, COOLDOWN)
      wakes += result.fresh.length
      reported = result.reported
    }
    expect(wakes).toBe(5)
  })
})

describe("watchdogDigest", () => {
  it("每个信号一行：工单号、短名、状态、信号、持续时间；不内联汇报全文；结尾写怎么查", () => {
    const withReport = applyReport(ticket("T1"), { status: "progress", message: "汇报全文：一大段细节", at: T0 })
    const signals: Signal[] = [
      { kind: "stalled", fingerprint: "stalled:T1", ticketID: "T1", forMs: 25 * MIN, detail: "worker 一直在跑" },
      { kind: "queue-stuck", fingerprint: "queue-stuck", forMs: 90 * MIN, detail: "投递队列没在转" },
    ]
    const text = watchdogDigest(signals, [withReport])
    const lines = text.split("\n")

    expect(lines[0]).toContain("2 个新信号")
    expect(lines[1]).toBe("- T1「标题T1」[open] 卡住了：worker 一直在跑（已持续 25 分钟）")
    expect(lines[2]).toBe("- 调度 队列不转：投递队列没在转（已持续 1 小时 30 分钟）")
    expect(text).not.toContain("汇报全文")
    expect(text).toContain("superagent_worker_trace")
    expect(text).toContain("superagent_ticket_detail")
  })

  it("工单记录没了也不抛错", () => {
    const text = watchdogDigest([{ kind: "retrying", fingerprint: "retrying:T9", ticketID: "T9", forMs: 0, detail: "x" }], [])
    expect(text).toContain("T9（工单记录找不到了）")
    expect(text).toContain("不到 1 分钟")
  })

  it("formatDuration", () => {
    expect(formatDuration(59_999)).toBe("不到 1 分钟")
    expect(formatDuration(60 * MIN)).toBe("1 小时")
  })
})

describe("onWorkerHalted", () => {
  it("open：拉到 attention，消息说明可能被中断或模型失败，给出 tell / stop_ticket 两个出路", () => {
    const verdict = onWorkerHalted(ticket("T1"), T0 + MIN)
    expect(verdict.kind).toBe("escalate")
    if (verdict.kind !== "escalate") return
    expect(verdict.ticket.state).toBe("attention")
    expect(verdict.ticket.updatedAt).toBe(T0 + MIN)
    expect(verdict.text.split("\n")[0]).toBe("[T1｜标题T1] 停住了，没有汇报")
    expect(verdict.text).toContain("中断")
    expect(verdict.text).toContain("模型调用失败")
    expect(verdict.text).toContain("superagent_tell")
    expect(verdict.text).toContain("superagent_stop_ticket")
  })

  it("不动 silentStops 和 report", () => {
    const before = { ...applyReport(ticket("T1"), { status: "progress", message: "读完代码了", at: T0 }), silentStops: 1 }
    const verdict = onWorkerHalted(before, T0 + MIN)
    if (verdict.kind !== "escalate") throw new Error("应当上报")
    expect(verdict.ticket.silentStops).toBe(1)
    expect(verdict.ticket.report).toEqual(before.report)
    expect(verdict.text).toContain("读完代码了")
  })

  it.each(["attention", "done", "failed", "stopped"] as const)("%s：不管", (state) => {
    expect(onWorkerHalted(ticket("T1", state), T0)).toEqual({ kind: "ignore" })
  })
})

describe("escalateByWatchdog", () => {
  it.each(["open", "attention"] as const)("%s：拉到 attention，正文带原因", (state) => {
    const verdict = escalateByWatchdog(ticket("T1", state), T0 + MIN, "同一个测试反复失败了 12 次")
    if (verdict.kind !== "escalate") throw new Error("应当上报")
    expect(verdict.ticket.state).toBe("attention")
    expect(verdict.text).toBe("[T1｜标题T1] Watchdog 上报\n同一个测试反复失败了 12 次")
  })

  it("不覆盖 report", () => {
    const before = applyReport(ticket("T1"), { status: "progress", message: "原文", at: T0 })
    const verdict = escalateByWatchdog(before, T0 + MIN, "原因")
    if (verdict.kind !== "escalate") throw new Error("应当上报")
    expect(verdict.ticket.report).toEqual(before.report)
  })

  it.each(["done", "failed", "stopped"] as const)("%s：拒绝", (state) => {
    expect(escalateByWatchdog(ticket("T1", state), T0, "x")).toEqual({ kind: "ignore" })
  })
})
