import { afterEach, describe, expect, it } from "vitest"

import {
  decideFailover,
  isProviderOutage,
  nextModel,
  parseModelList,
  preferredModel,
  type ModelChoice,
} from "../src/core/failover.js"
import { resetFailoverState, startFailover, type FailoverConfig } from "../src/host/failover.js"
import type { Ctx } from "../src/host/sessions.js"

const LAN = { providerID: "other-llm", id: "deepseek-v4.1-flash" }
const LAN2 = { providerID: "local-llm", id: "gpt-6.2-sol" }
const PUBLIC = { providerID: "ikundspro", id: "deepseek-flash" }
const transport = { type: "provider.transport", message: "Can't reach 10.0.0.2 (EHOSTUNREACH)" }
const policy = { afterAttempts: 2, cooldownMs: 10 * 60_000 }

describe("哪些错误算提供商故障", () => {
  it.each([
    [{ type: "provider.transport" }, true],
    [{ type: "provider.timeout" }, true],
    [{ type: "provider.quota" }, true],
    [{ type: "provider.internal" }, true],
    [{ type: "provider.error", status: 503 }, true],
    [{ type: "provider.error", status: 429 }, true],
    [{ type: "provider.error", status: 408 }, true],
    [{ type: "provider.auth", status: 401 }, false],
    [{ type: "provider.error", status: 400 }, false],
    [{ type: "context.overflow" }, false],
  ])("%j → %s", (error, expected) => {
    expect(isProviderOutage(error)).toBe(expected)
  })
})

describe("选下一个模型", () => {
  it("跳过同一家提供商的模型，按列表顺序选", () => {
    const list = [LAN, { providerID: "other-llm", id: "grok-4.7" }, PUBLIC]
    expect(nextModel(list, LAN, new Map(), 0)).toEqual(PUBLIC)
  })

  it("跳过正在冷却的提供商", () => {
    expect(nextModel([LAN, LAN2, PUBLIC], LAN, new Map([["local-llm", 1_000]]), 500)).toEqual(PUBLIC)
    expect(nextModel([LAN, LAN2, PUBLIC], LAN, new Map([["local-llm", 1_000]]), 2_000)).toEqual(LAN2)
  })

  it("没有可选的就是 undefined", () => {
    expect(nextModel([LAN], LAN, new Map(), 0)).toBeUndefined()
  })

  it("新会话用列表里第一个不在冷却的；全在冷却用第一个", () => {
    expect(preferredModel([LAN, PUBLIC], new Map([["other-llm", 1_000]]), 0)).toEqual(PUBLIC)
    expect(preferredModel([LAN, PUBLIC], new Map([["other-llm", 1_000], ["ikundspro", 1_000]]), 0)).toEqual(LAN)
    expect(preferredModel([], new Map(), 0)).toBeUndefined()
  })
})

describe("什么时候换", () => {
  it("连不上：第一次不换，第二次换，并让坏的那家冷却", () => {
    expect(decideFailover({ model: LAN, error: transport, attempt: 1 }, [PUBLIC], new Map(), policy, 0).kind).toBe("none")
    expect(decideFailover({ model: LAN, error: transport, attempt: 2 }, [PUBLIC], new Map(), policy, 0)).toEqual({
      kind: "switch",
      to: PUBLIC,
      cool: "other-llm",
      coolUntil: policy.cooldownMs,
    })
  })

  it("限流第一次就换", () => {
    const decision = decideFailover({ model: LAN, error: { type: "provider.error", status: 429 }, attempt: 1 }, [PUBLIC], new Map(), policy, 0)
    expect(decision.kind).toBe("switch")
  })

  it("鉴权失败不换：换模型救不了，该让人知道", () => {
    const decision = decideFailover({ model: LAN, error: { type: "provider.auth", status: 401 }, attempt: 5 }, [PUBLIC], new Map(), policy, 0)
    expect(decision.kind).toBe("none")
  })

  it("候选都不可用：exhausted，坏的那家照样冷却", () => {
    expect(decideFailover({ model: LAN, error: transport, attempt: 3 }, [LAN], new Map(), policy, 0)).toEqual({
      kind: "exhausted",
      cool: "other-llm",
      coolUntil: policy.cooldownMs,
    })
  })
})

