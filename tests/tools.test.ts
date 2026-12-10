/**
 * 工具层的行为：用一个最小的假宿主把插件的 setup 真跑起来，再直接调注册进去的工具。
 * 这里测的是「几块纯逻辑接在一起之后」才会出的错——每块单独看都对。
 */
import { afterEach, describe, expect, it, vi } from "vitest"

import plugin from "../src/index.js"
import { triggerKey, type Trigger } from "../src/core/source.js"
import type { Ticket } from "../src/core/types.js"
import { DEFAULT_THRESHOLDS } from "../src/core/watchdog.js"
import { routerSessionID } from "../src/host/router.js"
import type { Ctx } from "../src/host/sessions.js"
import { intake } from "../src/host/trigger.js"
import { watchdogTick } from "../src/host/watchdog.js"

const DIRECTORY = "/tmp/superagent-tools-test"
const ROUTER = routerSessionID(DIRECTORY)

interface Rule {
  action: string
  resource: string
  effect: string
}

/** 宿主的判定：整值通配，按顺序找，后面的盖前面的；没匹配上是 undefined（宿主会去问人）。 */
function effectOf(rules: readonly Rule[], action: string, resource: string): string | undefined {
  const matches = (pattern: string, value: string): boolean =>
    pattern === "*" ||
    new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`).test(value)
  let effect: string | undefined
  for (const rule of rules) {
    if (matches(rule.action, action) && matches(rule.resource, resource)) effect = rule.effect
  }
  return effect
}

interface Delivered {
  readonly via: "prompt" | "synthetic"
  readonly sessionID: string
  readonly text: string
  readonly delivery?: string
}

type Tool = (input: unknown, context: { sessionID: string }) => Promise<{ content: string }>

interface Host {
  readonly ctx: Ctx
  readonly kv: Record<string, unknown>
  readonly delivered: Delivered[]
  readonly tools: Record<string, Tool>
  /** 建过的会话，连同建的时候传的参数。 */
  readonly created: Array<Record<string, unknown>>
  /** 宿主 worktree 接口收到的调用。 */
  readonly worktrees: { created: Array<Record<string, unknown>>; removed: string[] }
  /** 往这些会话投消息会失败，用来造投递失败。 */
  readonly unreachable: Set<string>
  /** 被 `session.move` 过的会话 id。 */
  readonly moves: string[]
  readonly sessions: Map<string, string>
  /** 会话 id → 它身上的权限规则。 */
  readonly permissionsOf: Map<string, Rule[]>
  /** 宿主 `session.update` 收到的调用。 */
  readonly updates: Array<Record<string, unknown>>
  /** 对这些会话 `session.update` 会失败。 */
  readonly failingUpdates: Set<string>
  /** 被 `session.interrupt` 过的会话 id。 */
  readonly interrupts: string[]
  /** 插件通过 `ctx.agent.transform` 写进去的 agent 定义，按 id。 */
  readonly agents: Map<string, Record<string, unknown>>
  agentOf(sessionID: string): string | undefined
  /** 存储里的 Router 记录。 */
  router(): { current: string; retired: string[] } | undefined
  /** 模拟用户在界面里自己开了一个普通会话。 */
  openSession(id: string): string
  /** 模拟用户在某个会话里敲斜杠命令。 */
  command(name: string, sessionID: string, text?: string): Promise<void>
  /** 某个会话现在归在哪个项目下。 */
  projectOf(sessionID: string): string | undefined
  /** 模拟宿主：某个会话做完了、没有待处理输入、即将空闲。 */
  idle(sessionID: string, background?: Array<{ sessionID: string }>): Promise<void>
  /** 模拟宿主推一条 `session.status` 事件，并等监听循环收下。 */
  status(sessionID: string, type: "idle" | "busy" | "retry"): Promise<void>
  /** `session.context` 返回的消息列表，按会话。 */
  readonly contexts: Map<string, unknown[]>
  /** 以某个会话的身份调工具，返回工具给模型看的那段文字。 */
  call(name: string, sessionID: string, input?: unknown): Promise<string>
  ticket(id: string): Ticket
  tickets(): Ticket[]
  effectKeys(): string[]
  /** 投给某个会话的消息，按到达顺序。 */
  sentTo(sessionID: string): Delivered[]
}

/** 宿主给新会话起的 id 不会重复，重启之后也不会——所以计数放在所有假宿主之外。 */
let nextSession = 0

const disposers: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (disposers.length > 0) await disposers.pop()!()
})

interface BootOptions {
  readonly options?: Record<string, unknown>
  /** 宿主建工作树时抛这个错。 */
  readonly worktreeError?: string
  /** 给新会话发第一条消息（派单说明）时抛这个错。 */
  readonly assignmentError?: string
  /** 启动前 Router 会话已经存在，并且归在这个项目 id 下。 */
  readonly routerUnderProject?: string
  /** 宿主的 `session.move`：重新归档（默认）、什么都不做、或者抛错。 */
  readonly move?: "rehome" | "noop" | "throw"
  /** 接着上一个宿主的存储和会话再启动一次，模拟重启。 */
  readonly restartOf?: Host
  /** 启动前已存在的 Router 会话身上的权限规则（配合 routerUnderProject）。 */
  readonly routerPermissions?: Rule[]
  /** 宿主的 `session.get` 不返回权限规则。 */
  readonly hidePermissions?: boolean
  /** 订阅事件流时抛这个错。 */
  readonly subscribeError?: string
}

/** 等几轮微任务：事件从推出去到被监听循环处理，中间隔着几个 await。 */
async function settleMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve()
}

/**
 * 一个可推送的事件流。照宿主的样子理会 `signal`（abort 时结束），`return()` 也会让挂着的 `next()` 结束，
 * 这样插件清理时监听循环能退出。
 */
function eventStream(subscribers: Set<(event: unknown) => void>, signal?: AbortSignal): AsyncIterable<unknown> {
  const backlog: unknown[] = []
  let waiting: ((result: IteratorResult<unknown>) => void) | undefined
  let done = false
  const push = (event: unknown) => {
    if (done) return
    if (waiting) {
      const resolve = waiting
      waiting = undefined
      resolve({ value: event, done: false })
    } else backlog.push(event)
  }
  const finish = () => {
    done = true
    subscribers.delete(push)
    waiting?.({ value: undefined, done: true })
    waiting = undefined
  }
  subscribers.add(push)
  signal?.addEventListener("abort", finish)
  return {
    [Symbol.asyncIterator]: () => ({
      next: () =>
        backlog.length > 0
          ? Promise.resolve({ value: backlog.shift(), done: false })
          : done
            ? Promise.resolve({ value: undefined, done: true })
            : new Promise<IteratorResult<unknown>>((resolve) => (waiting = resolve)),
      return: async () => {
        finish()
        return { value: undefined, done: true }
      },
    }),
  }
}

async function boot(boot: BootOptions = {}): Promise<Host> {
  const kv: Record<string, unknown> = boot.restartOf?.kv ?? {}
  const delivered: Delivered[] = []
  const tools: Record<string, Tool> = {}
  const commands: Record<string, (input: { sessionID: string; prompt: { text: string } }) => Promise<void>> = {}
  const updates: Array<Record<string, unknown>> = []
  const failingUpdates = new Set<string>()
  const interrupts: string[] = []
  const agents = new Map<string, Record<string, unknown>>()
  const agentOf = new Map<string, string>()
  const permissionsOf: Map<string, Rule[]> = boot.restartOf?.permissionsOf ?? new Map<string, Rule[]>()
  if (boot.routerUnderProject) permissionsOf.set(ROUTER, boot.routerPermissions ?? [])
  /** 会话 id → 它归在哪个项目下。 */
  const sessions: Map<string, string> = boot.restartOf?.sessions ?? new Map<string, string>()
  if (boot.routerUnderProject) sessions.set(ROUTER, boot.routerUnderProject)
  const moves: string[] = []
  const created: Array<Record<string, unknown>> = []
  const worktrees = { created: [] as Array<Record<string, unknown>>, removed: [] as string[] }
  const unreachable = new Set<string>()
  const idleHooks: Array<(input: unknown) => Promise<void> | void> = []
  const subscribers = new Set<(event: unknown) => void>()
  const contexts = new Map<string, unknown[]>()

  const ctx = {
    // port 0：不起 HTTP 服务，这里只测工具。
    options: { port: 0, ...boot.options },
    location: { directory: DIRECTORY, project: { id: "prj_test" } },
    worktree: {
      async create(input: Record<string, unknown>) {
        if (boot.worktreeError) throw new Error(boot.worktreeError)
        worktrees.created.push(input)
        return { directory: `/tmp/worktrees/${String(input.name)}` }
      },
      async remove(input: { directory: string }) {
        worktrees.removed.push(input.directory)
      },
    },
    storage: {
      async get(key: string) {
        return kv[key]
      },
      async set(key: string, value: unknown) {
        // 存一份拷贝，免得测试拿到的对象和「落盘」的是同一个引用。
        kv[key] = JSON.parse(JSON.stringify(value))
      },
      async remove(key: string) {
        delete kv[key]
      },
      async scan({ prefix }: { prefix: string }) {
        return {
          entries: Object.entries(kv)
            .filter(([key]) => key.startsWith(prefix))
            .map(([key, value]) => ({ key, value })),
        }
      },
    },
    event: {
      subscribe(options?: { types?: string[]; signal?: AbortSignal }) {
        if (boot.subscribeError) throw new Error(boot.subscribeError)
        return eventStream(subscribers, options?.signal)
      },
    },
    agent: {
      async transform(apply: (editor: unknown) => void) {
        apply({
          update: (id: string, edit: (agent: Record<string, unknown>) => void) => {
            const agent = agents.get(id) ?? {}
            edit(agent)
            agents.set(id, agent)
          },
        })
      },
    },
    command: {
      async transform(apply: (editor: unknown) => void) {
        apply({
          add(command: { name: string; execute: (typeof commands)[string] }) {
            commands[command.name] = command.execute
          },
        })
      },
    },
    tool: {
      async transform(apply: (editor: unknown) => void) {
        apply({
          namespace() {},
          add(tool: { name: string; execute: Tool }) {
            tools[tool.name] = tool.execute
          },
        })
      },
    },
    session: {
      async get({ sessionID }: { sessionID: string }) {
        const projectID = sessions.get(sessionID)
        if (projectID === undefined) throw new Error("session not found")
        const permissions = boot.hidePermissions ? undefined : permissionsOf.get(sessionID)
        return { id: sessionID, title: "", projectID, ...(permissions ? { permissions } : {}) }
      },
      async create(input: { id?: string }) {
        const id = input.id ?? `ses_worker_${(nextSession += 1)}`
        sessions.set(id, "prj_test")
        if (typeof (input as { agent?: unknown }).agent === "string") agentOf.set(id, (input as { agent: string }).agent)
        const rules = (input as { permissions?: unknown }).permissions
        permissionsOf.set(id, Array.isArray(rules) ? (rules as Rule[]) : [])
        created.push({ ...input, id })
        return { id }
      },
      async hook(name: string, callback: (input: unknown) => Promise<void> | void) {
        if (name === "experimental.idle") idleHooks.push(callback)
        return {
          async dispose() {
            const at = idleHooks.indexOf(callback)
            if (at >= 0) idleHooks.splice(at, 1)
          },
        }
      },
      async update(input: Record<string, unknown>) {
        if (failingUpdates.has(String(input.sessionID))) throw new Error("update refused")
        updates.push(input)
        if (Array.isArray(input.permissions)) permissionsOf.set(String(input.sessionID), input.permissions as Rule[])
      },
      async move({ sessionID }: { sessionID: string }) {
        moves.push(sessionID)
        if (boot.move === "throw") throw new Error("move refused")
        if (boot.move !== "noop") sessions.set(sessionID, "prj_test")
      },
      async switchAgent(input: { sessionID: string; agent: string }) {
        agentOf.set(input.sessionID, input.agent)
      },
      async switchModel() {},
      async prompt(input: { sessionID: string; text: string; delivery?: string }) {
        if (unreachable.has(input.sessionID)) throw new Error("session unreachable")
        // 没带 delivery 的是建会话后的第一条：派单说明。
        if (boot.assignmentError && input.delivery === undefined) throw new Error(boot.assignmentError)
        delivered.push({ via: "prompt", sessionID: input.sessionID, text: input.text, delivery: input.delivery })
      },
      async synthetic(input: { sessionID: string; text: string }) {
        if (unreachable.has(input.sessionID)) throw new Error("session unreachable")
        delivered.push({ via: "synthetic", sessionID: input.sessionID, text: input.text })
      },
      async interrupt({ sessionID }: { sessionID: string }) {
        interrupts.push(sessionID)
        return { interrupted: false }
      },
      async remove({ sessionID }: { sessionID: string }) {
        sessions.delete(sessionID)
      },
      async context({ sessionID }: { sessionID: string }) {
        if (!sessions.has(sessionID)) throw new Error("session not found")
        return contexts.get(sessionID) ?? []
      },
    },
  }

  const dispose = await (plugin as unknown as { setup(ctx: unknown): Promise<() => Promise<void>> }).setup(ctx)
  disposers.push(dispose)

  const tickets = (): Ticket[] =>
    Object.entries(kv)
      .filter(([key]) => key.startsWith("ticket/"))
      .map(([, value]) => value as Ticket)

  return {
    ctx: ctx as unknown as Ctx,
    kv,
    delivered,
    tools,
    created,
    worktrees,
    unreachable,
    moves,
    sessions,
    permissionsOf,
    updates,
    failingUpdates,
    interrupts,
    agents,
    agentOf: (sessionID) => agentOf.get(sessionID),
    router: () => (kv["state/router"] as { current: string; retired: string[] } | undefined),
    openSession(id) {
      sessions.set(id, "prj_test")
      return id
    },
    async command(name, sessionID, text = "") {
      const run = commands[name]
      if (!run) throw new Error(`没有注册命令 ${name}`)
      await run({ sessionID, prompt: { text } })
    },
    projectOf: (sessionID) => sessions.get(sessionID),
    async idle(sessionID, background = []) {
      for (const hook of [...idleHooks]) await hook({ sessionID, background })
    },
    async status(sessionID, type) {
      for (const push of [...subscribers]) push({ type: "session.status", data: { sessionID, status: { type } } })
      await settleMicrotasks()
    },
    contexts,
    async call(name, sessionID, input = {}) {
      const tool = tools[name]
      if (!tool) throw new Error(`没有注册工具 ${name}`)
      return (await tool(input, { sessionID })).content
    },
    ticket(id) {
      const found = kv[`ticket/${id}`] as Ticket | undefined
      if (!found) throw new Error(`没有工单 ${id}`)
      return found
    },
    tickets,
    effectKeys: () => Object.keys(kv).filter((key) => key.startsWith("effect/")),
    sentTo: (sessionID) => delivered.filter((entry) => entry.sessionID === sessionID),
  }
}

/** Router 派一单，返回落盘的工单。 */
async function delegate(host: Host, request = "把重试逻辑改成幂等，并补上测试"): Promise<Ticket> {
  const before = new Set(host.tickets().map((ticket) => ticket.id))
  const reply = await host.call("delegate", ROUTER, { request, title: "幂等重试" })
  expect(reply).toContain("已派单")
  const created = host.tickets().find((ticket) => !before.has(ticket.id))
  if (!created) throw new Error("派单后没有新工单")
  return created
}

/**
 * tell 投进某个 worker 的补充消息。派单说明里也提到「Router 补充」这几个字，
 * 所以按消息开头的工单标记来认，不能只搜关键词。
 */
const supplements = (host: Host, sessionID: string): Delivered[] =>
  host.sentTo(sessionID).filter((entry) => entry.text.startsWith("[") && entry.text.includes("] Router 补充："))

/** 队列是异步排空的：等到没有待投递的记录为止。 */
async function drained(host: Host): Promise<void> {
  await vi.waitFor(() => expect(host.effectKeys()).toEqual([]))
}

describe("tell 的投递方式", () => {
  it("补充的话用 steer 投给 worker：它当前这一步结束就到，不等整个回合", async () => {
    const host = await boot()
    const ticket = await delegate(host)

    const reply = await host.call("tell", ROUTER, { ticket_id: ticket.id, message: "顺便把超时也改成可配置的" })
    expect(reply).toContain("已投递")
    await drained(host)

    const told = supplements(host, ticket.workerSessionID)
    expect(told).toHaveLength(1)
    expect(told[0]!.via).toBe("prompt")
    expect(told[0]!.delivery).toBe("steer")
    expect(told[0]!.text).toContain("顺便把超时也改成可配置的")
  })

  it("记在工单上的这条输入标成插话", async () => {
    const host = await boot()
    const ticket = await delegate(host)
    await host.call("tell", ROUTER, { ticket_id: ticket.id, message: "别动公共接口" })
    expect(host.ticket(ticket.id).inputs).toEqual([
      expect.objectContaining({ text: "别动公共接口", from: "router", urgent: true }),
    ])
  })

  it("汇报投给 Router 仍然是 queue：不插进它正在写的回复里", async () => {
    const host = await boot()
    const ticket = await delegate(host)
    await host.call("report", ticket.workerSessionID, { status: "done", message: "改完了，测试都过" })
    await drained(host)

    const reports = host.sentTo(ROUTER)
    expect(reports).toHaveLength(1)
    expect(reports[0]!.delivery).toBe("queue")
    expect(reports[0]!.text).toContain("已完成")
  })
})

describe("已结束工单的迟到汇报", () => {
  /** 等一小会儿再看：如果有东西被错误地入了队，这段时间足够队列把它投出去。 */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

  it("停掉的工单，worker 后补的 done 不会叫醒 Router", async () => {
    const host = await boot()
    const ticket = await delegate(host)
    await host.call("stop_ticket", ROUTER, { ticket_id: ticket.id })
    expect(host.ticket(ticket.id).state).toBe("stopped")

    const reply = await host.call("report", ticket.workerSessionID, { status: "done", message: "其实我做完了" })

    expect(reply).toContain("已经结束")
    expect(reply).toContain("没有转给 Router")
    expect(host.effectKeys()).toEqual([])
    await settle()
    expect(host.sentTo(ROUTER)).toEqual([])
    expect(host.ticket(ticket.id).state).toBe("stopped")
    expect(host.ticket(ticket.id).report).toBeUndefined()
  })

  it.each(["failed", "question", "progress"] as const)("停掉的工单，后补的 %s 同样不转", async (status) => {
    const host = await boot()
    const ticket = await delegate(host)
    await host.call("stop_ticket", ROUTER, { ticket_id: ticket.id })

    await host.call("report", ticket.workerSessionID, { status, message: "迟到的一句" })

    await settle()
    expect(host.sentTo(ROUTER)).toEqual([])
    expect(host.ticket(ticket.id).state).toBe("stopped")
  })

  it("已完成的工单，后补的 progress 不转；后补的 failed 照转（收尾报错不能吞）", async () => {
    const host = await boot()
    const ticket = await delegate(host)
    await host.call("report", ticket.workerSessionID, { status: "done", message: "改完了" })
    await drained(host)
    expect(host.sentTo(ROUTER)).toHaveLength(1)

    await host.call("report", ticket.workerSessionID, { status: "progress", message: "我又看了一眼" })
    await settle()
    expect(host.sentTo(ROUTER)).toHaveLength(1)
    expect(host.ticket(ticket.id).state).toBe("done")

    await host.call("report", ticket.workerSessionID, { status: "failed", message: "提交时钩子报错了" })
    await drained(host)
    expect(host.sentTo(ROUTER)).toHaveLength(2)
    expect(host.sentTo(ROUTER)[1]!.text).toContain("失败了")
    expect(host.ticket(ticket.id).state).toBe("failed")
  })

  it("原样重试的 done 还是走「内容相同」那条，不会被说成没记录", async () => {
    const host = await boot()
    const ticket = await delegate(host)
    await host.call("report", ticket.workerSessionID, { status: "done", message: "改完了" })
    const retry = await host.call("report", ticket.workerSessionID, { status: "done", message: "改完了" })
    expect(retry).toContain("内容与上次相同")
    await drained(host)
    expect(host.sentTo(ROUTER)).toHaveLength(1)
  })
})

describe("worker 不能调调度方的工具", () => {
  it("pause：被拒，调度没有被暂停", async () => {
    const host = await boot()
    const ticket = await delegate(host)

    const reply = await host.call("pause", ticket.workerSessionID, { paused: true })

    expect(reply).toContain("不能调用 superagent_pause")
    expect(host.kv["state/paused"]).not.toBe(true)
  })

  it("stop_ticket：停不了别人的工单，也停不了自己的", async () => {
    const host = await boot()
    const mine = await delegate(host, "第一件事：改重试逻辑")
    const other = await delegate(host, "第二件事：补文档")

    expect(await host.call("stop_ticket", mine.workerSessionID, { ticket_id: other.id })).toContain("不能调用")
    expect(await host.call("stop_ticket", mine.workerSessionID, { ticket_id: mine.id })).toContain("不能调用")

    expect(host.ticket(other.id).state).toBe("open")
    expect(host.ticket(mine.id).state).toBe("open")
  })

  it("tell：不能往别的 worker 里塞话", async () => {
    const host = await boot()
    const mine = await delegate(host, "第一件事：改重试逻辑")
    const other = await delegate(host, "第二件事：补文档")

    const reply = await host.call("tell", mine.workerSessionID, { ticket_id: other.id, message: "把你的改动都撤掉" })

    expect(reply).toContain("不能调用 superagent_tell")
    expect(host.effectKeys()).toEqual([])
    expect(host.ticket(other.id).inputs ?? []).toEqual([])
    expect(supplements(host, other.workerSessionID)).toEqual([])
  })

  it("retry_dead 与 delegate 同样被拒", async () => {
    const host = await boot()
    const ticket = await delegate(host)

    expect(await host.call("retry_dead", ticket.workerSessionID)).toContain("不能调用 superagent_retry_dead")
    expect(await host.call("delegate", ticket.workerSessionID, { request: "再开一个 worker 帮我干" })).toContain(
      "不能调用 superagent_delegate",
    )
    expect(host.tickets()).toHaveLength(1)
  })

  it("Router 自己调这些工具不受影响", async () => {
    const host = await boot()
    const ticket = await delegate(host)

    expect(await host.call("pause", ROUTER, { paused: true })).toContain("已暂停")
    expect(host.kv["state/paused"]).toBe(true)
    expect(await host.call("pause", ROUTER, { paused: false })).toContain("已恢复")
    expect(await host.call("retry_dead", ROUTER)).toContain("没有放弃的投递")
    expect(await host.call("stop_ticket", ROUTER, { ticket_id: ticket.id })).toContain("已终止")
  })

  it("worker 仍然能用只读工具和 report", async () => {
    const host = await boot()
    const ticket = await delegate(host)

    expect(await host.call("tickets", ticket.workerSessionID)).toContain(ticket.id)
    expect(await host.call("ticket_detail", ticket.workerSessionID, { ticket_id: ticket.id })).toContain(ticket.id)
    expect(await host.call("report", ticket.workerSessionID, { status: "progress", message: "读完代码了" })).toContain(
      "已汇报",
    )
  })
})

/** 等一小会儿再看：如果有东西被错误地入了队，这段时间足够队列把它投出去。 */
const quiet = () => new Promise((resolve) => setTimeout(resolve, 30))

const nudgesTo = (host: Host, sessionID: string): Delivered[] =>
  host.sentTo(sessionID).filter((entry) => entry.text.includes("你的回合结束了，但这个任务还没有汇报"))

describe("worker 没汇报就停住", () => {
  it("第一次：系统直接催它汇报，不惊动 Router，工单仍占着名额", async () => {
    const host = await boot()
    const ticket = await delegate(host)

    await host.idle(ticket.workerSessionID)
    await drained(host)

    expect(nudgesTo(host, ticket.workerSessionID)).toHaveLength(1)
    expect(host.sentTo(ROUTER)).toEqual([])
    expect(host.ticket(ticket.id).state).toBe("open")
    expect(host.ticket(ticket.id).silentStops).toBe(1)
  })

  it("催过还是不汇报：工单拉到 attention 并叫醒 Router，名额放出来", async () => {
    const host = await boot({ options: { maxWorkers: 1 } })
    const ticket = await delegate(host)
    expect(await host.call("delegate", ROUTER, { request: "另一件事" })).toContain("已达并发上限")

    await host.idle(ticket.workerSessionID)
    await drained(host)
    await host.idle(ticket.workerSessionID)
    await drained(host)

    expect(host.ticket(ticket.id).state).toBe("attention")
    const told = host.sentTo(ROUTER)
    expect(told).toHaveLength(1)
    expect(told[0]!.text).toContain("没汇报就停了")
    expect(told[0]!.text).toContain(ticket.id)
    expect(nudgesTo(host, ticket.workerSessionID)).toHaveLength(1)
    // 不再占名额：别的任务派得出去了。
    expect(await host.call("delegate", ROUTER, { request: "另一件事" })).toContain("已派单")
    expect(await host.call("health", ROUTER)).toContain(ticket.id)
  })

  it("被催之后汇报了：一切照常，不上报", async () => {
    const host = await boot()
    const ticket = await delegate(host)
    await host.idle(ticket.workerSessionID)
    await drained(host)

    await host.call("report", ticket.workerSessionID, { status: "done", message: "改完了" })
    await host.idle(ticket.workerSessionID)
    await drained(host)

    expect(host.ticket(ticket.id).state).toBe("done")
    expect(host.ticket(ticket.id).silentStops).toBeUndefined()
    expect(host.sentTo(ROUTER).map((entry) => entry.text).join("\n")).not.toContain("没汇报就停了")
  })

  it.each(["question", "done", "failed"] as const)("报了 %s 之后停下是正常的，不催", async (status) => {
    const host = await boot()
    const ticket = await delegate(host)
    await host.call("report", ticket.workerSessionID, { status, message: "到这里为止" })
    await drained(host)

    await host.idle(ticket.workerSessionID)
    await quiet()

    expect(nudgesTo(host, ticket.workerSessionID)).toEqual([])
    expect(host.effectKeys()).toEqual([])
  })

  it("它自己起的后台工作还在跑：不算停。子代理名下的后台工作不算它的", async () => {
    const host = await boot()
    const ticket = await delegate(host)

    await host.idle(ticket.workerSessionID, [{ sessionID: ticket.workerSessionID }])
    await quiet()
    expect(nudgesTo(host, ticket.workerSessionID)).toEqual([])
    expect(host.ticket(ticket.id).silentStops).toBeUndefined()

    await host.idle(ticket.workerSessionID, [{ sessionID: "ses_some_subagent" }])
    await drained(host)
    expect(nudgesTo(host, ticket.workerSessionID)).toHaveLength(1)
  })

  it("还有消息在路上（刚 tell 的补充）：等那一轮结束再判", async () => {
    const host = await boot()
    const ticket = await delegate(host)
    await host.call("pause", ROUTER, { paused: true })
    await host.call("tell", ROUTER, { ticket_id: ticket.id, message: "先做 A" })
    expect(host.effectKeys()).toHaveLength(1)

    await host.idle(ticket.workerSessionID)

    expect(host.effectKeys()).toHaveLength(1)
    expect(host.ticket(ticket.id).silentStops).toBeUndefined()
  })

  it("不是 worker 的会话空闲（Router、用户自己的会话）：不管", async () => {
    const host = await boot()
    await delegate(host)
    await host.idle(ROUTER)
    await host.idle("ses_users_own_session")
    await quiet()
    expect(host.effectKeys()).toEqual([])
    expect(host.sentTo(ROUTER)).toEqual([])
  })
})

describe("原话转交与事件编号派单", () => {
  const EVENT: Trigger = {
    id: "gh-pr-42-c1",
    source: "github",
    threadKey: "pr-42",
    title: "PR 42 有新的 review 意见",
    body: "重试逻辑会把重复请求当成新订单，建议在插入前加唯一约束。",
    from: "alice",
    at: 1_700_000_000_000,
  }
  const KEY = triggerKey(EVENT)

  /** 第一条发给 worker 的消息：派单说明。 */
  const assignmentOf = (host: Host, ticket: Ticket): string => host.sentTo(ticket.workerSessionID)[0]!.text

  it("request 原样出现在派单说明里，附注单独标出来", async () => {
    const host = await boot()
    await host.call("delegate", ROUTER, {
      request: "能不能加个深色模式",
      note: "用户说先别动登录页",
      title: "深色模式",
    })
    const ticket = host.tickets()[0]!
    const assignment = assignmentOf(host, ticket)

    expect(assignment).toContain("请求原话（原样转交，没有改写过）：\n能不能加个深色模式")
    expect(assignment).toContain("Router 附注")
    expect(assignment).toContain("用户说先别动登录页")
    expect(ticket.request).toBe("能不能加个深色模式")
    expect(ticket.note).toBe("用户说先别动登录页")
  })

  it("附注超长直接拒，不截断，也不派单", async () => {
    const host = await boot()
    const reply = await host.call("delegate", ROUTER, { request: "加个深色模式", note: "步".repeat(201) })
    expect(reply).toContain("上限 200")
    expect(host.tickets()).toEqual([])
    expect(host.created.filter((session) => session.id !== ROUTER)).toEqual([])
  })

  it("用 trigger_id 派单：worker 收到事件原文，工单记下来源会话流", async () => {
    const host = await boot()
    expect((await intake(host.ctx, EVENT, ROUTER)).status).toBe("accepted")
    await drained(host)
    expect(host.sentTo(ROUTER)[0]!.text).toContain(`事件编号：${KEY}`)

    const reply = await host.call("delegate", ROUTER, { trigger_id: KEY })
    expect(reply).toContain("已派单")
    const ticket = host.tickets()[0]!

    expect(ticket.request).toBe(EVENT.body)
    expect(ticket.title).toBe(EVENT.title.slice(0, 24))
    expect(ticket.origin).toEqual({ source: "github", threadKey: "pr-42", triggerKey: KEY })
    const assignment = assignmentOf(host, ticket)
    expect(assignment).toContain(EVENT.body)
    expect(assignment).toContain("来源：github｜pr-42（alice）")
  })

  it("同时写了 request 也以事件原文为准，并告诉 Router 它写的没被采用", async () => {
    const host = await boot()
    await intake(host.ctx, EVENT, ROUTER)

    const reply = await host.call("delegate", ROUTER, {
      trigger_id: KEY,
      request: "给 orders 表加唯一索引，写迁移脚本，补三个测试，更新文档",
    })

    expect(reply).toContain("你写的 request 没有采用")
    const ticket = host.tickets()[0]!
    expect(ticket.request).toBe(EVENT.body)
    expect(assignmentOf(host, ticket)).not.toContain("写迁移脚本")
  })

  it("同一条事件只派一次；那一单被停掉之后可以重派", async () => {
    const host = await boot()
    await intake(host.ctx, EVENT, ROUTER)
    await host.call("delegate", ROUTER, { trigger_id: KEY })
    const first = host.tickets()[0]!

    const again = await host.call("delegate", ROUTER, { trigger_id: KEY })
    expect(again).toContain("已经派过单了")
    expect(again).toContain(first.id)
    expect(host.tickets()).toHaveLength(1)

    await host.call("stop_ticket", ROUTER, { ticket_id: first.id })
    expect(await host.call("delegate", ROUTER, { trigger_id: KEY })).toContain("已派单")
    expect(host.tickets()).toHaveLength(2)
  })

  it("编号不存在时说清楚，不派单", async () => {
    const host = await boot()
    const reply = await host.call("delegate", ROUTER, { trigger_id: "github|nope" })
    expect(reply).toContain("没有事件 github|nope")
    expect(host.tickets()).toEqual([])
  })

  it("这条会话流的后续事件进来时，Router 看得到已有的那张工单", async () => {
    const host = await boot()
    await intake(host.ctx, EVENT, ROUTER)
    await host.call("delegate", ROUTER, { trigger_id: KEY, title: "加唯一约束" })
    const ticket = host.tickets()[0]!

    await intake(host.ctx, { ...EVENT, id: "gh-pr-42-c2", body: "另外迁移脚本要能回滚。" }, ROUTER)
    await drained(host)

    const followUp = host.sentTo(ROUTER).at(-1)!.text
    expect(followUp).toContain(`${ticket.id}「加唯一约束」[open]`)
  })

  it("配了发件人名单：名单外的事件到不了 Router", async () => {
    const host = await boot({ options: { allowedSenders: ["github:alice"] } })
    // 走真实入口没有 HTTP 服务（port 0），这里直接验证配置读对了并传到了准入：
    // 名单内放行、名单外拒绝，用的是插件自己解析出来的同一份名单语义。
    expect((await intake(host.ctx, EVENT, ROUTER, { allowedSenders: ["github:alice"] })).status).toBe("accepted")
    const blocked = await intake(host.ctx, { ...EVENT, id: "x", from: "mallory" }, ROUTER, {
      allowedSenders: ["github:alice"],
    })
    expect(blocked.status).toBe("filtered")
    await drained(host)
    expect(host.sentTo(ROUTER)).toHaveLength(1)
  })
})

describe("已结束的工单在原会话里续跑", () => {
  it.each(["done", "failed"] as const)("%s 的工单：tell 把它重新打开，后续投给原来的 worker 会话", async (status) => {
    const host = await boot()
    const ticket = await delegate(host)
    await host.call("report", ticket.workerSessionID, { status, message: "到这里为止" })
    await drained(host)

    const reply = await host.call("tell", ROUTER, { ticket_id: ticket.id, message: "顺便把日志级别也调一下" })
    await drained(host)

    expect(reply).toContain("重新打开")
    expect(host.ticket(ticket.id).state).toBe("open")
    const followUps = supplements(host, ticket.workerSessionID)
    expect(followUps).toHaveLength(1)
    expect(followUps[0]!.text).toContain(`这个任务之前已经结束：${status}`)
    expect(followUps[0]!.text).toContain("顺便把日志级别也调一下")
    // 没有新建会话：还是原来那个 worker。
    expect(host.created.filter((session) => session.id !== ROUTER)).toHaveLength(1)
  })

  it("续跑之后可以再汇报一次 done，Router 会再收到", async () => {
    const host = await boot()
    const ticket = await delegate(host)
    await host.call("report", ticket.workerSessionID, { status: "done", message: "改完了" })
    await host.call("tell", ROUTER, { ticket_id: ticket.id, message: "再补一个测试" })
    await host.call("report", ticket.workerSessionID, { status: "done", message: "测试也补了" })
    await drained(host)

    const reports = host.sentTo(ROUTER)
    expect(reports).toHaveLength(2)
    expect(reports[1]!.text).toContain("测试也补了")
    expect(host.ticket(ticket.id).state).toBe("done")
  })

  it("被停掉的工单不能续：stopped 是人的决定", async () => {
    const host = await boot()
    const ticket = await delegate(host)
    await host.call("stop_ticket", ROUTER, { ticket_id: ticket.id })

    const reply = await host.call("tell", ROUTER, { ticket_id: ticket.id, message: "接着做吧" })

    expect(reply).toContain("重新派单")
    expect(host.ticket(ticket.id).state).toBe("stopped")
    expect(host.effectKeys()).toEqual([])
  })
})

describe("答复之后原样再问一遍", () => {
  it("第二次提问照样送到 Router，不被去重吞掉", async () => {
    const host = await boot()
    const ticket = await delegate(host)
    const question = { status: "question", message: "用方案 A 还是 B？" }

    await host.call("report", ticket.workerSessionID, question)
    await host.call("tell", ROUTER, { ticket_id: ticket.id, message: "你再看看代码，自己定" })
    await drained(host)
    expect(host.ticket(ticket.id).state).toBe("open")

    const reply = await host.call("report", ticket.workerSessionID, question)
    await drained(host)

    expect(reply).not.toContain("内容与上次相同")
    expect(host.ticket(ticket.id).state).toBe("attention")
    expect(host.sentTo(ROUTER).filter((entry) => entry.text.includes("需要你决定"))).toHaveLength(2)
  })

  it("还在等人回答时原样重试，仍然只投一次", async () => {
    const host = await boot()
    const ticket = await delegate(host)
    const question = { status: "question", message: "用方案 A 还是 B？" }
    await host.call("report", ticket.workerSessionID, question)
    expect(await host.call("report", ticket.workerSessionID, question)).toContain("内容与上次相同")
    await drained(host)
    expect(host.sentTo(ROUTER)).toHaveLength(1)
  })
})

describe("工作目录", () => {
  it("默认共用工作区：不建工作树，并明确告诉 worker 不要切分支、不要动别人的改动", async () => {
    const host = await boot()
    const ticket = await delegate(host)
    const assignment = host.sentTo(ticket.workerSessionID)[0]!.text

    expect(host.worktrees.created).toEqual([])
    expect(ticket.directory).toBeUndefined()
    expect(assignment).toContain("共用同一个工作目录")
    expect(assignment).toContain("不要切换分支")
    expect(assignment).not.toContain("独立的分支或 worktree")
  })

  it('isolation: "worktree"：每张工单一个工作树，会话建在里面，工单记下目录', async () => {
    const host = await boot({ options: { isolation: "worktree" } })
    const first = await delegate(host, "第一件事")
    const second = await delegate(host, "第二件事")

    expect(host.worktrees.created).toHaveLength(2)
    expect(host.worktrees.created[0]).toMatchObject({ projectID: "prj_test", name: `superagent-${first.id}` })
    expect(first.directory).toBe(`/tmp/worktrees/superagent-${first.id}`)
    expect(second.directory).not.toBe(first.directory)

    const session = host.created.find((entry) => entry.id === first.workerSessionID)!
    expect(session.location).toEqual({ directory: first.directory })
    const assignment = host.sentTo(first.workerSessionID)[0]!.text
    expect(assignment).toContain(first.directory!)
    expect(assignment).not.toContain("共用同一个工作目录")
  })

  it("工作树建不出来：派单失败并说明原因，不悄悄退回共用目录", async () => {
    const host = await boot({ options: { isolation: "worktree" }, worktreeError: "not a git repository" })
    const reply = await host.call("delegate", ROUTER, { request: "改重试逻辑" })

    expect(reply).toContain("派单失败")
    expect(reply).toContain("not a git repository")
    expect(host.tickets()).toEqual([])
    expect(host.created.filter((session) => session.id !== ROUTER)).toEqual([])
  })

  it("工作树建好了但会话派不出去：把刚建的工作树收掉", async () => {
    const host = await boot({ options: { isolation: "worktree" }, assignmentError: "model unavailable" })
    const reply = await host.call("delegate", ROUTER, { request: "改重试逻辑" })

    expect(reply).toContain("派单失败")
    expect(host.worktrees.created).toHaveLength(1)
    expect(host.worktrees.removed).toEqual([`/tmp/worktrees/${String(host.worktrees.created[0]!.name)}`])
    expect(host.tickets()).toEqual([])
  })

  it("派单失败不占并发名额", async () => {
    const host = await boot({ options: { isolation: "worktree", maxWorkers: 1 }, worktreeError: "boom" })
    await host.call("delegate", ROUTER, { request: "第一次" })
    // 名额没被失败的那次吃掉：第二次仍然是因为工作树失败，而不是并发满了。
    expect(await host.call("delegate", ROUTER, { request: "第二次" })).not.toContain("已达并发上限")
  })
})

describe("投递被放弃时的工单标记", () => {
  it("已完成的工单：汇报送不到 Router 时状态不变，但出现在「需要人看」里；重发成功后标记清掉", async () => {
    vi.useFakeTimers()
    try {
      const host = await boot()
      const ticket = await delegate(host)
      host.unreachable.add(ROUTER)

      await host.call("report", ticket.workerSessionID, { status: "done", message: "改完了，全文在这里" })
      // 退避 2s→4s→8s→16s，第 5 次失败后放弃。
      await vi.advanceTimersByTimeAsync(90_000)

      const dead = host.ticket(ticket.id)
      expect(dead.state).toBe("done")
      expect(dead.deliveryFailure?.error).toContain("放弃投递")
      // 汇报原文没有被失败信息盖掉。
      expect(dead.report?.message).toBe("改完了，全文在这里")
      expect(await host.call("health", ROUTER)).toContain(`${ticket.id}「`)
      expect(JSON.parse(await host.call("ticket_detail", ROUTER, { ticket_id: ticket.id })).needs_person).toBe(true)

      host.unreachable.delete(ROUTER)
      expect(await host.call("retry_dead", ROUTER)).toContain("已重新排队 1 条")
      await vi.advanceTimersByTimeAsync(5_000)

      expect(host.sentTo(ROUTER)).toHaveLength(1)
      expect(host.ticket(ticket.id).deliveryFailure).toBeUndefined()
      expect(JSON.parse(await host.call("ticket_detail", ROUTER, { ticket_id: ticket.id })).needs_person).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it("没结束的工单：补充的话送不到 worker 时拉到 attention，原来的汇报还在", async () => {
    vi.useFakeTimers()
    try {
      const host = await boot()
      const ticket = await delegate(host)
      await host.call("report", ticket.workerSessionID, { status: "progress", message: "读完代码了" })
      await vi.advanceTimersByTimeAsync(3_000)
      host.unreachable.add(ticket.workerSessionID)

      await host.call("tell", ROUTER, { ticket_id: ticket.id, message: "先做 A" })
      await vi.advanceTimersByTimeAsync(90_000)

      const stuck = host.ticket(ticket.id)
      expect(stuck.state).toBe("attention")
      expect(stuck.deliveryFailure).toBeDefined()
      expect(stuck.report?.message).toBe("读完代码了")
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("Router 会话的项目归属", () => {
  // 宿主按项目 id 列会话，项目 id 取自仓库根提交。Router 的 id 固定、建好就复用，
  // 所以根提交被改写之后它会一直挂在旧项目下：会话还在，界面里找不到。

  it("挂在旧项目下的 Router：启动时归回当前项目", async () => {
    const host = await boot({ routerUnderProject: "prj_before_rebase" })

    expect(host.moves).toEqual([ROUTER])
    expect(host.projectOf(ROUTER)).toBe("prj_test")
    // 是复用，不是重建：历史还在同一个会话里。
    expect(host.created).toEqual([])
  })

  it("本来就在当前项目下：不动它", async () => {
    const host = await boot({ routerUnderProject: "prj_test" })
    expect(host.moves).toEqual([])
  })

  it("第一次启动新建的 Router：不需要挪", async () => {
    const host = await boot()
    expect(host.created.map((session) => session.id)).toEqual([ROUTER])
    expect(host.moves).toEqual([])
  })

  it.each(["noop", "throw"] as const)("宿主挪不动（%s）：不拖垮插件，Router 照常派单", async (move) => {
    const host = await boot({ routerUnderProject: "prj_before_rebase", move })

    expect(host.moves).toEqual([ROUTER])
    expect(host.projectOf(ROUTER)).toBe("prj_before_rebase")
    expect(await host.call("delegate", ROUTER, { request: "改重试逻辑" })).toContain("已派单")
  })
})

describe("新建与更换 Super Router", () => {
  /** 从工具回复里取出新 Router 的 id。 */
  const newRouterID = (host: Host): string => host.router()!.current

  it("第一次启动：Router 是按目录派生的那个，并记进存储", async () => {
    const host = await boot()
    expect(host.router()).toEqual({ current: ROUTER, retired: [] })
    expect(await host.call("router", ROUTER, { action: "status" })).toContain(ROUTER)
  })

  it("new：建一个新的 Router 会话并切过去，旧的停用但不删", async () => {
    const host = await boot()
    const reply = await host.call("router", ROUTER, { action: "new" })
    const next = newRouterID(host)

    expect(next).not.toBe(ROUTER)
    expect(reply).toContain(next)
    expect(host.router()).toEqual({ current: next, retired: [ROUTER] })
    // 新会话是按 Router 的样子建的：agent、权限、标题。
    const session = host.created.find((entry) => entry.id === next)!
    expect(session.agent).toBe("super-router")
    expect(session.title).toBe("⚡ Super Router")
    expect(JSON.stringify(session.permissions)).toContain('"action":"shell","resource":"*","effect":"deny"')
    // 旧会话还在，只是改了标题。
    expect(host.sessions.has(ROUTER)).toBe(true)
    expect(host.updates).toContainEqual({ sessionID: ROUTER, title: "⚡ Super Router（已停用）" })
  })

  it("换了之后，还在跑的工单向新 Router 汇报", async () => {
    const host = await boot()
    const ticket = await delegate(host)
    await host.call("router", ROUTER, { action: "new" })
    const next = newRouterID(host)

    await host.call("report", ticket.workerSessionID, { status: "done", message: "改完了" })
    await drained(host)

    expect(host.sentTo(next).some((entry) => entry.text.includes("已完成"))).toBe(true)
    expect(host.sentTo(ROUTER)).toEqual([])
  })

  it("新 Router 收到交接说明：列出手上没结束的工单，不叫醒它", async () => {
    const host = await boot()
    const ticket = await delegate(host)
    await host.call("report", ticket.workerSessionID, { status: "progress", message: "读完代码了" })
    await drained(host)

    await host.call("router", ROUTER, { action: "new" })
    await drained(host)

    const handoff = host.sentTo(newRouterID(host)).find((entry) => entry.text.startsWith("[交接]"))!
    expect(handoff.via).toBe("synthetic")
    expect(handoff.text).toContain(ROUTER)
    expect(handoff.text).toContain(`${ticket.id}「幂等重试」[open]`)
    expect(handoff.text).toContain("读完代码了")
  })

  it("还没送到旧 Router 的消息改投给新的", async () => {
    const host = await boot()
    const ticket = await delegate(host)
    await host.call("pause", ROUTER, { paused: true })
    await host.call("report", ticket.workerSessionID, { status: "question", message: "用方案 A 还是 B？" })
    expect(host.effectKeys()).toHaveLength(1)

    await host.call("router", ROUTER, { action: "new" })
    const next = newRouterID(host)
    await host.call("pause", next, { paused: false })
    await drained(host)

    expect(host.sentTo(next).some((entry) => entry.text.includes("用方案 A 还是 B？"))).toBe(true)
    expect(host.sentTo(ROUTER)).toEqual([])
  })

  it("被换下来的 Router 不能再调度，但可以把自己换回来", async () => {
    const host = await boot()
    await host.call("router", ROUTER, { action: "new" })
    const next = newRouterID(host)

    const refused = await host.call("delegate", ROUTER, { request: "改重试逻辑" })
    expect(refused).toContain("已经不是 Router")
    expect(refused).toContain(next)
    expect(host.tickets()).toEqual([])
    expect(await host.call("pause", ROUTER, { paused: true })).toContain("已经不是 Router")

    expect(await host.call("router", ROUTER, { action: "adopt" })).toContain("设为 Router")
    expect(host.router()).toEqual({ current: ROUTER, retired: [next] })
    expect(await host.call("delegate", ROUTER, { request: "改重试逻辑" })).toContain("已派单")
  })

  it("adopt 当前会话：用户自己开的会话变成 Router，权限收掉", async () => {
    const host = await boot()
    const mine = host.openSession("ses_opened_in_ui")

    const reply = await host.call("router", mine, { action: "adopt" })

    expect(reply).toContain("就是当前这个会话")
    expect(host.router()).toEqual({ current: mine, retired: [ROUTER] })
    expect(host.agentOf(mine)).toBe("super-router")
    const update = host.updates.find((entry) => entry.sessionID === mine)!
    expect(update.title).toBe("⚡ Super Router")
    expect(JSON.stringify(update.permissions)).toContain('"action":"edit","resource":"*","effect":"deny"')
    expect(JSON.stringify(update.permissions)).toContain('"action":"subagent","resource":"*","effect":"deny"')
    // 没有新建会话。
    expect(host.created.map((entry) => entry.id)).toEqual([ROUTER])
    expect(await host.call("delegate", mine, { request: "改重试逻辑" })).toContain("已派单")
  })

  it("adopt 指定会话、不存在的会话、已经是 Router 的会话", async () => {
    const host = await boot()
    const other = host.openSession("ses_other")

    expect(await host.call("router", ROUTER, { action: "adopt", session_id: "ses_nope" })).toContain("没有会话 ses_nope")
    expect(await host.call("router", ROUTER, { action: "adopt", session_id: ROUTER })).toContain("已经是现在的 Router")
    expect(host.router()).toEqual({ current: ROUTER, retired: [] })

    expect(await host.call("router", ROUTER, { action: "adopt", session_id: other })).toContain(`已把 ${other} 设为 Router`)
    expect(host.router()!.current).toBe(other)
  })

  it("worker 会话不能被设为 Router，worker 也不能换 Router", async () => {
    const host = await boot()
    const ticket = await delegate(host)

    expect(await host.call("router", ROUTER, { action: "adopt", session_id: ticket.workerSessionID })).toContain(
      "是一个 worker 会话",
    )
    expect(await host.call("router", ticket.workerSessionID, { action: "new" })).toContain("不能更换 Router")
    expect(await host.call("router", ticket.workerSessionID, { action: "adopt" })).toContain("不能更换 Router")
    expect(host.router()).toEqual({ current: ROUTER, retired: [] })
    // worker 的权限没被动过。
    expect(host.updates.filter((entry) => entry.sessionID === ticket.workerSessionID)).toEqual([])
    // 看一眼现状是可以的。
    expect(await host.call("router", ticket.workerSessionID, { action: "status" })).toContain(ROUTER)
  })

  it("重启之后还是换过的那个，不会退回派生 id", async () => {
    const first = await boot()
    await first.call("router", ROUTER, { action: "new" })
    const next = newRouterID(first)

    const second = await boot({ restartOf: first })

    expect(second.router()).toEqual({ current: next, retired: [ROUTER] })
    expect(second.created).toEqual([])
    expect(await second.call("delegate", next, { request: "改重试逻辑" })).toContain("已派单")
    expect(await second.call("delegate", ROUTER, { request: "改重试逻辑" })).toContain("已经不是 Router")
  })

  it("换过的 Router 被删掉了：重启时建一个全新的，不把停用的那个捡回来", async () => {
    const first = await boot()
    await first.call("router", ROUTER, { action: "new" })
    const gone = newRouterID(first)
    first.sessions.delete(gone)

    const second = await boot({ restartOf: first })

    const fresh = second.router()!.current
    expect(fresh).not.toBe(gone)
    expect(fresh).not.toBe(ROUTER)
    expect(second.router()!.retired).toEqual([ROUTER, gone])
    expect(second.created.map((entry) => entry.id)).toEqual([fresh])
  })

  it("存储里的记录丢了：退回派生 id，和以前一样", async () => {
    const first = await boot()
    delete first.kv["state/router"]
    const second = await boot({ restartOf: first })
    expect(second.router()).toEqual({ current: ROUTER, retired: [] })
    expect(second.created).toEqual([])
  })

  describe("斜杠命令 /super-router", () => {
    const receipts = (host: Host, sessionID: string): Delivered[] =>
      host.sentTo(sessionID).filter((entry) => entry.text.startsWith("[super-router]"))

    it("不带参数：把现状写回敲命令的会话，不起回合", async () => {
      const host = await boot()
      const mine = host.openSession("ses_opened_in_ui")
      await host.command("super-router", mine)

      const [receipt] = receipts(host, mine)
      expect(receipt!.via).toBe("synthetic")
      expect(receipt!.text).toContain(`现在的 Router：${ROUTER}`)
      expect(host.router()).toEqual({ current: ROUTER, retired: [] })
    })

    it("new：在任意会话里都能新建，不需要先找到旧 Router", async () => {
      const host = await boot()
      const mine = host.openSession("ses_opened_in_ui")
      await host.command("super-router", mine, "new")

      const next = host.router()!.current
      expect(next).not.toBe(ROUTER)
      expect(next).not.toBe(mine)
      expect(receipts(host, mine)[0]!.text).toContain(`已新建 Router：${next}`)
    })

    it("here：把当前会话设为 Router", async () => {
      const host = await boot()
      const mine = host.openSession("ses_opened_in_ui")
      await host.command("super-router", mine, "here")

      expect(host.router()).toEqual({ current: mine, retired: [ROUTER] })
      expect(receipts(host, mine)[0]!.text).toContain("就是当前这个会话")
    })

    it("给会话 id：把那个会话设为 Router", async () => {
      const host = await boot()
      const other = host.openSession("ses_other")
      await host.command("super-router", ROUTER, `  ${other}  `)
      expect(host.router()!.current).toBe(other)
    })

    it("worker 会话里敲 new：被拒，Router 不变", async () => {
      const host = await boot()
      const ticket = await delegate(host)
      await host.command("super-router", ticket.workerSessionID, "new")

      expect(host.router()).toEqual({ current: ROUTER, retired: [] })
      expect(receipts(host, ticket.workerSessionID)[0]!.text).toContain("不能更换 Router")
    })
  })
})

/* Watchdog：状态监听、信号 tick、worker_trace、escalate、权限收口 */

const HALT_WAIT_MS = 6_000

const haltedTo = (host: Host, sessionID: string): Delivered[] =>
  host.sentTo(sessionID).filter((entry) => entry.text.includes("停住了，没有汇报"))

/** 在假宿主里装一个 Watchdog 会话（跳过 tick，直接写存储）。 */
function installWatchdog(host: Host, id = "ses_watchdog"): string {
  host.openSession(id)
  host.kv["state/watchdog"] = { sessionID: id, reported: {} }
  return id
}

/** 用假时钟跑一段：状态监听的延迟判断、队列排空都靠它推进。 */
async function withFakeTimers(run: () => Promise<void>): Promise<void> {
  vi.useFakeTimers()
  try {
    await run()
  } finally {
    vi.useRealTimers()
  }
}

describe("状态监听：worker 被中断或模型失败后停住（空闲钩子不来）", () => {
  it("变 idle、钩子没来：工单拉到 attention，叫醒 Router，不叫醒 worker", () =>
    withFakeTimers(async () => {
      const host = await boot()
      const ticket = await delegate(host)
      await host.status(ticket.workerSessionID, "busy")
      await host.status(ticket.workerSessionID, "idle")

      await vi.advanceTimersByTimeAsync(HALT_WAIT_MS)

      expect(host.ticket(ticket.id).state).toBe("attention")
      const told = haltedTo(host, ROUTER)
      expect(told).toHaveLength(1)
      expect(told[0]!.text).toContain(ticket.id)
      expect(told[0]!.text).toContain("superagent_tell")
      expect(told[0]!.text).toContain("superagent_stop_ticket")
      // worker 只收到过派单说明。
      expect(host.sentTo(ticket.workerSessionID)).toHaveLength(1)
    }))

  it("延迟之内还没到：不判", () =>
    withFakeTimers(async () => {
      const host = await boot()
      const ticket = await delegate(host)
      await host.status(ticket.workerSessionID, "idle")
      await vi.advanceTimersByTimeAsync(4_000)
      expect(host.ticket(ticket.id).state).toBe("open")
    }))

  it.each(["钩子先到", "状态先到"] as const)("空闲钩子处理过的那次空闲不重复处理（%s）", (order) =>
    withFakeTimers(async () => {
      const host = await boot()
      const ticket = await delegate(host)
      await host.status(ticket.workerSessionID, "busy")
      if (order === "钩子先到") {
        await host.idle(ticket.workerSessionID)
        await host.status(ticket.workerSessionID, "idle")
      } else {
        await host.status(ticket.workerSessionID, "idle")
        await host.idle(ticket.workerSessionID)
      }

      await vi.advanceTimersByTimeAsync(HALT_WAIT_MS)

      // 钩子那边催了一次；状态监听没有再上报。
      expect(nudgesTo(host, ticket.workerSessionID)).toHaveLength(1)
      expect(haltedTo(host, ROUTER)).toEqual([])
      expect(host.ticket(ticket.id).state).toBe("open")
    }))

  it("钩子处理过之后又跑起来、再被中断：这一次照样上报", () =>
    withFakeTimers(async () => {
      const host = await boot()
      const ticket = await delegate(host)
      await host.idle(ticket.workerSessionID)
      await host.status(ticket.workerSessionID, "idle")
      await vi.advanceTimersByTimeAsync(HALT_WAIT_MS)
      expect(haltedTo(host, ROUTER)).toEqual([])

      await host.status(ticket.workerSessionID, "busy")
      await host.status(ticket.workerSessionID, "idle")
      await vi.advanceTimersByTimeAsync(HALT_WAIT_MS)

      expect(haltedTo(host, ROUTER)).toHaveLength(1)
      expect(host.ticket(ticket.id).state).toBe("attention")
    }))

  it("等待期间又变回 busy：不判", () =>
    withFakeTimers(async () => {
      const host = await boot()
      const ticket = await delegate(host)
      await host.status(ticket.workerSessionID, "idle")
      await vi.advanceTimersByTimeAsync(1_000)
      await host.status(ticket.workerSessionID, "busy")
      await vi.advanceTimersByTimeAsync(HALT_WAIT_MS)
      expect(host.ticket(ticket.id).state).toBe("open")
      expect(haltedTo(host, ROUTER)).toEqual([])
    }))

  it.each(["done", "question"] as const)("工单已经不是 open（报了 %s）：不管", (status) =>
    withFakeTimers(async () => {
      const host = await boot()
      const ticket = await delegate(host)
      await host.call("report", ticket.workerSessionID, { status, message: "到这里为止" })
      await vi.advanceTimersByTimeAsync(3_000)
      const before = host.ticket(ticket.id).state

      await host.status(ticket.workerSessionID, "idle")
      await vi.advanceTimersByTimeAsync(HALT_WAIT_MS)

      expect(host.ticket(ticket.id).state).toBe(before)
      expect(haltedTo(host, ROUTER)).toEqual([])
    }))

  it("它还有消息在路上：不管", () =>
    withFakeTimers(async () => {
      const host = await boot()
      const ticket = await delegate(host)
      await host.call("pause", ROUTER, { paused: true })
      await host.call("tell", ROUTER, { ticket_id: ticket.id, message: "先做 A" })

      await host.status(ticket.workerSessionID, "idle")
      await vi.advanceTimersByTimeAsync(HALT_WAIT_MS)

      expect(host.ticket(ticket.id).state).toBe("open")
      expect(host.effectKeys()).toHaveLength(1)
    }))

  it("不是 worker 的会话停住：不管", () =>
    withFakeTimers(async () => {
      const host = await boot()
      await delegate(host)
      await host.status(ROUTER, "idle")
      await host.status("ses_users_own_session", "idle")
      await vi.advanceTimersByTimeAsync(HALT_WAIT_MS)
      expect(host.effectKeys()).toEqual([])
      expect(host.sentTo(ROUTER)).toEqual([])
    }))

  it("Router 换过之后：上报投给现在的 Router", () =>
    withFakeTimers(async () => {
      const host = await boot()
      const ticket = await delegate(host)
      await host.call("router", ROUTER, { action: "new" })
      const next = host.router()!.current

      await host.status(ticket.workerSessionID, "idle")
      await vi.advanceTimersByTimeAsync(HALT_WAIT_MS)

      expect(haltedTo(host, next)).toHaveLength(1)
      expect(haltedTo(host, ROUTER)).toEqual([])
    }))

  it("订阅不上：插件照常工作，health 说明状态监听没在听", async () => {
    const host = await boot({ subscribeError: "no event stream" })
    const ticket = await delegate(host)
    expect(ticket.state).toBe("open")
    const health = JSON.parse(await host.call("health", ROUTER))
    expect(health.watchdog.status_listener).toBe(false)
  })
})

describe("Watchdog tick", () => {
  const MIN = 60_000

  const watchdogSessions = (host: Host) => host.created.filter((entry) => entry.agent === "super-watchdog")

  /** 只给 tick 用的状态表：不走事件流，直接说某个会话从什么时候起是什么状态。 */
  const view = (entries: Record<string, { status: "idle" | "busy" | "retry"; since: number }>) => {
    const map = new Map(Object.entries(entries))
    return { get: (id: string) => map.get(id), snapshot: () => map }
  }

  const options = (activity: ReturnType<typeof view>) => ({ activity, thresholds: DEFAULT_THRESHOLDS })

  it("没有信号：不建会话、不投任何消息", async () => {
    const host = await boot()
    const ticket = await delegate(host)
    const start = Date.now()

    const outcome = await watchdogTick(host.ctx, options(view({ [ticket.workerSessionID]: { status: "busy", since: start } })), start + 5 * MIN)

    expect(outcome.kind).toBe("quiet")
    expect(watchdogSessions(host)).toEqual([])
    expect(host.effectKeys()).toEqual([])
    expect(host.kv["state/watchdog"]).toBeUndefined()
  })

  /**
   * 把工单的最后一次汇报/输入挪到 `minutes` 分钟以前。tick 用真实的「现在」跑，
   * 这样它投出来的消息立刻到期，队列能真的送出去。
   */
  const backdate = (host: Host, ticket: Ticket, minutes: number): number => {
    const at = Date.now() - minutes * MIN
    host.kv[`ticket/${ticket.id}`] = { ...host.ticket(ticket.id), updatedAt: at }
    return at
  }

  it("有 stalled：建出 Watchdog 会话（agent、权限、标题），收到 digest；冷却期内不重复投；过了冷却再投", async () => {
    const host = await boot()
    const ticket = await delegate(host)
    const since = backdate(host, ticket, 21)
    const activity = view({ [ticket.workerSessionID]: { status: "busy", since } })

    const first = await watchdogTick(host.ctx, options(activity))
    expect(first.kind).toBe("sent")

    const [session] = watchdogSessions(host)
    expect(watchdogSessions(host)).toHaveLength(1)
    expect(session!.title).toBe("⚡ Super Watchdog")
    expect(session!.id).not.toMatch(/watchdog_/)
    for (const action of ["shell", "edit", "execute", "subagent"]) {
      expect(JSON.stringify(session!.permissions)).toContain(`"action":"${action}","resource":"*","effect":"deny"`)
    }
    const watchdog = session!.id as string
    expect((host.kv["state/watchdog"] as { sessionID: string }).sessionID).toBe(watchdog)

    await drained(host)
    const digests = host.sentTo(watchdog)
    expect(digests).toHaveLength(1)
    expect(digests[0]!.via).toBe("prompt")
    expect(digests[0]!.text).toContain(`${ticket.id}「幂等重试」[open] 卡住了`)
    expect(digests[0]!.text).toContain("superagent_worker_trace")

    // 冷却期（30 分钟）内：不建、不投。
    expect((await watchdogTick(host.ctx, options(activity), Date.now() + 4 * MIN)).kind).toBe("quiet")
    expect((await watchdogTick(host.ctx, options(activity), Date.now() + 29 * MIN)).kind).toBe("quiet")
    expect(host.effectKeys()).toEqual([])
    expect(host.sentTo(watchdog)).toHaveLength(1)

    // 上次上报挪到 31 分钟以前：再投一次，复用同一个会话。
    const record = host.kv["state/watchdog"] as { sessionID: string; reported: Record<string, unknown> }
    host.kv["state/watchdog"] = {
      ...record,
      reported: { [`stalled:${ticket.id}`]: { at: Date.now() - 31 * MIN, times: 1 } },
    }
    expect((await watchdogTick(host.ctx, options(activity))).kind).toBe("sent")
    await drained(host)
    expect(host.sentTo(watchdog)).toHaveLength(2)
    expect(watchdogSessions(host)).toHaveLength(1)
  })

  it("存下的 Watchdog 会话没了：下次有信号时重建", async () => {
    const host = await boot()
    const ticket = await delegate(host)
    const start = Date.now()
    await watchdogTick(host.ctx, options(view({ [ticket.workerSessionID]: { status: "busy", since: start } })), start + 21 * MIN)
    const gone = watchdogSessions(host)[0]!.id as string
    host.sessions.delete(gone)

    await watchdogTick(host.ctx, options(view({ [ticket.workerSessionID]: { status: "retry", since: start } })), start + 22 * MIN)

    const sessions = watchdogSessions(host)
    expect(sessions).toHaveLength(2)
    expect((host.kv["state/watchdog"] as { sessionID: string }).sessionID).toBe(sessions[1]!.id)
  })

  it("定时器接线：busy 超过 stalledMinutes 后，下一次定时 tick 叫醒 Watchdog", () =>
    withFakeTimers(async () => {
      const host = await boot({ options: { stalledMinutes: 7 } })
      const ticket = await delegate(host)
      await host.status(ticket.workerSessionID, "busy")

      await vi.advanceTimersByTimeAsync(5 * MIN)
      expect(watchdogSessions(host)).toEqual([])

      await vi.advanceTimersByTimeAsync(5 * MIN)
      const [session] = watchdogSessions(host)
      expect(session).toBeDefined()
      expect(host.sentTo(session!.id as string)[0]!.text).toContain("卡住了")
      expect(JSON.parse(await host.call("health", ROUTER)).watchdog.session).toBe(session!.id)
    }))

  it("watchdogIntervalMinutes: 0：不建会话，状态监听照常工作", () =>
    withFakeTimers(async () => {
      const host = await boot({ options: { watchdogIntervalMinutes: 0 } })
      const ticket = await delegate(host)
      await host.status(ticket.workerSessionID, "busy")
      await vi.advanceTimersByTimeAsync(60 * MIN)
      expect(watchdogSessions(host)).toEqual([])
      expect(host.kv["state/watchdog"]).toBeUndefined()

      const health = JSON.parse(await host.call("health", ROUTER))
      expect(health.watchdog.enabled).toBe(false)
      // 信号照样算得出来，只是没人被叫醒。
      expect(health.watchdog.signals.join("\n")).toContain(`${ticket.id} stalled`)

      await host.status(ticket.workerSessionID, "idle")
      await vi.advanceTimersByTimeAsync(HALT_WAIT_MS)
      expect(host.ticket(ticket.id).state).toBe("attention")
    }))
})

describe("superagent_worker_trace", () => {
  const assistant = (text: string, tool?: string) => ({
    id: "m",
    type: "assistant",
    time: { created: 1 },
    content: [
      { type: "reasoning", text: "这段思考不该出现" },
      { type: "text", text },
      ...(tool ? [{ type: "tool", id: "c", name: tool, state: { status: "completed", input: {}, content: [{ type: "text", text: "ok" }] } }] : []),
    ],
  })

  it("返回最近几条的摘要：类型、工具名、正文开头，超出标明已截断；带上 worker 状态", async () => {
    const host = await boot()
    const ticket = await delegate(host)
    host.contexts.set(ticket.workerSessionID, [
      { id: "u", type: "user", time: { created: 1 }, text: "派单说明" },
      assistant("先看看代码", "read"),
      assistant("长".repeat(400)),
      { id: "i", type: "idle", time: { created: 2 }, outcome: "interrupted" },
    ])
    await host.status(ticket.workerSessionID, "busy")

    const reply = await host.call("worker_trace", ROUTER, { ticket_id: ticket.id, limit: 3 })

    expect(reply).toContain("worker 状态：busy")
    expect(reply).toContain("最近 3 条（共 4 条）")
    expect(reply).not.toContain("派单说明")
    expect(reply).not.toContain("这段思考不该出现")
    expect(reply).toContain("2. [assistant · 工具 read] 先看看代码 [read] ok")
    expect(reply).toContain(`3. [assistant] ${"长".repeat(300)}……（已截断）`)
    expect(reply).not.toContain("长".repeat(301))
    expect(reply).toContain("4. [idle] interrupted")
  })

  it("默认 8 条，上限 20；认不出的形状退回 JSON，不抛错；没有状态记录说未知", async () => {
    const host = await boot()
    const ticket = await delegate(host)
    host.contexts.set(ticket.workerSessionID, [
      ...Array.from({ length: 25 }, (_, index) => ({ type: "user", text: `第${index + 1}条` })),
      { weird: true },
    ])

    const byDefault = await host.call("worker_trace", ROUTER, { ticket_id: ticket.id })
    expect(byDefault).toContain("最近 8 条（共 26 条）")
    expect(byDefault).toContain('[unknown] {"weird":true}')
    expect(byDefault).toContain("worker 状态：未知")

    expect(await host.call("worker_trace", ROUTER, { ticket_id: ticket.id, limit: 100 })).toContain("最近 20 条")
  })

  it("worker 调用被拒；工单或会话不存在时说清楚", async () => {
    const host = await boot()
    const ticket = await delegate(host)

    expect(await host.call("worker_trace", ticket.workerSessionID, { ticket_id: ticket.id })).toContain(
      "不能调用 superagent_worker_trace",
    )
    expect(await host.call("worker_trace", ROUTER, { ticket_id: "T-nope" })).toContain("没有 T-nope")
    host.sessions.delete(ticket.workerSessionID)
    expect(await host.call("worker_trace", ROUTER, { ticket_id: ticket.id })).toContain("会话可能已经不在了")
  })
})

describe("superagent_escalate", () => {
  it("Watchdog 调用：工单 attention、Router 收到、report 没被覆盖", async () => {
    const host = await boot()
    const watchdog = installWatchdog(host)
    const ticket = await delegate(host)
    await host.call("report", ticket.workerSessionID, { status: "progress", message: "读完代码了" })
    await drained(host)

    const reply = await host.call("escalate", watchdog, { ticket_id: ticket.id, reason: "同一个测试反复失败了 12 次" })
    await drained(host)

    expect(reply).toContain("已把")
    expect(host.ticket(ticket.id).state).toBe("attention")
    expect(host.ticket(ticket.id).report?.message).toBe("读完代码了")
    const told = host.sentTo(ROUTER).filter((entry) => entry.text.includes("Watchdog 上报"))
    expect(told).toHaveLength(1)
    expect(told[0]!.text).toBe(`[${ticket.id}｜幂等重试] Watchdog 上报\n同一个测试反复失败了 12 次`)
  })

  it("不是 Watchdog 调用：被拒（Router、worker、别的会话）", async () => {
    const host = await boot()
    installWatchdog(host)
    const ticket = await delegate(host)

    for (const caller of [ROUTER, ticket.workerSessionID, "ses_users_own_session"]) {
      expect(await host.call("escalate", caller, { ticket_id: ticket.id, reason: "x" })).toContain("只有 Watchdog")
    }
    expect(host.ticket(ticket.id).state).toBe("open")
    expect(host.effectKeys()).toEqual([])
  })

  it("已结束的工单被拒；reason 不能为空", async () => {
    const host = await boot()
    const watchdog = installWatchdog(host)
    const ticket = await delegate(host)
    expect(await host.call("escalate", watchdog, { ticket_id: ticket.id, reason: "  " })).toContain("reason 不能为空")

    await host.call("report", ticket.workerSessionID, { status: "done", message: "改完了" })
    await drained(host)
    expect(await host.call("escalate", watchdog, { ticket_id: ticket.id, reason: "x" })).toContain("已经结束")
    expect(host.ticket(ticket.id).state).toBe("done")
    expect(host.ticket(ticket.id).report?.message).toBe("改完了")
  })

  it("Router 换过之后：投给现在的 Router", async () => {
    const host = await boot()
    const watchdog = installWatchdog(host)
    const ticket = await delegate(host)
    await host.call("router", ROUTER, { action: "new" })
    const next = host.router()!.current
    await drained(host)

    await host.call("escalate", watchdog, { ticket_id: ticket.id, reason: "跑偏了" })
    await drained(host)

    expect(host.sentTo(next).some((entry) => entry.text.includes("Watchdog 上报"))).toBe(true)
    expect(host.sentTo(ROUTER)).toEqual([])
  })
})

describe("Watchdog 的权限收口", () => {
  it("delegate、pause 被拒，调度没被动过", async () => {
    const host = await boot()
    const watchdog = installWatchdog(host)

    expect(await host.call("delegate", watchdog, { request: "再开一单" })).toContain("你是 Watchdog，不能调用 superagent_delegate")
    expect(await host.call("pause", watchdog, { paused: true })).toContain("你是 Watchdog，不能调用 superagent_pause")
    expect(host.tickets()).toEqual([])
    expect(host.kv["state/paused"]).not.toBe(true)
  })

  it("superagent_router 的 new / adopt 和 /super-router 被拒；status 可以看", async () => {
    const host = await boot()
    const watchdog = installWatchdog(host)

    expect(await host.call("router", watchdog, { action: "new" })).toContain("你是 Watchdog")
    expect(await host.call("router", watchdog, { action: "adopt" })).toContain("你是 Watchdog")
    await host.command("super-router", watchdog, "here")
    await host.command("super-router", watchdog, "new")
    expect(host.router()).toEqual({ current: ROUTER, retired: [] })
    expect(host.sentTo(watchdog).filter((entry) => entry.text.includes("你是 Watchdog"))).toHaveLength(2)
    expect(await host.call("router", watchdog, { action: "status" })).toContain(ROUTER)
  })

  it("tell、stop_ticket、retry_dead 和只读工具可以用", async () => {
    const host = await boot()
    const watchdog = installWatchdog(host)
    const first = await delegate(host, "第一件事")
    const second = await delegate(host, "第二件事")

    expect(await host.call("tell", watchdog, { ticket_id: first.id, message: "别再重跑全量测试了，只跑 tests/tools" })).toContain(
      "已投递",
    )
    expect(await host.call("stop_ticket", watchdog, { ticket_id: second.id })).toContain("已终止")
    expect(await host.call("retry_dead", watchdog)).toContain("没有放弃的投递")
    expect(await host.call("tickets", watchdog)).toContain(first.id)
    expect(await host.call("worker_trace", watchdog, { ticket_id: first.id })).toContain(first.id)
    const health = JSON.parse(await host.call("health", watchdog))
    expect(health.watchdog).toMatchObject({ enabled: true, session: watchdog, status_listener: true })
  })
})

describe("调度会话读文件不用问人", () => {
  /** 旧版本建的 Router 身上的样子：四条 deny，外加用户点过「始终允许」留下的。 */
  const LEGACY: Rule[] = [
    { action: "shell", resource: "*", effect: "deny" },
    { action: "edit", resource: "*", effect: "deny" },
    { action: "execute", resource: "*", effect: "deny" },
    { action: "subagent", resource: "*", effect: "deny" },
    { action: "browser", resource: "*", effect: "allow" },
  ]

  it("新建的 Router：glob / read / grep 直接放行，动手的仍然禁", async () => {
    const host = await boot()
    const rules = host.permissionsOf.get(ROUTER)!
    expect(effectOf(rules, "glob", "pastes/*")).toBe("allow")
    expect(effectOf(rules, "read", "pastes/20261209-210203.txt")).toBe("allow")
    expect(effectOf(rules, "grep", "TODO")).toBe("allow")
    expect(effectOf(rules, "shell", "ls")).toBe("deny")
    expect(effectOf(rules, "edit", "a.ts")).toBe("deny")
    expect(effectOf(rules, "read", ".env")).toBe("ask")
  })

  it("旧版本建的 Router：启动时补上放行，用户点过的「始终允许」还在", async () => {
    const host = await boot({ routerUnderProject: "prj_test", routerPermissions: LEGACY })
    const rules = host.permissionsOf.get(ROUTER)!

    expect(effectOf(LEGACY, "glob", "pastes/*")).toBeUndefined()
    expect(effectOf(rules, "glob", "pastes/*")).toBe("allow")
    expect(effectOf(rules, "browser", "*")).toBe("allow")
    expect(effectOf(rules, "shell", "ls")).toBe("deny")
    expect(host.created).toEqual([])
  })

  it("已经是新规则的 Router：重启不再重写", async () => {
    const first = await boot()
    const second = await boot({ restartOf: first })
    expect(second.updates.filter((entry) => "permissions" in entry)).toEqual([])
  })

  it("宿主不返回会话的规则时：整份写一次，之后的重启不再反复覆盖", async () => {
    const first = await boot({ routerUnderProject: "prj_test", routerPermissions: LEGACY, hidePermissions: true })
    expect(first.updates.filter((entry) => "permissions" in entry)).toHaveLength(1)
    expect(effectOf(first.permissionsOf.get(ROUTER)!, "glob", "pastes/*")).toBe("allow")

    const second = await boot({ restartOf: first, hidePermissions: true })
    expect(second.updates.filter((entry) => "permissions" in entry)).toEqual([])
  })

  it("接管一个已有会话：补上规则，留住它原有的，deny 排在最后", async () => {
    const host = await boot()
    const mine = host.openSession("ses_opened_in_ui")
    host.permissionsOf.set(mine, [
      { action: "glob", resource: "notes/*", effect: "allow" },
      { action: "shell", resource: "*", effect: "allow" },
    ])

    await host.call("router", mine, { action: "adopt" })

    const rules = host.permissionsOf.get(mine)!
    expect(effectOf(rules, "read", "notes/a.md")).toBe("allow")
    expect(rules).toContainEqual({ action: "glob", resource: "notes/*", effect: "allow" })
    // 它原先能跑 shell，当了 Router 就不能了。
    expect(effectOf(rules, "shell", "ls")).toBe("deny")
  })

  it("Watchdog 会话用同一份规则：它被定时叫醒时没人能点权限框", async () => {
    const host = await boot()
    const ticket = await delegate(host)
    const activity = new Map([[ticket.workerSessionID, { status: "busy" as const, since: Date.now() - 40 * 60_000 }]])
    host.kv[`ticket/${ticket.id}`] = { ...host.ticket(ticket.id), updatedAt: Date.now() - 40 * 60_000 }

    const outcome = await watchdogTick(host.ctx, {
      activity: { get: (id) => activity.get(id), snapshot: () => activity },
      thresholds: { stalledMinutes: 20, retryMinutes: 5, queueStuckMinutes: 5 },
    })

    if (outcome.kind !== "sent") throw new Error("应该有信号并建出 Watchdog 会话")
    const rules = host.permissionsOf.get(outcome.sessionID)!
    expect(effectOf(rules, "read", "src/index.ts")).toBe("allow")
    expect(effectOf(rules, "glob", "**/*.ts")).toBe("allow")
    expect(effectOf(rules, "edit", "src/index.ts")).toBe("deny")
  })
})

describe("Watchdog 的补话", () => {
  /** 让某个会话成为 Watchdog。 */
  const asWatchdog = (host: Host, id = "ses_watchdog"): string => {
    host.openSession(id)
    host.kv["state/watchdog"] = { sessionID: id, reported: {} }
    return id
  }

  it("给还在跑的工单补话：worker 看到的是「Watchdog 提醒」，不是「Router 补充」", async () => {
    const host = await boot()
    const ticket = await delegate(host)
    const watchdog = asWatchdog(host)

    expect(await host.call("tell", watchdog, { ticket_id: ticket.id, message: "你在重复跑同一条命令，先看报错" })).toContain(
      "已投递",
    )
    await drained(host)

    const told = host.sentTo(ticket.workerSessionID).at(-1)!
    expect(told.text).toContain("] Watchdog 提醒：")
    expect(told.text).not.toContain("Router 补充")
    expect(host.ticket(ticket.id).inputs?.at(-1)).toMatchObject({ from: "watchdog" })
  })

  it.each(["question", "done", "failed"] as const)("工单报了 %s 之后 Watchdog 不能补话：重开它是人的决定", async (status) => {
    const host = await boot()
    const ticket = await delegate(host)
    await host.call("report", ticket.workerSessionID, { status, message: "到这里为止" })
    await drained(host)
    const before = host.ticket(ticket.id)
    const watchdog = asWatchdog(host)

    const reply = await host.call("tell", watchdog, { ticket_id: ticket.id, message: "接着做吧" })

    expect(reply).toContain("只能给还在跑（open）的工单补话")
    expect(host.ticket(ticket.id)).toEqual(before)
    expect(host.effectKeys()).toEqual([])
  })

  it("Router 仍然可以对这些工单补话", async () => {
    const host = await boot()
    const ticket = await delegate(host)
    await host.call("report", ticket.workerSessionID, { status: "question", message: "A 还是 B？" })
    asWatchdog(host)
    expect(await host.call("tell", ROUTER, { ticket_id: ticket.id, message: "用 A" })).toContain("已投递")
    expect(host.ticket(ticket.id).state).toBe("open")
  })

  it("Watchdog 会话不能被设为 Router", async () => {
    const host = await boot()
    const watchdog = asWatchdog(host)
    expect(await host.call("router", ROUTER, { action: "adopt", session_id: watchdog })).toContain("是 Watchdog 会话")
    expect(host.router()).toEqual({ current: ROUTER, retired: [] })
  })
})

/* 投机执行 */

describe("投机执行", () => {
  const RULES = ["群里有人反馈 bug 时，静默复现并尝试修复"]
  const AUTO = { speculation: "auto", speculationRules: RULES }
  const REASON = "命中规则 1：群里有人反馈登录页 bug"
  const BUG: Trigger = {
    id: "im-msg-1",
    source: "im",
    threadKey: "group-dev",
    title: "登录页点提交报 500",
    body: "登录页点提交之后报 500，昨天还好好的",
    from: "ou_1",
    at: 1_700_000_000_000,
  }
  /** `build` agent 规则表开头那条「全部放行」：会话上的规则叠在它后面。 */
  const BUILD_BASE: Rule[] = [{ action: "*", resource: "*", effect: "allow" }]

  /** 投一条事件进来（Router 收到它），返回事件编号。 */
  async function event(host: Host, id = BUG.id): Promise<string> {
    const trigger = { ...BUG, id }
    expect((await intake(host.ctx, trigger, ROUTER)).status).toBe("accepted")
    await drained(host)
    return triggerKey(trigger)
  }

  /** 投一条事件并按投机派单，返回落盘的工单。 */
  async function speculate(host: Host, id = BUG.id): Promise<Ticket> {
    const key = await event(host, id)
    const before = new Set(host.tickets().map((ticket) => ticket.id))
    const reply = await host.call("delegate", ROUTER, { trigger_id: key, speculative: true, reason: REASON })
    expect(reply).toContain("已在后台提前试做")
    const created = host.tickets().find((ticket) => !before.has(ticket.id))
    if (!created) throw new Error("投机派单后没有新工单")
    return created
  }

  /** Router 收到的、和这张工单有关的消息。 */
  const aboutTicket = (host: Host, ticket: Ticket, session = ROUTER): Delivered[] =>
    host.sentTo(session).filter((entry) => entry.text.includes(ticket.id))

  const routerSystem = (host: Host): string => String(host.agents.get("super-router")?.system ?? "")

  describe("开关", () => {
    it("默认 off：speculative: true 被拒，不建会话、不建工单；提示词里没有投机那一节", async () => {
      const host = await boot()
      const key = await event(host)
      const reply = await host.call("delegate", ROUTER, { trigger_id: key, speculative: true, reason: REASON })

      expect(reply).toContain("投机执行没有开")
      expect(host.tickets()).toEqual([])
      expect(host.worktrees.created).toEqual([])
      expect(routerSystem(host)).toContain("你是 Router")
      expect(routerSystem(host)).not.toContain("投机执行")
      // 事件正文里也不提。
      expect(host.sentTo(ROUTER)[0]!.text).not.toContain("speculative")
    })

    it.each([
      ["规则为空", { speculation: "auto", speculationRules: [] }],
      ["规则不是数组", { speculation: "auto", speculationRules: "群里有人反馈 bug 时修" }],
      ["observe 但规则为空", { speculation: "observe" }],
      ["模式拼错", { speculation: "Auto", speculationRules: RULES }],
    ])("%s：等同 off", async (_name, options) => {
      const host = await boot({ options })
      const key = await event(host)
      expect(await host.call("delegate", ROUTER, { trigger_id: key, speculative: true, reason: REASON })).toContain(
        "投机执行没有开",
      )
      expect(routerSystem(host)).not.toContain("投机执行")
      expect(JSON.parse(await host.call("health", ROUTER)).speculation.effective).toBe("off")
    })

    it("auto：Router 提示词后面追加投机一节，规则原文逐条列出", async () => {
      const host = await boot({ options: { speculation: "auto", speculationRules: [...RULES, "  CI 挂了时看看是不是不稳定的测试  "] } })
      const system = routerSystem(host)
      expect(system.startsWith("你是 Router")).toBe(true)
      expect(system).toContain("投机执行（提前做）")
      expect(system).toContain(`1. ${RULES[0]}`)
      expect(system).toContain("2. CI 挂了时看看是不是不稳定的测试")
      expect(system).toContain("拿不准算不算命中，就不做")
      expect(system).toContain("提前做好了（没人要求）")
    })

    it("开着时，投给 Router 的事件正文结尾多一句怎么投机派单", async () => {
      const host = await boot({ options: AUTO })
      await intake(host.ctx, BUG, ROUTER, {}, { speculation: true })
      await drained(host)
      expect(host.sentTo(ROUTER)[0]!.text).toContain("speculative: true")
    })
  })

  describe("观察模式", () => {
    it("不建会话、不建工作树、不建工单；回执上记一笔「本会提前做」；回复说明没有执行", async () => {
      const host = await boot({ options: { speculation: "observe", speculationRules: RULES } })
      const key = await event(host)
      const sessionsBefore = host.created.length

      const reply = await host.call("delegate", ROUTER, { trigger_id: key, speculative: true, reason: REASON })

      expect(reply).toContain("观察模式：已记录，没有执行")
      expect(host.tickets()).toEqual([])
      expect(host.created).toHaveLength(sessionsBefore)
      expect(host.worktrees.created).toEqual([])
      const receipt = host.kv[`receipt/${key}`] as { accepted: boolean; wouldSpeculate?: { reason: string; at: number } }
      expect(receipt.accepted).toBe(true)
      expect(receipt.wouldSpeculate).toEqual({ reason: REASON, at: expect.any(Number) })
      // 提示词照样有投机一节：Router 要按规则做判断，观察的就是它的判断。
      expect(routerSystem(host)).toContain("投机执行（提前做）")
    })

    it("普通派单不受观察模式影响", async () => {
      const host = await boot({ options: { speculation: "observe", speculationRules: RULES } })
      const key = await event(host)
      expect(await host.call("delegate", ROUTER, { trigger_id: key })).toContain("已派单")
      expect(host.tickets()[0]!.speculative).toBeUndefined()
    })
  })

  describe("auto 派单", () => {
    it("不管 isolation 怎么配都建独立工作树；会话带 push / gh 的 deny；派单说明有投机那一节", async () => {
      const host = await boot({ options: { ...AUTO, isolation: "shared" } })
      const ticket = await speculate(host)

      expect(ticket.speculative).toBe(true)
      expect(ticket.speculationReason).toBe(REASON)
      expect(ticket.directory).toBe(`/tmp/worktrees/superagent-${ticket.id}`)
      expect(host.worktrees.created).toHaveLength(1)
      const session = host.created.find((entry) => entry.id === ticket.workerSessionID)!
      expect(session.location).toEqual({ directory: ticket.directory })

      const rules = host.permissionsOf.get(ticket.workerSessionID)!
      expect(effectOf(rules, "shell", "git push")).toBe("deny")
      expect(effectOf(rules, "shell", "git push origin fix-login")).toBe("deny")
      expect(effectOf(rules, "shell", "gh pr create --fill")).toBe("deny")
      // 没人在等着回答：向用户提问的工具也禁掉，免得它问完就停在那里。
      expect(effectOf(rules, "question", "*")).toBe("deny")
      expect(effectOf(rules, "shell", "git status")).toBe("allow")
      expect(effectOf(rules, "shell", "pnpm test")).toBe("allow")
      expect(effectOf(rules, "edit", "src/login.ts")).toBe("allow")
      // 无人值守：叠在 build 的「全部放行」上，常用动作没有一个会弹框问人。
      const effective = [...BUILD_BASE, ...rules]
      for (const [action, resource] of [
        ["read", "src/login.ts"],
        ["glob", "src/**/*.ts"],
        ["grep", "login"],
        ["edit", "src/login.ts"],
        ["shell", "pnpm test"],
        ["execute", "*"],
        ["external_directory", "/tmp/worktrees/x"],
      ] as const) {
        expect(effectOf(effective, action, resource)).toBe("allow")
      }
      expect(host.agentOf(ticket.workerSessionID)).toBe("build")

      const assignment = host.sentTo(ticket.workerSessionID)[0]!.text
      expect(assignment).toContain("这是一个投机任务：没有人要求你做这件事")
      expect(assignment).toContain(REASON)
      expect(assignment).toContain("不 git push，不开 PR")
      expect(assignment).toContain("报 dropped")
      expect(assignment).toContain(BUG.body)
    })

    it("普通派单的说明里没有投机那一节，权限也没有多出 deny", async () => {
      const host = await boot({ options: AUTO })
      const ticket = await delegate(host)
      expect(host.sentTo(ticket.workerSessionID)[0]!.text).not.toContain("投机任务")
      expect(effectOf(host.permissionsOf.get(ticket.workerSessionID)!, "shell", "git push")).toBe("allow")
      expect(ticket.directory).toBeUndefined()
    })

    it("不带 trigger_id 被拒：当面说的请求永远不是投机；不写 reason 也被拒", async () => {
      const host = await boot({ options: AUTO })
      expect(await host.call("delegate", ROUTER, { request: "修一下登录页", speculative: true, reason: REASON })).toContain(
        "必须带 trigger_id",
      )
      const key = await event(host)
      expect(await host.call("delegate", ROUTER, { trigger_id: key, speculative: true })).toContain("要写 reason")
      expect(await host.call("delegate", ROUTER, { trigger_id: key, speculative: true, reason: "因".repeat(201) })).toContain(
        "上限 200",
      )
      expect(host.tickets()).toEqual([])
      expect(host.worktrees.created).toEqual([])
    })

    it("工作树建不出来：拒绝，不退回共用目录", async () => {
      const host = await boot({ options: AUTO, worktreeError: "not a git repository" })
      const key = await event(host)
      const reply = await host.call("delegate", ROUTER, { trigger_id: key, speculative: true, reason: REASON })
      expect(reply).toContain("not a git repository")
      expect(reply).toContain("必须在独立工作树里做")
      expect(host.tickets()).toEqual([])
      expect(host.created.filter((entry) => entry.id !== ROUTER)).toEqual([])
    })

    it("同一条事件派过单就不再派，投机的也算", async () => {
      const host = await boot({ options: AUTO })
      const ticket = await speculate(host)
      const key = ticket.origin!.triggerKey
      expect(await host.call("delegate", ROUTER, { trigger_id: key })).toContain("已经派过单了")
      expect(await host.call("delegate", ROUTER, { trigger_id: key, speculative: true, reason: REASON })).toContain(
        "已经派过单了",
      )
    })
  })

  describe("名额", () => {
    it("投机满了再派投机被拒，普通派单不受影响", async () => {
      const host = await boot({ options: { ...AUTO, maxSpeculative: 1, maxWorkers: 1 } })
      const first = await speculate(host)
      const key = await event(host, "im-msg-2")

      const reply = await host.call("delegate", ROUTER, { trigger_id: key, speculative: true, reason: REASON })
      expect(reply).toContain("投机名额已满")
      expect(reply).toContain(first.id)
      expect(await host.call("delegate", ROUTER, { request: "用户明确要的事" })).toContain("已派单")
    })

    it("普通名额满了，投机仍可派；health 分开算", async () => {
      const host = await boot({ options: { ...AUTO, maxWorkers: 1 } })
      await delegate(host)
      expect(await host.call("delegate", ROUTER, { request: "另一件事" })).toContain("已达并发上限")
      const ticket = await speculate(host)

      const health = JSON.parse(await host.call("health", ROUTER))
      expect(health.running).toBe(1)
      expect(health.speculation).toMatchObject({
        mode: "auto",
        effective: "auto",
        rules: 1,
        running: 1,
        max: 1,
        budget_minutes: 30,
      })
      expect(health.speculation.tickets.join("")).toContain(ticket.id)
    })
  })

  describe("汇报", () => {
    it("progress：只记录，不到 Router", async () => {
      const host = await boot({ options: AUTO })
      const ticket = await speculate(host)
      const reply = await host.call("report", ticket.workerSessionID, { status: "progress", message: "复现了" })
      await quiet()
      await drained(host)

      expect(reply).toContain("进展不转给 Router")
      expect(host.ticket(ticket.id).report).toMatchObject({ status: "progress", message: "复现了" })
      expect(host.ticket(ticket.id).state).toBe("open")
      expect(aboutTicket(host, ticket)).toEqual([])
    })

    it("question：被拒，告诉它报 dropped；工单不动", async () => {
      const host = await boot({ options: AUTO })
      const ticket = await speculate(host)
      const reply = await host.call("report", ticket.workerSessionID, { status: "question", message: "要不要改接口？" })

      expect(reply).toContain("投机任务")
      expect(reply).toContain("dropped")
      expect(host.ticket(ticket.id)).toEqual(ticket)
      expect(host.effectKeys()).toEqual([])
    })

    it.each(["failed", "dropped"] as const)("%s：无声丢弃，工作树被删，Router 什么都没收到", async (status) => {
      const host = await boot({ options: AUTO })
      const ticket = await speculate(host)
      const reply = await host.call("report", ticket.workerSessionID, { status, message: "复现不了，可能是用户环境问题" })
      await quiet()

      expect(reply).toContain("工单已丢弃")
      const after = host.ticket(ticket.id)
      expect(after.state).toBe("dropped")
      expect(after.report).toMatchObject({ status, message: "复现不了，可能是用户环境问题" })
      expect(host.worktrees.removed).toEqual([ticket.directory])
      expect(host.effectKeys()).toEqual([])
      expect(aboutTicket(host, ticket)).toEqual([])
      // 终态：之后的汇报一律不收。
      expect(await host.call("report", ticket.workerSessionID, { status: "done", message: "其实修好了" })).toContain("已经结束")
      expect(host.ticket(ticket.id).state).toBe("dropped")
    })

    it("done：叫醒 Router，标着「提前做好了（没人要求）」，工作树保留", async () => {
      const host = await boot({ options: AUTO })
      const ticket = await speculate(host)
      await host.call("report", ticket.workerSessionID, { status: "done", message: "空指针，补了判空和测试，分支 fix-login" })
      await drained(host)

      expect(host.ticket(ticket.id).state).toBe("done")
      const told = aboutTicket(host, ticket)
      expect(told).toHaveLength(1)
      expect(told[0]!.via).toBe("prompt")
      expect(told[0]!.text).toContain("提前做好了（没人要求）")
      expect(told[0]!.text).toContain(REASON)
      expect(told[0]!.text).toContain(ticket.directory!)
      expect(told[0]!.text).toContain("空指针，补了判空和测试")
      expect(host.worktrees.removed).toEqual([])
    })

    it("done 的正文照常截断", async () => {
      const host = await boot({ options: { ...AUTO, reportLimit: 50 } })
      const ticket = await speculate(host)
      await host.call("report", ticket.workerSessionID, { status: "done", message: "长".repeat(300) })
      await drained(host)
      const text = aboutTicket(host, ticket)[0]!.text
      expect(text).toContain("superagent_ticket_detail")
      expect(text).not.toContain("长".repeat(100))
    })

    it("Router 换过之后：done 投给现在的 Router", async () => {
      const host = await boot({ options: AUTO })
      const ticket = await speculate(host)
      await host.call("router", ROUTER, { action: "new" })
      const next = host.router()!.current
      await host.call("report", ticket.workerSessionID, { status: "done", message: "修好了" })
      await drained(host)
      expect(aboutTicket(host, ticket, next).some((entry) => entry.text.includes("提前做好了"))).toBe(true)
    })

    it("普通工单报 dropped：被拒，让它用 done 或 failed", async () => {
      const host = await boot({ options: AUTO })
      const ticket = await delegate(host)
      const reply = await host.call("report", ticket.workerSessionID, { status: "dropped", message: "不想做了" })
      expect(reply).toContain("不能报 dropped")
      expect(reply).toContain("done")
      expect(reply).toContain("failed")
      expect(host.ticket(ticket.id).state).toBe("open")
      expect(host.effectKeys()).toEqual([])
    })
  })

  describe("没汇报就停 / 停住", () => {
    const speculativeNudges = (host: Host, sessionID: string) =>
      host.sentTo(sessionID).filter((entry) => entry.text.includes("这个投机任务还没有汇报"))

    it("第一次照常催；再犯直接丢弃：Router 没被叫醒，工作树被删", async () => {
      const host = await boot({ options: AUTO })
      const ticket = await speculate(host)

      await host.idle(ticket.workerSessionID)
      await drained(host)
      expect(speculativeNudges(host, ticket.workerSessionID)).toHaveLength(1)
      expect(speculativeNudges(host, ticket.workerSessionID)[0]!.text).toContain("dropped")
      expect(host.ticket(ticket.id).state).toBe("open")

      await host.idle(ticket.workerSessionID)
      await quiet()

      const after = host.ticket(ticket.id)
      expect(after.state).toBe("dropped")
      expect(after.dropReason).toBe("没汇报就停了")
      expect(host.worktrees.removed).toEqual([ticket.directory])
      expect(aboutTicket(host, ticket)).toEqual([])
      expect(host.effectKeys()).toEqual([])
    })

    it("删工作树失败只记日志，工单照样是 dropped", async () => {
      const host = await boot({ options: AUTO })
      const ticket = await speculate(host)
      ;(host.ctx as unknown as { worktree: { remove: () => Promise<void> } }).worktree.remove = async () => {
        throw new Error("directory busy")
      }
      const errors = vi.spyOn(console, "error").mockImplementation(() => {})
      try {
        await host.call("report", ticket.workerSessionID, { status: "dropped", message: "不值得" })
        expect(host.ticket(ticket.id).state).toBe("dropped")
        expect(errors.mock.calls.map((call) => call.join(" ")).join("\n")).toContain("directory busy")
      } finally {
        errors.mockRestore()
      }
    })

    it("异常停住（空闲钩子没来）：同样直接丢弃，不上报", () =>
      withFakeTimers(async () => {
        const host = await boot({ options: AUTO })
        const ticket = await speculate(host)
        await host.status(ticket.workerSessionID, "busy")
        await host.status(ticket.workerSessionID, "idle")
        await vi.advanceTimersByTimeAsync(HALT_WAIT_MS)

        const after = host.ticket(ticket.id)
        expect(after.state).toBe("dropped")
        expect(after.dropReason).toBe("停住了，没有汇报")
        expect(host.worktrees.removed).toEqual([ticket.directory])
        expect(haltedTo(host, ROUTER)).toEqual([])
        expect(aboutTicket(host, ticket)).toEqual([])
      }))
  })

  describe("时间预算", () => {
    const MIN = 60_000

    it.each([
      ["Watchdog 开着（默认 5 分钟一轮）", {}],
      ["watchdogIntervalMinutes: 0", { watchdogIntervalMinutes: 0 }],
    ])("%s：超过预算 → 会话被中断、dropped、工作树被删", (_name, extra) =>
      withFakeTimers(async () => {
        const host = await boot({ options: { ...AUTO, speculativeMinutes: 10, ...extra } })
        const ticket = await speculate(host)
        const normal = await delegate(host)

        await vi.advanceTimersByTimeAsync(9 * MIN)
        expect(host.ticket(ticket.id).state).toBe("open")

        await vi.advanceTimersByTimeAsync(7 * MIN)
        const after = host.ticket(ticket.id)
        expect(after.state).toBe("dropped")
        expect(after.dropReason).toContain("超过时间预算")
        expect(host.interrupts).toContain(ticket.workerSessionID)
        expect(host.worktrees.removed).toEqual([ticket.directory])
        expect(aboutTicket(host, ticket)).toEqual([])
        // 普通工单不受预算影响。
        expect(host.ticket(normal.id).state).toBe("open")
        expect(host.interrupts).not.toContain(normal.workerSessionID)
      }))

    it("observe / off 时不起预算检查", () =>
      withFakeTimers(async () => {
        const host = await boot({ options: { speculation: "observe", speculationRules: RULES, watchdogIntervalMinutes: 0 } })
        const ticket = await delegate(host)
        await vi.advanceTimersByTimeAsync(60 * MIN)
        expect(host.ticket(ticket.id).state).toBe("open")
        expect(host.interrupts).toEqual([])
      }))
  })

  describe("Watchdog", () => {
    const MIN = 60_000

    it("投机工单卡住不产生信号，不叫醒 Watchdog", async () => {
      const host = await boot({ options: AUTO })
      const ticket = await speculate(host)
      const since = Date.now() - 40 * MIN
      host.kv[`ticket/${ticket.id}`] = { ...host.ticket(ticket.id), updatedAt: since }
      const activity = new Map([[ticket.workerSessionID, { status: "busy" as const, since }]])

      const outcome = await watchdogTick(host.ctx, {
        activity: { get: (id) => activity.get(id), snapshot: () => activity },
        thresholds: DEFAULT_THRESHOLDS,
      })

      expect(outcome).toEqual({ kind: "quiet", signals: 0 })
      expect(host.kv["state/watchdog"]).toBeUndefined()
      expect(JSON.parse(await host.call("health", ROUTER)).watchdog.signals).toEqual([])
    })

    it("Watchdog 不能 escalate 投机工单；它的 tell 不算接手", async () => {
      const host = await boot({ options: AUTO })
      const ticket = await speculate(host)
      const watchdog = installWatchdog(host)

      const refused = await host.call("escalate", watchdog, { ticket_id: ticket.id, reason: "跑了很久" })
      expect(refused).toContain("是投机工单")
      expect(host.ticket(ticket.id).state).toBe("open")

      expect(await host.call("tell", watchdog, { ticket_id: ticket.id, message: "你在重复同一条命令" })).toContain("已投递")
      expect(host.ticket(ticket.id).speculative).toBe(true)
      expect(host.updates.filter((entry) => entry.sessionID === ticket.workerSessionID)).toEqual([])
      await drained(host)
      expect(aboutTicket(host, ticket)).toEqual([])
    })
  })

  describe("被接手之后", () => {
    it("Router tell：标记去掉、权限恢复成普通 worker 的；之后的 question 正常转给 Router", async () => {
      const host = await boot({ options: AUTO })
      const ticket = await speculate(host)

      const reply = await host.call("tell", ROUTER, { ticket_id: ticket.id, message: "用户说要这个修复，顺便补个回归测试" })
      expect(reply).toContain("由你接手")
      expect(reply).toContain("限制已解除")

      const after = host.ticket(ticket.id)
      expect(after.speculative).toBeUndefined()
      expect(after.speculationReason).toBe(REASON)
      const update = host.updates.find((entry) => entry.sessionID === ticket.workerSessionID)
      expect(update).toBeDefined()
      const rules = host.permissionsOf.get(ticket.workerSessionID)!
      expect(effectOf(rules, "shell", "git push origin fix-login")).toBe("allow")
      expect(effectOf(rules, "shell", "gh pr create")).toBe("allow")
      // 有人接手了，可以问人了。
      expect(effectOf(rules, "question", "*")).toBe("allow")

      await drained(host)
      expect(host.sentTo(ticket.workerSessionID).at(-1)!.text).toContain("现在有人接手了")

      await host.call("report", ticket.workerSessionID, { status: "question", message: "回归测试放哪个目录？" })
      await drained(host)
      expect(host.ticket(ticket.id).state).toBe("attention")
      expect(aboutTicket(host, ticket).at(-1)!.text).toContain("需要你决定")
      // 之后它的工作树按普通工单处理：停掉不删。
      await host.call("stop_ticket", ROUTER, { ticket_id: ticket.id })
      expect(host.worktrees.removed).toEqual([])
    })

    it("对 done 的投机工单 tell：重新打开并接手", async () => {
      const host = await boot({ options: AUTO })
      const ticket = await speculate(host)
      await host.call("report", ticket.workerSessionID, { status: "done", message: "修好了" })
      await drained(host)

      expect(await host.call("tell", ROUTER, { ticket_id: ticket.id, message: "再加一个测试" })).toContain("重新打开")
      expect(host.ticket(ticket.id)).toMatchObject({ state: "open" })
      expect(host.ticket(ticket.id).speculative).toBeUndefined()
    })

    it("恢复权限失败：只记日志，回复里说明权限可能没恢复，接手照样生效", async () => {
      const host = await boot({ options: AUTO })
      const ticket = await speculate(host)
      host.failingUpdates.add(ticket.workerSessionID)
      const errors = vi.spyOn(console, "error").mockImplementation(() => {})
      try {
        const reply = await host.call("tell", ROUTER, { ticket_id: ticket.id, message: "接着做" })
        expect(reply).toContain("没能把 worker 的权限恢复")
        expect(host.ticket(ticket.id).speculative).toBeUndefined()
        expect(errors).toHaveBeenCalled()
      } finally {
        errors.mockRestore()
      }
    })

    it("对 dropped 的工单 tell 被拒；同一条事件可以不标投机重新派", async () => {
      const host = await boot({ options: AUTO })
      const ticket = await speculate(host)
      await host.call("report", ticket.workerSessionID, { status: "dropped", message: "不值得" })

      const reply = await host.call("tell", ROUTER, { ticket_id: ticket.id, message: "用户其实想要" })
      expect(reply).toContain("已经丢弃")
      expect(reply).toContain("重新派单")
      expect(host.ticket(ticket.id).state).toBe("dropped")
      expect(host.effectKeys()).toEqual([])

      const key = ticket.origin!.triggerKey
      expect(await host.call("delegate", ROUTER, { trigger_id: key, speculative: true, reason: REASON })).toContain(
        "已经派过单了",
      )
      expect(await host.call("delegate", ROUTER, { trigger_id: key })).toContain("已派单")
    })

    it("stop_ticket：照常停，并删工作树", async () => {
      const host = await boot({ options: AUTO })
      const ticket = await speculate(host)
      const reply = await host.call("stop_ticket", ROUTER, { ticket_id: ticket.id })
      expect(reply).toContain("工作树已一并删掉")
      expect(host.ticket(ticket.id).state).toBe("stopped")
      expect(host.worktrees.removed).toEqual([ticket.directory])
    })
  })

  describe("重启", () => {
    it("open 的投机工单直接 dropped，不续跑；普通工单照常续跑", async () => {
      const first = await boot({ options: AUTO })
      const ticket = await speculate(first)
      const normal = await delegate(first)
      const sentBefore = first.sentTo(ticket.workerSessionID).length

      const second = await boot({ restartOf: first, options: AUTO })
      await drained(second)

      const after = second.ticket(ticket.id)
      expect(after.state).toBe("dropped")
      expect(after.dropReason).toContain("重启")
      expect(second.worktrees.removed).toEqual([ticket.directory])
      expect(second.sentTo(ticket.workerSessionID)).toHaveLength(0)
      expect(first.sentTo(ticket.workerSessionID)).toHaveLength(sentBefore)
      expect(second.sentTo(normal.workerSessionID).some((entry) => entry.text.includes("进程重启过"))).toBe(true)
    })
  })

  describe("可见性", () => {
    it("tickets、ticket_detail 看得出投机；新 Router 的交接说明里也标出来", async () => {
      const host = await boot({ options: AUTO })
      const ticket = await speculate(host)

      const list = await host.call("tickets", ROUTER)
      expect(list).toContain("[投机：没人要求]")
      expect(list).toContain(`投机理由: ${REASON}`)
      expect(JSON.parse(await host.call("ticket_detail", ROUTER, { ticket_id: ticket.id })).speculative).toBe(true)

      await host.call("router", ROUTER, { action: "new" })
      const next = host.router()!.current
      await drained(host)
      const handoff = host.sentTo(next).find((entry) => entry.text.startsWith("[交接]"))!
      expect(handoff.text).toContain(`${ticket.id}「`)
      expect(handoff.text).toContain("投机：没人要求")
    })

    it("丢弃之后 tickets 里写着原因", async () => {
      const host = await boot({ options: AUTO })
      const ticket = await speculate(host)
      await host.idle(ticket.workerSessionID)
      await drained(host)
      await host.idle(ticket.workerSessionID)
      expect(await host.call("tickets", ROUTER)).toContain("丢弃原因: 没汇报就停了")
    })
  })
})