describe("读配置里的模型列表", () => {
  it("单个字符串、数组都认；去重；认不出的丢掉", () => {
    expect(parseModelList("other-llm/deepseek-v4.1-flash")).toEqual([LAN])
    expect(parseModelList(["other-llm/deepseek-v4.1-flash", "ikundspro/deepseek-flash", "other-llm/deepseek-v4.1-flash", "bad", 3, "/x", "y/"])).toEqual([
      LAN,
      PUBLIC,
    ])
    expect(parseModelList(undefined)).toEqual([])
  })

  it("模型 id 里可以有斜杠", () => {
    expect(parseModelList("openrouter/anthropic/claude")).toEqual([{ providerID: "openrouter", id: "anthropic/claude" }])
  })
})

/* ---------- 挂在宿主 retry 钩子上的那一层 ---------- */

type RetryHook = (input: unknown) => Promise<void> | void

interface FakeHost {
  ctx: Ctx
  switches: Array<{ sessionID: string; model: ModelChoice }>
  retry(sessionID: string, model: ModelChoice, attempt: number, error?: object): Promise<{ retry: boolean; delay?: number }>
  hooks: RetryHook[]
}

function fakeHost(options: { worker?: string; router?: string; watchdog?: string; switchError?: boolean; noHook?: boolean } = {}): FakeHost {
  const kv: Record<string, unknown> = {}
  if (options.worker) kv["ticket/T-1"] = { id: "T-1", workerSessionID: options.worker, state: "open" }
  if (options.router) kv["state/router"] = { current: options.router, retired: [] }
  if (options.watchdog) kv["state/watchdog"] = { sessionID: options.watchdog, reported: {} }
  const hooks: RetryHook[] = []
  const switches: FakeHost["switches"] = []
  const ctx = {
    storage: {
      async get(key: string) {
        return kv[key]
      },
      async set(key: string, value: unknown) {
        kv[key] = value
      },
      async remove(key: string) {
        delete kv[key]
      },
      async scan({ prefix }: { prefix: string }) {
        return { entries: Object.entries(kv).filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value })) }
      },
    },
    session: {
      async hook(name: string, callback: RetryHook) {
        if (options.noHook) throw new Error("no such hook")
        if (name === "retry") hooks.push(callback)
        return { async dispose() {} }
      },
      async switchModel(input: { sessionID: string; model: ModelChoice }) {
        if (options.switchError) throw new Error("refused")
        switches.push(input)
      },
    },
  } as unknown as Ctx
  return {
    ctx,
    switches,
    hooks,
    async retry(sessionID, model, attempt, error = transport) {
      const input = { sessionID, agent: "build", model, error, attempt, decision: { retry: true, delay: 2_000 } as { retry: boolean; delay?: number } }
      for (const hook of hooks) await hook(input)
      return input.decision
    },
  }
}

const config = (overrides: Partial<FailoverConfig> = {}): FailoverConfig => ({
  worker: [LAN, PUBLIC],
  router: [LAN2, PUBLIC],
  watchdog: [],
  policy,
  ...overrides,
})

describe("retry 钩子：给自己的会话换模型", () => {
  afterEach(() => resetFailoverState())

  // 宿主的 attempt 是「接下来第几次尝试」：第一次失败后是 2，第二次失败后是 3。
  it("worker 连不上两次：换到下一家，并且立刻重试", async () => {
    const host = fakeHost({ worker: "ses_w" })
    const failover = await startFailover(host.ctx, config())
    expect(await host.retry("ses_w", LAN, 2)).toEqual({ retry: true, delay: 2_000 })
    expect(host.switches).toEqual([])
    expect(await host.retry("ses_w", LAN, 3)).toEqual({ retry: true, delay: 0 })
    expect(host.switches).toEqual([{ sessionID: "ses_w", model: PUBLIC }])
    expect(failover.history()).toMatchObject([{ sessionID: "ses_w", role: "worker", ticketID: "T-1", from: "other-llm/deepseek-v4.1-flash", to: "ikundspro/deepseek-flash", outcome: "switched" }])
    expect(Object.keys(failover.cooling())).toEqual(["other-llm"])
  })

  it("限流：第一次失败（attempt 2）就换", async () => {
    const host = fakeHost({ worker: "ses_w" })
    await startFailover(host.ctx, config())
    expect(await host.retry("ses_w", LAN, 2, { type: "provider.quota", status: 429 })).toEqual({ retry: true, delay: 0 })
  })

  it("Router 用 Router 自己的候选列表", async () => {
    const host = fakeHost({ router: "ses_router" })
    await startFailover(host.ctx, config())
    await host.retry("ses_router", LAN2, 3)
    expect(host.switches).toEqual([{ sessionID: "ses_router", model: PUBLIC }])
  })

  it("不是这个工作区的会话（用户自己的、别的工作区的）不碰", async () => {
    const host = fakeHost({ worker: "ses_w" })
    await startFailover(host.ctx, config())
    expect(await host.retry("ses_someone_else", LAN, 5)).toEqual({ retry: true, delay: 2_000 })
    expect(host.switches).toEqual([])
  })

  it("这个角色没配候选：不碰", async () => {
    const host = fakeHost({ watchdog: "ses_dog" })
    await startFailover(host.ctx, config())
    await host.retry("ses_dog", LAN, 5)
    expect(host.switches).toEqual([])
  })

  it("换过去的模型也要有自己的两次机会：重试次数从换的那次重新算", async () => {
    const host = fakeHost({ worker: "ses_w" })
    await startFailover(host.ctx, config({ worker: [LAN, PUBLIC, LAN2] }))
    await host.retry("ses_w", LAN, 3)
    expect(host.switches).toHaveLength(1)
    // 宿主的次数接着往上加：4 是新模型的第 1 次失败，不换。
    await host.retry("ses_w", PUBLIC, 4)
    expect(host.switches).toHaveLength(1)
    await host.retry("ses_w", PUBLIC, 5)
    expect(host.switches.map((s) => s.model)).toEqual([PUBLIC, LAN2])
  })

  it("一家冷却期间，别的会话的新单直接选下一家", async () => {
    const host = fakeHost({ worker: "ses_w" })
    const failover = await startFailover(host.ctx, config())
    expect(failover.preferred("worker")).toEqual(LAN)
    await host.retry("ses_w", LAN, 3)
    expect(failover.preferred("worker")).toEqual(PUBLIC)
    expect(failover.preferred("worker", Date.now() + policy.cooldownMs + 1)).toEqual(LAN)
  })

  it("候选都不行：不动宿主的重试决定，只记一次", async () => {
    const host = fakeHost({ worker: "ses_w" })
    const failover = await startFailover(host.ctx, config({ worker: [LAN] }))
    expect(await host.retry("ses_w", LAN, 3)).toEqual({ retry: true, delay: 2_000 })
    await host.retry("ses_w", LAN, 4)
    expect(failover.history().map((e) => e.outcome)).toEqual(["exhausted"])
  })

  it("换模型被宿主拒绝：不改重试决定，记下来", async () => {
    const host = fakeHost({ worker: "ses_w", switchError: true })
    const failover = await startFailover(host.ctx, config())
    expect(await host.retry("ses_w", LAN, 3)).toEqual({ retry: true, delay: 2_000 })
    expect(failover.history().map((e) => e.outcome)).toEqual(["switch-failed"])
  })

  it("宿主没有 retry 钩子：不报错，active 为 false", async () => {
    const host = fakeHost({ noHook: true })
    const failover = await startFailover(host.ctx, config())
    expect(failover.active()).toBe(false)
  })
})
