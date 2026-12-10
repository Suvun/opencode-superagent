/**
 * opencode-superagent — a Router/Worker skeleton.
 *
 * Shape: the user talks to the Router session; every unit of work becomes a
 * ticket running in its own top-level worker session; workers report back and
 * the Router decides what to do next. External events come in through a local
 * HTTP endpoint and reach the Router the same way a report does.
 *
 * A model-free status listener catches workers that halt without the idle
 * hook firing; a signal-driven Watchdog session looks at stuck ones.
 *
 * Deliberately not here yet: IM/GitHub adapters, replying on the source
 * channel, subscription pass-through. See BACKLOG.md.
 */
import { basename } from "node:path"

import { Plugin } from "@opencode/plugin"

import { effectID, isDead, newEffect, revive, stats, type Effect } from "./core/effects.js"
import { isRetiredRouter, reportTarget } from "./core/routing.js"
import { DEFAULT_PORT } from "./core/port.js"
import { parseTrigger } from "./core/source.js"
import { spill } from "./core/spill.js"
import {
  acceptsInput,
  applyReport,
  escalateByWatchdog,
  formatReport,
  isDuplicateDelivery,
  isUrgent,
  newTicketID,
  openTicket,
  reopenForInput,
  reportKey,
  routeReport,
  stopTicket,
  withDelivery,
  withInput,
} from "./core/tickets.js"
import { isTerminal, needsAttention, type ReportStatus, type Ticket, type TicketOrigin } from "./core/types.js"
import { DEFAULT_THRESHOLDS, formatDuration, type Thresholds } from "./core/watchdog.js"
import { startActivity, summarizeMessage, type ActivityMonitor } from "./host/activity.js"
import { cloneRules, DISPATCHER_PERMISSIONS } from "./host/permissions.js"
import { globalContext } from "./host/scope.js"
import { joinGlobal, leaderDirectory } from "./host/global.js"
import { chooseProject, isProjectDirectory, listProjects, rememberProject, type KnownProject } from "./host/projects.js"
import { commonDirectory, mergeReferences, pageText, peekText } from "./core/references.js"
import { countMessages, readSessionPage, resolveSessionRef, resolveSessionRefs } from "./host/references.js"
import type { ModelRef } from "./host/models.js"
import {
  DEFAULT_FAILOVER_ATTEMPTS,
  DEFAULT_FAILOVER_COOLDOWN_MINUTES,
  formatModel,
  parseModelList,
  type ModelChoice,
} from "./core/failover.js"
import { startFailover, type FailoverHandle, type FailoverRole } from "./host/failover.js"
import { installDispatcherGuard, type GuardHandle } from "./host/guard.js"
import { isWorkerSession, workerMetadata } from "./core/viewed.js"
import { enqueue, startQueue } from "./host/queue.js"
import { recoverTickets } from "./host/recover.js"
import {
  adoptRouter,
  createRouter,
  defaultHome,
  ensureRouter,
  replaceRouter,
  retireProjectRouter,
  ROUTER_PERMISSIONS_KEY,
  ROUTER_TITLE,
} from "./host/router.js"
import { startServer, type EffectView, type StartedServer } from "./host/server.js"
import { intake } from "./host/trigger.js"
import { watchWorkers } from "./host/watch.js"
import { currentSignals, startWatchdog, WATCHDOG_PERMISSIONS, type WatchdogHandle } from "./host/watchdog.js"
import { notifyQuietly, spawnWorker, wake, type Ctx } from "./host/sessions.js"
import {
  findByWorkerSession,
  getRouterRecord,
  getTicket,
  getTrigger,
  getWatchdogRecord,
  isPaused,
  isWatchdogSession,
  listEffects,
  listTickets,
  listReceipts,
  openTickets,
  removeEffect,
  saveTicket,
  setPaused,
  type KV,
} from "./host/store.js"
import { ROUTER_AGENT_ID, ROUTER_SYSTEM, WATCHDOG_AGENT_ID, WATCHDOG_SYSTEM, workerAssignment } from "./prompts.js"

const DEFAULT_WORKER_AGENT = "build"

/**
 * 正在派单但还没落盘的数量，参与并发上限判断，堵住「检查完到建好之间」的窗口。
 *
 * 用存储对象当键：所有项目共用同一个全局存储对象，所以全局只有一份计数（并发上限是全局的）。
 */
const pendingCounts = new WeakMap<object, { dispatch: number }>()
function pendingOf(ctx: Ctx): { dispatch: number } {
  let counts = pendingCounts.get(ctx.storage)
  if (!counts) {
    counts = { dispatch: 0 }
    pendingCounts.set(ctx.storage, counts)
  }
  return counts
}
const DEFAULT_MAX_WORKERS = 4
const DEFAULT_REPORT_LIMIT = 1_200


/** Router 附注的上限。附注只放路由背景，长了就是在替 worker 写方案。 */
const MAX_NOTE_CHARS = 200

const DEFAULT_WATCHDOG_INTERVAL_MINUTES = 5
/** worker_trace 默认看几条、最多看几条。多了 Watchdog 的上下文就被别人的输出占满了。 */
const DEFAULT_TRACE_LIMIT = 8
const MAX_TRACE_LIMIT = 20

/**
 * 已经移除的配置项（项目收窄时去掉的投机执行和按工单隔离工作树）。
 * 旧配置里还写着也不报错，启动时提醒一句就忽略。
 */
const REMOVED_OPTIONS = [
  "isolation",
  "speculation",
  "speculationRules",
  "maxSpeculative",
  "speculativeMinutes",
] as const

interface Config {
  /**
   * Router 用的模型，按顺序：第一个是平时用的，后面的是它失败时换的。省略则用宿主默认。
   * 配置里写一个字符串或字符串数组都行。
   */
  readonly routerModels: readonly ModelChoice[]
  /** 干活用的模型列表，同上 */
  readonly workerModels: readonly ModelChoice[]
  /** 同时能跑的 worker 上限 */
  readonly maxWorkers: number
  /** 汇报投递给 Router 时的正文上限，超出部分截断 */
  readonly reportLimit: number
  /** 本地 HTTP 服务的端口；0 表示不起服务 */
  readonly port: number
  /** Router 和 Watchdog 住的家目录，不属于任何项目 */
  readonly home: string
  readonly host: string
  /** 允许通过事件入口发起工作的发件人（`来源:发件人` 或 `来源:*`）；不配则不限制 */
  readonly allowedSenders?: readonly string[]
  /** Watchdog 用的模型列表，同上 */
  readonly watchdogModels: readonly ModelChoice[]
  /**
   * 三种角色共用的备用模型，接在各自列表后面。只配它、不配上面三个也行：
   * 平时用宿主默认模型，默认模型连不上时才换到这里的。
   */
  readonly fallbackModels: readonly ModelChoice[]
  /** 同一模型连续失败几次后换下一个（限流第一次就换） */
  readonly failoverAttempts: number
  /** 失败的提供商冷却几分钟，期间新会话和切换都跳过它 */
  readonly failoverCooldownMinutes: number
  /** 每隔几分钟收集一次信号；0 表示不起 Watchdog（状态监听照常工作） */
  readonly watchdogIntervalMinutes: number
  /** worker 一直在跑却这么久没汇报、没新输入，算卡住 */
  readonly stalledMinutes: number
}

/** 配置里还留着已移除的选项：列出来提醒一句。没有就返回 undefined。 */
function removedOptionsWarning(options: Readonly<Record<string, unknown>>): string | undefined {
  const present = REMOVED_OPTIONS.filter((name) => options[name] !== undefined)
  if (present.length === 0) return undefined
  return `[superagent] 这些配置项已经移除，会被忽略：${present.join("、")}（投机执行和按工单隔离工作树不再提供）`
}

/** 只认字符串数组；配错了类型按「没配」处理会悄悄放开限制，所以配错时收紧成空名单。 */
function readAllowedSenders(value: unknown): readonly string[] | undefined {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "").map((entry) => entry.trim())
}

function positiveInt(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  // 先取整再判正：0.5 这种值取整后是 0，原先会漏过去——maxWorkers 变成 0，一单都派不出去。
  const whole = Math.floor(value)
  return whole > 0 ? whole : fallback
}

/** 某个角色的候选：自己的列表接上共用备用，去重。 */
function candidatesOf(config: Config, role: FailoverRole): ModelChoice[] {
  const own = role === "worker" ? config.workerModels : role === "router" ? config.routerModels : config.watchdogModels
  const out: ModelChoice[] = []
  for (const model of [...own, ...config.fallbackModels]) {
    if (!out.some((have) => have.providerID === model.providerID && have.id === model.id)) out.push(model)
  }
  return out
}

/**
 * 新会话用哪个模型。只有这个角色自己配了模型才指定；只配了共用备用的话，平时就该用宿主默认，
 * 备用只在默认失败时才换上去。指定时挑列表里第一个不在冷却的。
 */
function modelFor(config: Config, runtime: { readonly failover?: FailoverHandle }, role: FailoverRole): ModelRef | undefined {
  const own = role === "worker" ? config.workerModels : role === "router" ? config.routerModels : config.watchdogModels
  if (own.length === 0) return undefined
  return runtime.failover?.preferred(role) ?? own[0]
}

function readConfig(ctx: Ctx): Config {
  return {
    routerModels: parseModelList(ctx.options.routerModel),
    workerModels: parseModelList(ctx.options.workerModel),
    maxWorkers: positiveInt(ctx.options.maxWorkers, DEFAULT_MAX_WORKERS),
    reportLimit: positiveInt(ctx.options.reportLimit, DEFAULT_REPORT_LIMIT),
    // 全局只有一个调度者、一个服务（见 host/global.ts），端口固定。
    port: typeof ctx.options.port === "number" && ctx.options.port >= 0 ? Math.floor(ctx.options.port) : DEFAULT_PORT,
    home: typeof ctx.options.home === "string" && ctx.options.home.trim() ? ctx.options.home.trim() : defaultHome(),
    host: typeof ctx.options.host === "string" && ctx.options.host ? ctx.options.host : "127.0.0.1",
    ...(ctx.options.allowedSenders === undefined || ctx.options.allowedSenders === null
      ? {}
      : { allowedSenders: readAllowedSenders(ctx.options.allowedSenders) ?? [] }),
    watchdogModels: parseModelList(ctx.options.watchdogModel),
    fallbackModels: parseModelList(ctx.options.fallbackModels),
    failoverAttempts: positiveInt(ctx.options.failoverAttempts, DEFAULT_FAILOVER_ATTEMPTS),
    failoverCooldownMinutes: positiveInt(ctx.options.failoverCooldownMinutes, DEFAULT_FAILOVER_COOLDOWN_MINUTES),
    // 0 是明确的「关掉」，不能被 positiveInt 当成没配退回默认。
    watchdogIntervalMinutes:
      ctx.options.watchdogIntervalMinutes === 0
        ? 0
        : positiveInt(ctx.options.watchdogIntervalMinutes, DEFAULT_WATCHDOG_INTERVAL_MINUTES) ||
          DEFAULT_WATCHDOG_INTERVAL_MINUTES,
    stalledMinutes: positiveInt(ctx.options.stalledMinutes, DEFAULT_THRESHOLDS.stalledMinutes) || DEFAULT_THRESHOLDS.stalledMinutes,
  }
}

const thresholdsOf = (config: Config): Thresholds => ({ ...DEFAULT_THRESHOLDS, stalledMinutes: config.stalledMinutes })

/** setup 里起起来、工具要读的东西。 */
interface Runtime {
  /** 状态监听只由当家的实例跑一份（事件订阅是全局的），别的实例读同一份。 */
  readonly activity: ActivityMonitor
  /** 模型失败自动切换。没配任何模型列表时不起，是 undefined。 */
  readonly failover?: FailoverHandle
  /** 调度会话的工具闸。 */
  readonly guard?: GuardHandle
}

/**
 * Watchdog 不能调的工具，以及为什么。它只看和催：派单是 Router 的事，暂停是人的决定。
 * 没列在这里的调度工具（tell / stop_ticket / retry_dead）它可以用。
 */
const WATCHDOG_REFUSED: Readonly<Record<string, string>> = {
  delegate: "派单是 Router 的事。看到需要新开一单的情况，用 superagent_escalate 交给 Router。",
  pause: "暂停调度是人的决定。觉得该停，用 superagent_escalate 交给 Router 并写清原因。",
}

const json = (value: unknown): { content: string } => ({
  content: typeof value === "string" ? value : JSON.stringify(value, null, 2),
})

function renderTicket(ticket: Ticket): string {
  const lines = [
    `${ticket.id}  ${ticket.title}  [${ticket.state}]`,
    `  worker: ${ticket.workerSessionID}`,
    ...(ticket.project ? [`  项目: ${ticket.project}`] : []),
    `  请求: ${ticket.request.split("\n")[0]?.slice(0, 120) ?? ""}`,
  ]
  if (ticket.report) {
    lines.push(`  最近汇报(${ticket.report.status}): ${ticket.report.message.split("\n")[0]?.slice(0, 200) ?? ""}`)
  }
  if (ticket.origin) lines.push(`  来源: ${ticket.origin.source}｜${ticket.origin.threadKey}`)
  if (ticket.inputs?.length) lines.push(`  已投递输入: ${ticket.inputs.length} 条`)
  if (ticket.silentStops) lines.push(`  没汇报就停住: ${ticket.silentStops} 次`)
  if (ticket.deliveryFailure) lines.push(`  有消息没送到: ${ticket.deliveryFailure.error}`)
  return lines.join("\n")
}

/**
 * 只该由调度方调用的工具，被不该调的会话调到时的拒绝语；可以调就返回 undefined。
 *
 * 工具是全局注册的，宿主不按角色分发，所以「谁能调」只能在这里判。两种会话要拦：
 * - worker：不拦的话它可以暂停整个调度、停掉别人的工单、往别的 worker 里塞话；
 * - 已经被换下来的 Router：它派的单，汇报会投给现在的 Router，两边都会糊涂。
 */
async function refuseCaller(ctx: Ctx, sessionID: string, tool: string): Promise<{ content: string } | undefined> {
  const own = await findByWorkerSession(ctx.storage, sessionID)
  if (own) {
    return json(`你是 worker（${own.id}），不能调用 superagent_${tool}。需要的话写进 superagent_report 交给 Router。`)
  }
  const watchdogReason = WATCHDOG_REFUSED[tool]
  if (watchdogReason && (await isWatchdogSession(ctx.storage, sessionID))) {
    return json(`你是 Watchdog，不能调用 superagent_${tool}。${watchdogReason}`)
  }
  const record = await getRouterRecord(ctx.storage)
  if (isRetiredRouter(record, sessionID)) {
    return json(
      `这个会话已经不是 Router 了，不能调用 superagent_${tool}。现在的 Router 是 ${record!.current}，` +
        `请到那个会话里操作；想把 Router 换回这里，用 superagent_router({ action: "adopt" })。`,
    )
  }
  return undefined
}

async function registerRouterAgent(ctx: Ctx): Promise<void> {
  await ctx.agent.transform((editor) => {
    editor.update(ROUTER_AGENT_ID, (agent) => {
      agent.description = "Super-agent 调度者：只派单、只汇报，不自己动手"
      agent.mode = "primary"
      agent.system = ROUTER_SYSTEM
      // 结构上禁止 Router 动手，而不是靠提示词劝它别动手。
      // 与 DSH 的工具白名单等效：opencode 的 agent 没有工具列表字段，权限是唯一手段。
      // 只读的动作要明确放行：这个 agent 是从零建的，没有内置 agent 那条「全部放行」打底，
      // 规则里没写的动作宿主会逐次弹框问人（见 host/permissions.ts）。
      agent.permissions = cloneRules(DISPATCHER_PERMISSIONS) as never
    })
  })
}

async function registerWatchdogAgent(ctx: Ctx): Promise<void> {
  await ctx.agent.transform((editor) => {
    editor.update(WATCHDOG_AGENT_ID, (agent) => {
      agent.description = "Super-agent 看门狗：看卡住的工单，催一句或交给 Router，不自己动手"
      agent.mode = "primary"
      agent.system = WATCHDOG_SYSTEM
      // 和 Router 同一份规则：只读放行，动手的四个动作 deny。
      agent.permissions = cloneRules(WATCHDOG_PERMISSIONS) as never
    })
  })
}

/** 怎么打开一个会话：界面里找不到它时的退路。 */
const openHint = (sessionID: string): string => `opencode run -s ${sessionID} --agent ${ROUTER_AGENT_ID}`

/**
 * 查看 / 新建 / 更换 Router。工具和斜杠命令共用这一份，返回给人看的一段话。
 *
 * `caller` 是发起操作的会话：adopt 不指定目标时接管的就是它。
 */
async function manageRouter(
  ctx: Ctx,
  config: Config,
  runtime: Runtime,
  request: { action: "status" | "new" | "adopt"; caller: string; target?: string },
): Promise<string> {
  const record = await getRouterRecord(ctx.storage)

  if (request.action === "status") {
    if (!record) return "还没有 Router 的记录（插件启动时没能建出来）。用 action: new 新建一个。"
    const open = (await openTickets(ctx.storage)).length
    return [
      `现在的 Router：${record.current}` + (record.current === request.caller ? "（就是当前这个会话）" : ""),
      `未结束的工单：${open} 张`,
      record.retired.length > 0 ? `换下来过的：${record.retired.join("、")}` : "没有换下来过的。",
      `界面里找不到它时：${openHint(record.current)}`,
    ].join("\n")
  }

  // 下面两种都会改变「谁是 Router」，worker 不能做。
  const own = await findByWorkerSession(ctx.storage, request.caller)
  if (own) return `你是 worker（${own.id}），不能更换 Router。`
  // Watchdog 换 Router 等于替人做了一个大决定，而且它是被信号叫醒的，没有人在跟它说话。
  if (await isWatchdogSession(ctx.storage, request.caller)) {
    return "你是 Watchdog，不能新建或更换 Router：那是用户的决定。需要的话用 superagent_escalate 说明情况。"
  }

  const routerModel = modelFor(config, runtime, "router")
  // 新建的 Router 也住在家目录。
  const options = { home: config.home, ...(routerModel ? { model: routerModel } : {}) }

  if (request.action === "new") {
    let next: string
    try {
      next = await createRouter(ctx, options)
    } catch (error) {
      return `新建 Router 失败：${error instanceof Error ? error.message : String(error)}`
    }
    const { previous } = await replaceRouter(ctx, next)
    return [
      `已新建 Router：${next}（标题「${ROUTER_TITLE}」），并切换过去。`,
      previous ? `原来的 ${previous} 已停用，会话和历史都还在，标题改成了「已停用」。` : "",
      "还在跑的工单之后会向新 Router 汇报，它已经收到一份交接说明。",
      `在会话列表里点开它；找不到时：${openHint(next)}`,
    ]
      .filter(Boolean)
      .join("\n")
  }

  const next = request.target ?? request.caller
  if (record?.current === next) return `${next} 已经是现在的 Router 了。`
  let adopted: Awaited<ReturnType<typeof adoptRouter>>
  try {
    adopted = await adoptRouter(ctx, next, options)
  } catch (error) {
    return `没能把 ${next} 设为 Router：${error instanceof Error ? error.message : String(error)}`
  }
  if (!adopted.ok) {
    if (adopted.reason === "missing") return `没有会话 ${next}。`
    if (adopted.reason === "watchdog") return `${next} 是 Watchdog 会话，不能设为 Router。`
    return `${next} 是一个 worker 会话，手上有工单，不能设为 Router。`
  }
  const { previous } = await replaceRouter(ctx, next)
  return [
    `已把 ${next} 设为 Router` + (next === request.caller ? "（就是当前这个会话）" : "") + "。",
    "它的 shell、文件编辑、子代理权限已经收掉：从现在起它只派单和转述，不自己动手。",
    previous ? `原来的 ${previous} 已停用，会话和历史都还在。` : "",
    "还在跑的工单之后会向它汇报，它已经收到一份交接说明。",
  ]
    .filter(Boolean)
    .join("\n")
}

/**
 * 斜杠命令 `/super-router`：不经过模型，直接换。
 *
 * 需要它是因为换 Router 最常见的理由就是原来的 Router 找不到了或者不好用了——
 * 这时候让用户「去 Router 里说一声」是说不通的。在任意会话里敲就行：
 *   /super-router          看现在是谁
 *   /super-router new      新建一个并切过去
 *   /super-router here     把当前会话设为 Router
 *   /super-router <会话id> 把指定会话设为 Router
 */
async function registerCommands(ctx: Ctx, config: Config, runtime: Runtime): Promise<void> {
  await ctx.command.transform((editor) => {
    editor.add({
      name: "super-router",
      description: "查看、新建或更换 Super Router：不带参数看现状，new 新建，here 把当前会话设为 Router",
      execute: async (invocation) => {
        const caller = invocation.sessionID as string
        const word = (typeof invocation.prompt?.text === "string" ? invocation.prompt.text : "").trim().split(/\s+/)[0] ?? ""
        let reply: string
        try {
          if (word === "" || word === "status") reply = await manageRouter(ctx, config, runtime, { action: "status", caller })
          else if (word === "new") reply = await manageRouter(ctx, config, runtime, { action: "new", caller })
          else if (word === "here") reply = await manageRouter(ctx, config, runtime, { action: "adopt", caller })
          else reply = await manageRouter(ctx, config, runtime, { action: "adopt", caller, target: word })
        } catch (error) {
          reply = `操作失败：${error instanceof Error ? error.message : String(error)}`
        }
        // 结果写回敲命令的那个会话，不起回合：这是给人看的回执，不是要模型接着干什么。
        await notifyQuietly(ctx, caller, `[super-router]\n${reply}`).catch((error) => {
          console.error("[superagent] 命令结果没能写回会话：", error instanceof Error ? error.message : String(error))
        })
      },
    })
  })
}

async function registerTools(ctx: Ctx, config: Config, runtime: Runtime): Promise<void> {
  await ctx.tool.transform((editor) => {
    editor.namespace({
      name: "superagent",
      description: "Router/Worker 调度：派单、查进度、插话、汇报",
    })

    editor.add({
      name: "delegate",
      description:
        "把一件新的事派给一个新的 worker 会话。立刻返回，不等待完成。每件事只派一次；已有工单的后续用 tell。",
      options: { namespace: "superagent" },
      input: {
        type: "object",
        properties: {
          request: {
            type: "string",
            description:
              "用户的原话，原样转交：不改写、不加实现方案和验收标准。几轮对话才说清的请求，把相关原话按先后拼起来。worker 看不到对话历史。用 trigger_id 派单时不用填。",
          },
          trigger_id: {
            type: "string",
            description: "外部事件的编号（事件消息里「事件编号：」后面那串）。给了它，系统把事件原文原样交给 worker。",
          },
          note: {
            type: "string",
            description: `可选。路由背景或用户明确说过的限制，最多 ${MAX_NOTE_CHARS} 字。不写实现方案——那是 worker 的事。`,
          },
          project: {
            type: "string",
            description:
              "worker 去哪个项目干活：已知项目的名字（superagent_projects 列出），或者绝对路径。只登记过一个项目时可以不填。用户没说清、上下文也判断不了，先问用户，不要猜。",
          },
          title: { type: "string", description: "十个字以内的任务短名，用于列表显示" },
          agent: { type: "string", description: "可选，worker 使用的 agent，默认 build" },
        },
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const args = input as {
          request?: unknown
          trigger_id?: unknown
          note?: unknown
          title?: unknown
          agent?: unknown
          project?: unknown
        }
        const parentSessionID = context.sessionID as string

        // 不允许 worker 再开 worker：层级只两层。
        const refused = await refuseCaller(ctx, parentSessionID, "delegate")
        if (refused) return refused

        let request = typeof args.request === "string" ? args.request.trim() : ""
        const triggerID = typeof args.trigger_id === "string" ? args.trigger_id.trim() : ""
        const note = typeof args.note === "string" ? args.note.trim() : ""
        // 超长不截断：截一半的限制条件比没有更糟。附注长到这个程度，多半是在替 worker 写方案。
        if (note.length > MAX_NOTE_CHARS) {
          return json(`note 有 ${note.length} 字，上限 ${MAX_NOTE_CHARS}。附注只写归属和用户明确的限制，不写实现方案。`)
        }

        let origin: TicketOrigin | undefined
        let from: string | undefined
        let eventTitle: string | undefined
        let ignoredRequest = false
        if (triggerID) {
          const trigger = await getTrigger(ctx.storage, triggerID)
          if (!trigger) {
            return json(`没有事件 ${triggerID}：编号不对，或者已经超过保留期。把请求原话放进 request 再派。`)
          }
          // 同一条事件只派一次。Router 上下文被压缩后容易忘了自己派过。
          // 存储里留下的旧 dropped 工单不挡：那是已经移除的功能留下的，不代表有人在做。
          const already = (await listTickets(ctx.storage)).find(
            (t) => t.origin?.triggerKey === triggerID && t.state !== "stopped" && t.state !== "dropped",
          )
          if (already) {
            return json(
              `这条事件已经派过单了：${already.id}「${already.title}」[${already.state}]。要补充用 superagent_tell，不要重复派。`,
            )
          }
          // worker 拿到的必须是原文。Router 同时写了 request 也不采用——要补背景用 note。
          ignoredRequest = request !== "" && request !== trigger.body.trim()
          request = trigger.body
          origin = { source: trigger.source, threadKey: trigger.threadKey, triggerKey: triggerID }
          from = trigger.from
          eventTitle = trigger.title
        }
        if (!request) return json("缺少 request（外部事件用 trigger_id）。")

        if (await isPaused(ctx.storage)) {
          return json("调度已暂停，先 superagent_pause({paused:false}) 恢复。")
        }

        // 用户在输入框里 @ 了别的会话：消息里只有一个 `@session:<id>` 记号，内容并没有跟进来。
        // 在这里把它认出来、查出是哪个会话，记到工单上，worker 才读得到（见 core/references.ts）。
        // 只认用户当面说的话：外部事件的正文是别人写的，不能让一段外来文字指定 worker 去读哪个会话。
        const refs = triggerID ? { resolved: [], missing: [] } : await resolveSessionRefs(ctx, request)

        // 没说项目、而引用的会话都在同一个项目里：就是那个项目，不用再问用户「它在哪」。
        // 用户主目录、Router 的家目录不算项目，引用落在那里时不拿它定项目。
        const wanted = typeof args.project === "string" ? args.project.trim() : ""
        const hinted = wanted
          ? undefined
          : commonDirectory(refs.resolved.filter((ref) => ref.directory && isProjectDirectory(ref.directory, config.home)))
        const project = chooseProject(wanted || hinted || "", await knownProjects(ctx.storage, config.home))
        if (!project.ok) return json(project.reason)

        const running = (await openTickets(ctx.storage)).filter((t) => t.state === "open")
        if (running.length + pendingOf(ctx).dispatch >= config.maxWorkers) {
          const names = running.map((t) => `${t.id}「${t.title}」`).join("、")
          return json(
            `已达并发上限 ${config.maxWorkers}，占用的任务：${names}。` + `等它们结束，或先 stop_ticket 停掉不重要的。`,
          )
        }

        const title =
          typeof args.title === "string" && args.title.trim()
            ? args.title.trim()
            : (eventTitle ?? request.split("\n")[0]!).slice(0, 24)

        const now = Date.now()
        const ticketID = newTicketID(now)
        const agent = typeof args.agent === "string" && args.agent.trim() ? args.agent.trim() : DEFAULT_WORKER_AGENT

        // 占位一直留到工单落盘：提前放掉的话，「会话建好了、工单还没存」这段时间里
        // 这一单既不在 open 里也不在占位里，并行的另一次派单会多放一个进来。
        const pending = pendingOf(ctx)
        pending.dispatch += 1
        try {
          let workerSessionID: string
          const workerModel = modelFor(config, runtime, "worker")
          try {
            workerSessionID = await spawnWorker(ctx, {
              title: `${ticketID} ${title}`,
              assignment: workerAssignment({
                ticketID,
                title,
                request,
                ...(note ? { note } : {}),
                ...(origin ? { origin: { source: origin.source, threadKey: origin.threadKey, ...(from ? { from } : {}) } } : {}),
                ...(refs.resolved.length > 0 ? { references: refs.resolved } : {}),
              }),
              agent,
              ...(workerModel ? { model: workerModel } : {}),
              ticketID,
              directory: project.directory,
            })
          } catch (error) {
            return json(`派单失败：${error instanceof Error ? error.message : String(error)}`)
          }

          const ticket = openTicket({
            id: ticketID,
            title,
            request,
            parentSessionID,
            workerSessionID,
            now,
            project: project.directory,
            ...(note ? { note } : {}),
            ...(origin ? { origin } : {}),
            ...(refs.resolved.length > 0 ? { references: refs.resolved } : {}),
          })
          try {
            await saveTicket(ctx.storage, ticket)
          } catch (error) {
            // 工单存不下来就别留着那个 worker：它会一直跑，而 report 找不到工单。
            try {
              await ctx.session.interrupt({ sessionID: workerSessionID as never })
            } catch {
              // 已经没了也无所谓。
            }
            return json(`派单失败（工单无法保存）：${error instanceof Error ? error.message : String(error)}`)
          }

          return json(
            `已派单 ${ticketID}「${title}」到 ${project.directory}，worker 会话 ${workerSessionID}。它跑完或要拍板时会回报。` +
              (refs.resolved.length > 0
                ? `请求里引用的会话 worker 可以读到：${refs.resolved.map((ref) => `${ref.id}「${ref.title || "无标题"}」`).join("、")}。`
                : "") +
              (hinted ? "项目是按被引用会话所在的目录定的。" : "") +
              (refs.missing.length > 0
                ? `这些引用查不到对应的会话，worker 读不了：${refs.missing.join("、")}——跟用户确认一下是不是 @ 错了。`
                : "") +
              (ignoredRequest ? "注意：用了 trigger_id，worker 收到的是事件原文，你写的 request 没有采用；要补背景用 note。" : ""),
          )
        } finally {
          pending.dispatch -= 1
        }
      },
    })

    editor.add({
      name: "projects",
      description: "列出已知项目（用户在 OpenCode 里打开过的），派单时 project 填其中的名字或路径。最近用过的在前。",
      options: { namespace: "superagent" },
      input: { type: "object", properties: {}, additionalProperties: false },
      execute: async () => {
        const projects = await knownProjects(ctx.storage, config.home)
        if (projects.length === 0) return json("还没有登记过任何项目：用户在 OpenCode 里打开一个项目后就有了。也可以直接用绝对路径派单。")
        const open = (await openTickets(ctx.storage)).filter((t) => t.project)
        return json(
          projects
            .map((p) => {
              const busy = open.filter((t) => t.project === p.directory).length
              return `${p.name}  ${p.directory}  最近打开 ${new Date(p.seenAt).toISOString()}${busy ? `  进行中 ${busy} 单` : ""}`
            })
            .join("\n"),
        )
      },
    })

    editor.add({
      name: "tickets",
      description: "列出所有任务及其状态。",
      options: { namespace: "superagent" },
      input: {
        type: "object",
        properties: {
          only_open: { type: "boolean", description: "只看未结束的" },
        },
        additionalProperties: false,
      },
      execute: async (input) => {
        const onlyOpen = (input as { only_open?: unknown }).only_open === true
        const all = await listTickets(ctx.storage)
        const shown = onlyOpen ? all.filter((t) => !isTerminal(t.state)) : all
        if (shown.length === 0) return json("没有任务。")
        return json(shown.map(renderTicket).join("\n\n"))
      },
    })

    editor.add({
      name: "ticket_detail",
      description: "查看某个任务的完整信息，包括最近一次汇报全文和所有投递过的输入。",
      options: { namespace: "superagent" },
      input: {
        type: "object",
        properties: { ticket_id: { type: "string" } },
        required: ["ticket_id"],
        additionalProperties: false,
      },
      execute: async (input) => {
        const id = String((input as { ticket_id?: unknown }).ticket_id ?? "")
        const ticket = await getTicket(ctx.storage, id)
        if (!ticket) return json(`没有 ${id}。`)
        return json({ ...ticket, needs_person: needsAttention(ticket) })
      },
    })

    editor.add({
      name: "stop_ticket",
      description: "终止一个任务。worker 会话会被中断。",
      options: { namespace: "superagent" },
      input: {
        type: "object",
        properties: { ticket_id: { type: "string" }, reason: { type: "string" } },
        required: ["ticket_id"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const refused = await refuseCaller(ctx, context.sessionID as string, "stop_ticket")
        if (refused) return refused

        const args = input as { ticket_id?: unknown; reason?: unknown }
        const id = String(args.ticket_id ?? "")
        const ticket = await getTicket(ctx.storage, id)
        if (!ticket) return json(`没有 ${id}。`)
        if (isTerminal(ticket.state)) return json(`${id} 已经结束（${ticket.state}）。`)

        // interrupt 对空闲或不存在的会话都返回 false 而不报错，所以结果要如实转述。
        let interrupted = false
        try {
          const result = await ctx.session.interrupt({ sessionID: ticket.workerSessionID as never })
          interrupted = result.interrupted
        } catch {
          // 会话可能已经不在了：工单照样终止。
        }
        // 不取消待投递的 Effect，队列下一轮会把已停的 worker 重新唤醒继续干活。
        for (const effect of (await listEffects(ctx.storage)).filter((e) => e.ticketID === id)) {
          await removeEffect(ctx.storage, effect.id).catch(() => {})
        }
        await saveTicket(ctx.storage, stopTicket(ticket, Date.now()))

        const reason = typeof args.reason === "string" ? ` 原因：${args.reason}` : ""
        return json(
          interrupted
            ? `已终止 ${id}，worker 当前回合已中断。${reason}`
            : `已终止 ${id}。worker 当时没有在跑，没有中断任何执行。${reason}`,
        )
      },
    })

    editor.add({
      name: "tell",
      description:
        "往一个正在推进的任务里补一句话，比如新的约束、用户中途的补充、或者回答 worker 的提问。不会打断它当前这一步。",
      options: { namespace: "superagent" },
      input: {
        type: "object",
        properties: {
          ticket_id: { type: "string" },
          message: { type: "string", description: "要交给 worker 的原话。worker 看不到对话，要写完整。" },
        },
        required: ["ticket_id", "message"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const refused = await refuseCaller(ctx, context.sessionID as string, "tell")
        if (refused) return refused

        const args = input as { ticket_id?: unknown; message?: unknown }
        const id = String(args.ticket_id ?? "")
        const message = typeof args.message === "string" ? args.message.trim() : ""
        if (!message) return json("message 不能为空。")

        const ticket = await getTicket(ctx.storage, id)
        if (!ticket) return json(`没有 ${id}。`)
        // Watchdog 只能给还在跑的工单补话。tell 会把工单重新打开：对 attention 的工单这么做，
        // 等于替人回答了 worker 的问题；对已结束的这么做，等于替人决定要接着干。都不是它该定的。
        const fromWatchdog = await isWatchdogSession(ctx.storage, context.sessionID as string)
        if (fromWatchdog && ticket.state !== "open") {
          return json(
            `你是 Watchdog，只能给还在跑（open）的工单补话；${id} 现在是 ${ticket.state}。` +
              `等人回答的、已经结束的，要不要动是人的决定——需要的话用 superagent_escalate 说明情况。`,
          )
        }
        // 被人停掉的不能补话：stopped 是人的决定，一句补充不能把它翻回来。
        // 存储里留下的旧 dropped 工单同样不收。
        if (!acceptsInput(ticket)) {
          return json(
            ticket.state === "dropped"
              ? `${id} 是旧版本留下的已丢弃工单（dropped），补话不会让它继续。要接着做就重新派单。`
              : `${id} 是被停掉的（stopped），补话不会让它继续。要接着做就重新派单。`,
          )
        }

        const now = Date.now()
        // 已经结束（done / failed）的工单在原会话里续上：上下文还在，比重新派一单便宜。
        const ended = isTerminal(ticket.state) ? ticket.state : undefined
        // 答复了 question，工单不该继续显示「待人拍板」；否则 health 一直报需要人，重启也不续跑。
        const resumed = reopenForInput(ticket, now)
        // 补话里新 @ 的会话也记到工单上，worker 才读得到。Watchdog 的话不算：点名读哪个会话是用户的事。
        const added = fromWatchdog ? { resolved: [], missing: [] } : await resolveSessionRefs(ctx, message)
        const withNote = withInput(resumed, { at: now, text: message, from: fromWatchdog ? "watchdog" : "router", urgent: true })
        await saveTicket(
          ctx.storage,
          added.resolved.length > 0
            ? { ...withNote, references: mergeReferences(withNote.references, added.resolved) }
            : withNote,
        )
        await enqueue(
          ctx.storage,
          newEffect({
            id: effectID("tell", id, now),
            kind: "wake",
            sessionID: ticket.workerSessionID,
            text:
              // 让 worker 分得清是谁说的：Router 转的是人的意思，Watchdog 说的是程序发现它可能卡住了。
              `[${id}｜${ticket.title}] ${fromWatchdog ? "Watchdog 提醒" : "Router 补充"}：\n` +
              (ended
                ? `（这个任务之前已经结束：${ended}。现在有后续，在之前的基础上接着做，做完再用 superagent_report 汇报一次。）\n`
                : "") +
              message +
              (added.resolved.length > 0
                ? `\n（这条补充引用了会话 ${added.resolved.map((ref) => `${ref.id}「${ref.title || "无标题"}」`).join("、")}，用 superagent_session_read 读。）`
                : ""),
            now,
            ticketID: id,
            // 必须 steer：queue 要等 worker 整个回合结束才送到，那时它多半已经汇报完了，
            // 补充的约束就成了马后炮。steer 在它当前这一步结束后送到，不打断这一步。
            delivery: "steer",
          }),
        )
        return json(
          ended
            ? `${id} 之前已经结束（${ended}），现在重新打开，后续已投给原来的 worker 会话。`
            : `已投递给 ${id} 的 worker。`,
        )
      },
    })

    editor.add({
      name: "pause",
      description: "暂停或恢复所有派单与投递。暂停中新任务不会开始，已有投递也会挂起。",
      options: { namespace: "superagent" },
      input: {
        type: "object",
        properties: { paused: { type: "boolean" } },
        required: ["paused"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const refused = await refuseCaller(ctx, context.sessionID as string, "pause")
        if (refused) return refused

        const paused = (input as { paused?: unknown }).paused === true
        await setPaused(ctx.storage, paused)
        return json(paused ? "已暂停：不再派单，投递也会挂起。" : "已恢复。")
      },
    })

    editor.add({
      name: "health",
      description: "看一眼调度状态：并发占用、未结束的工单、投递队列积压与失败、是否暂停。",
      options: { namespace: "superagent" },
      input: { type: "object", properties: {}, additionalProperties: false },
      execute: async () => {
        const tickets = await listTickets(ctx.storage)
        const open = tickets.filter((t) => !isTerminal(t.state))
        const effects = await listEffects(ctx.storage)
        const dead = effects.filter(isDead)
        const signals = await currentSignals(ctx, { activity: runtime.activity, thresholds: thresholdsOf(config) }, Date.now())
        return json({
          paused: await isPaused(ctx.storage),
          // 全局调度由哪个项目的实例在跑；家目录里住着 Router 和 Watchdog。
          global: { leader: leaderDirectory() ?? null, home: config.home, port: config.port },
          max_workers: config.maxWorkers,
          running: open.filter((t) => t.state === "open").length,
          open_tickets: open.length,
          // 从全部工单里找，不只是没结束的：已完成但汇报没送到的也要人看。
          needs_person: tickets.filter(needsAttention).map((t) => `${t.id}「${t.title}」`),
          queue: stats(effects),
          dead_effects: dead.map((e) => ({ id: e.id, attempts: e.attempts, lastError: e.lastError })),
          failover: runtime.failover
            ? {
                active: runtime.failover.active(),
                candidates: {
                  router: candidatesOf(config, "router").map(formatModel),
                  worker: candidatesOf(config, "worker").map(formatModel),
                  watchdog: candidatesOf(config, "watchdog").map(formatModel),
                },
                cooling: Object.fromEntries(
                  Object.entries(runtime.failover.cooling()).map(([provider, until]) => [provider, new Date(until).toISOString()]),
                ),
                recent: runtime.failover.history().slice(-5).map((event) => ({
                  at: new Date(event.at).toISOString(),
                  who: event.ticketID ?? event.role,
                  from: event.from,
                  to: event.to ?? null,
                  outcome: event.outcome,
                  error: event.error,
                })),
              }
            : { active: false, reason: "没配 routerModel / workerModel / watchdogModel / fallbackModels，模型失败时不会自动切换" },
          dispatcher_guard: runtime.guard?.tools() ?? [],
          // 启动时 Router 的权限规则检查过没有、结果如何（unchanged / updated / rewritten / not-applied / error）。
          router_permissions: (await ctx.storage.get(ROUTER_PERMISSIONS_KEY)) ?? null,
          watchdog: {
            enabled: config.watchdogIntervalMinutes > 0,
            interval_minutes: config.watchdogIntervalMinutes,
            session: (await getWatchdogRecord(ctx.storage)).sessionID ?? null,
            // 状态监听没在听、或者听着却一条事件都没收到过的话，「卡住」「重试」两种信号都不会出现，
            // 信号列表空着不代表没事。两个都要看：订阅建起来了不等于宿主真的在发我们听的事件。
            status_listener: runtime.activity.listening(),
            status_events_seen: runtime.activity.seen(),
            signals: signals.map(
              (signal) => `${signal.ticketID ?? "调度"} ${signal.kind}：${signal.detail}（已持续 ${formatDuration(signal.forMs)}）`,
            ),
          },
        })
      },
    })

    editor.add({
      name: "retry_dead",
      description: "重发已经放弃的投递（5 次失败后不再重试的那些）。health 的 needs_person 里出现「有消息没送到」的工单时用它补救，送到后工单上的标记会自动清掉。",
      options: { namespace: "superagent" },
      input: { type: "object", properties: {}, additionalProperties: false },
      execute: async (_input, context) => {
        const refused = await refuseCaller(ctx, context.sessionID as string, "retry_dead")
        if (refused) return refused

        const dead = (await listEffects(ctx.storage)).filter(isDead)
        if (dead.length === 0) return json("没有放弃的投递。")
        for (const effect of dead) await enqueue(ctx.storage, revive(effect, Date.now()))
        return json(`已重新排队 ${dead.length} 条：${dead.map((e) => e.id).join("、")}`)
      },
    })

    editor.add({
      name: "router",
      description:
        "查看、新建或更换 Super Router 会话。只在用户明确要求时用 new / adopt。" +
        "status：现在的 Router 是哪个会话。new：新建一个干净的 Router 会话并切过去。" +
        "adopt：把一个已有的会话设为 Router（不给 session_id 就是当前这个会话）。" +
        "换了之后，还在跑的工单会改向新 Router 汇报，旧会话保留但停用。",
      options: { namespace: "superagent" },
      input: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["status", "new", "adopt"] },
          session_id: { type: "string", description: "adopt 时要设为 Router 的会话 id；省略表示当前会话" },
        },
        required: ["action"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const args = input as { action?: unknown; session_id?: unknown }
        const caller = context.sessionID as string
        const target = typeof args.session_id === "string" && args.session_id.trim() ? args.session_id.trim() : undefined
        if (args.action !== "status" && args.action !== "new" && args.action !== "adopt") {
          return json("action 必须是 status / new / adopt。")
        }
        return json(await manageRouter(ctx, config, runtime, { action: args.action, caller, ...(target ? { target } : {}) }))
      },
    })

    editor.add({
      name: "session_read",
      description:
        "读一个被 @session:<id> 引用的会话。worker 调用：分页返回内容，只能读自己这张工单引用过的会话。" +
        "Router / Watchdog 调用：只返回摘要（标题、所在目录、消息数），不给正文。",
      options: { namespace: "superagent" },
      input: {
        type: "object",
        properties: {
          session_id: { type: "string", description: "会话 id，就是 @session: 后面那串" },
          offset: { type: "number", description: "从第几条消息开始，从 0 数；默认 0" },
          limit: { type: "number", description: "这一页读几条，默认 12，最多 40" },
          chars: { type: "number", description: "每条消息最多给多少字，默认 1500，最多 8000" },
        },
        required: ["session_id"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const args = input as { session_id?: unknown; offset?: unknown; limit?: unknown; chars?: unknown }
        // 模型有时会把 @session: 前缀一起抄过来。
        const id = String(args.session_id ?? "").trim().replace(/^@?session:/, "")
        if (!id) return json("缺少 session_id。")

        const caller = context.sessionID as string
        const own = await findByWorkerSession(ctx.storage, caller)

        if (!own) {
          // 调度会话只拿摘要。它是常驻的，读进来的正文之后每一轮都要带着；
          // 「那个会话里说的对不对」也不该由它判断——那是 worker 读了全文之后的事。
          const ref = await resolveSessionRef(ctx, id)
          if (!ref) return json(`没有会话 ${id}。跟用户确认一下是不是 @ 错了。`)
          let messages = 0
          try {
            messages = await countMessages(ctx, id)
          } catch {
            // 数不出来不影响它派单。
          }
          return json(peekText(ref, messages))
        }

        // worker 的权限是全开的，但「读谁的对话」得是用户点了名的：只认记在这张工单上的引用。
        const ref = (own.references ?? []).find((candidate) => candidate.id === id)
        if (!ref) {
          const known = (own.references ?? []).map((candidate) => candidate.id)
          return json(
            `工单 ${own.id} 没有引用会话 ${id}，不能读。` +
              (known.length > 0 ? `这张工单引用的是：${known.join("、")}。` : "这张工单没有引用任何会话。") +
              "确实需要的话，用 superagent_report 报 question，让用户在补充里 @ 它。",
          )
        }
        const number = (value: unknown): number | undefined =>
          typeof value === "number" && Number.isFinite(value) ? value : undefined
        try {
          const page = await readSessionPage(ctx, id, {
            ...(number(args.offset) !== undefined ? { offset: number(args.offset)! } : {}),
            ...(number(args.limit) !== undefined ? { limit: number(args.limit)! } : {}),
            ...(number(args.chars) !== undefined ? { chars: number(args.chars)! } : {}),
          })
          return json(pageText(ref, page))
        } catch (error) {
          return json(`读不到会话 ${id}：${error instanceof Error ? error.message : String(error)}`)
        }
      },
    })

    editor.add({
      name: "worker_trace",
      description:
        "看一张工单的 worker 最近几步在干什么：每条消息的类型、调用的工具、正文开头，以及 worker 现在是 idle / busy / retry、持续了多久。",
      options: { namespace: "superagent" },
      input: {
        type: "object",
        properties: {
          ticket_id: { type: "string" },
          limit: { type: "number", description: `看最近几条，默认 ${DEFAULT_TRACE_LIMIT}，最多 ${MAX_TRACE_LIMIT}` },
        },
        required: ["ticket_id"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        // worker 看别人的轨迹没有用处，只会被别人的输出带偏。
        const refused = await refuseCaller(ctx, context.sessionID as string, "worker_trace")
        if (refused) return refused

        const args = input as { ticket_id?: unknown; limit?: unknown }
        const id = String(args.ticket_id ?? "")
        const limit = Math.min(MAX_TRACE_LIMIT, positiveInt(args.limit, DEFAULT_TRACE_LIMIT) || DEFAULT_TRACE_LIMIT)
        const ticket = await getTicket(ctx.storage, id)
        if (!ticket) return json(`没有 ${id}。`)

        let messages: unknown
        try {
          messages = await ctx.session.context({ sessionID: ticket.workerSessionID as never })
        } catch (error) {
          return json(
            `取不到 ${id} 的 worker 会话 ${ticket.workerSessionID} 的消息：${error instanceof Error ? error.message : String(error)}。` +
              "会话可能已经不在了。",
          )
        }
        const list: unknown[] = Array.isArray(messages) ? messages : []

        const activity = runtime.activity.get(ticket.workerSessionID)
        const status = activity
          ? `${activity.status}，已持续 ${formatDuration(Date.now() - activity.since)}`
          : "未知（插件启动后没收到过它的状态变化）" +
            (!runtime.activity.listening()
              ? "；状态监听没在工作"
              : runtime.activity.seen() === 0
                ? "；状态监听建起来了，但至今没收到过任何会话执行事件"
                : "")
        const recent = list.slice(-limit)
        const lines = recent.map((message, index) => {
          const line = summarizeMessage(message)
          const tools = line.tools.length > 0 ? ` · 工具 ${line.tools.join(", ")}` : ""
          return `${list.length - recent.length + index + 1}. [${line.role}${tools}] ${line.text}${line.truncated ? "……（已截断）" : ""}`
        })
        return json(
          [
            `${ticket.id}「${ticket.title}」[${ticket.state}] worker ${ticket.workerSessionID}`,
            `worker 状态：${status}`,
            list.length === 0 ? "会话里还没有消息。" : `最近 ${recent.length} 条（共 ${list.length} 条）：`,
            ...lines,
          ].join("\n"),
        )
      },
    })

    editor.add({
      name: "escalate",
      description:
        "只给 Watchdog 用：把一张没结束的工单交给 Router，工单拉到需要人看，并叫醒 Router。reason 写清你看到了什么、为什么需要人决定。",
      options: { namespace: "superagent" },
      input: {
        type: "object",
        properties: {
          ticket_id: { type: "string" },
          reason: { type: "string", description: "你看到了什么、为什么需要 Router 或用户决定" },
        },
        required: ["ticket_id", "reason"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const caller = context.sessionID as string
        // Router 有自己的路（直接告诉用户），worker 有 report；这个入口只留给 Watchdog，免得多一条绕过 report 的上报路径。
        if (!(await isWatchdogSession(ctx.storage, caller))) {
          return json("superagent_escalate 只有 Watchdog 会话能调用。worker 用 superagent_report；Router 直接告诉用户。")
        }
        const args = input as { ticket_id?: unknown; reason?: unknown }
        const id = String(args.ticket_id ?? "")
        const reason = typeof args.reason === "string" ? args.reason.trim() : ""
        if (!reason) return json("reason 不能为空：写清你看到了什么、为什么需要人决定。")

        const ticket = await getTicket(ctx.storage, id)
        if (!ticket) return json(`没有 ${id}。`)
        const now = Date.now()
        const verdict = escalateByWatchdog(ticket, now, reason)
        if (verdict.kind === "ignore") return json(`${id} 已经结束（${ticket.state}），不用上报。`)

        await saveTicket(ctx.storage, verdict.ticket)
        try {
          await enqueue(
            ctx.storage,
            newEffect({
              id: effectID("escalate", id, now),
              kind: "wake",
              // 投给现在的 Router：派单的那个可能已经被换掉了。
              sessionID: reportTarget(await getRouterRecord(ctx.storage), ticket.parentSessionID),
              text: verdict.text,
              now,
              ticketID: id,
            }),
          )
        } catch (error) {
          // 没进队列就把工单放回去：标着「需要人看」却没人被叫醒，比不标更糟。
          await saveTicket(ctx.storage, ticket).catch(() => {})
          return json(`上报未能入队：${error instanceof Error ? error.message : String(error)}。请再调用一次。`)
        }
        return json(`已把 ${id} 交给 Router，工单标成需要人看。`)
      },
    })

    editor.add({
      name: "report",
      description:
        "worker 向 Router 汇报。status 取 progress / question / done / failed。question、done、failed 会立刻叫醒 Router。",
      options: { namespace: "superagent" },
      input: {
        type: "object",
        properties: {
          status: { type: "string", enum: ["progress", "question", "done", "failed"] },
          message: { type: "string", description: "说清结果、产出位置、怎么验证的；提问时把选项列出来" },
        },
        required: ["status", "message"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const args = input as { status?: unknown; message?: unknown }
        const status = args.status as ReportStatus
        const message = typeof args.message === "string" ? args.message : ""
        if (!["progress", "question", "done", "failed"].includes(status)) {
          return json("status 必须是 progress / question / done / failed。")
        }
        if (!message.trim()) return json("message 不能为空。")

        const workerSessionID = context.sessionID as string
        const ticket = await findByWorkerSession(ctx.storage, workerSessionID)
        if (!ticket) return json("这个会话没有对应的工单，report 只能由被派单的 worker 调用。")

        const now = Date.now()
        const key = reportKey(status, message)
        const duplicate = isDuplicateDelivery(ticket, key, status)

        // 不收的汇报（工单已经结束）：不记录，也不转给 Router。
        // 只挡 applyReport 不够——它原样返回工单，但下面的入队照常发生，Router 还是会被叫醒。
        // 重试造成的原样重复不算在内，它走下面「内容与上次相同」那条，本来就不投。
        const route = routeReport(ticket, status)
        if (!duplicate && route.kind === "refuse") return json(route.reason)

        const next = withDelivery(applyReport(ticket, { status, message, at: now }), key)

        await saveTicket(ctx.storage, next)

        // 重试会重复调用 report，同一个内容不再吵 Router 一次。
        if (duplicate) {
          return json(`已记录（${status}），内容与上次相同，未重复投递。`)
        }

        // Inline & Spill：Router 只拿摘要，全文留在工单里。
        const short = spill(message, config.reportLimit, `用 superagent_ticket_detail({ticket_id:"${next.id}"}) 看全文`)
        const text = formatReport(next, short.text, status)

        try {
          await enqueue(
            ctx.storage,
            newEffect({
              id: effectID("report", next.id, now),
              kind: isUrgent(status) ? "wake" : "notice",
              // 派单的 Router 可能已经被换掉了：投给现在的那个，不是派单时的那个。
              sessionID: reportTarget(await getRouterRecord(ctx.storage), ticket.parentSessionID),
              text,
              now,
              ticketID: next.id,
            }),
          )
        } catch (error) {
          // 没进队列就回滚指纹，否则 worker 重试会被判成重复，这条汇报永久丢失。
          await saveTicket(ctx.storage, ticket).catch(() => {})
          return json(`汇报未能入队：${error instanceof Error ? error.message : String(error)}。请再调用一次 report。`)
        }

        return json(`已汇报给 Router（${status}）${short.spilled ? "，正文已截断" : ""}。`)
      },
    })
  })
}

/** 详情页与死信页共用的投影：只暴露界面要显示的字段。 */
const toEffectView = (effect: Effect): EffectView => ({
  id: effect.id,
  kind: effect.kind,
  ticketID: effect.ticketID ?? null,
  attempts: effect.attempts,
  nextAt: effect.nextAt,
  createdAt: effect.createdAt,
  lastError: effect.lastError ?? null,
  text: effect.text,
  dead: isDead(effect),
})

const WORKER_TAGS_KEY = "state/worker-tags"

/** 能派单的已知项目：存储里的登记再按现在的规则筛一遍（旧版本可能登记过用户主目录）。 */
async function knownProjects(kv: KV, home: string): Promise<KnownProject[]> {
  return (await listProjects(kv)).filter((project) => isProjectDirectory(project.directory, home))
}

/**
 * 给以前建的 worker 会话补上 metadata 标记（见 core/viewed.ts）。只做一次。
 * 会话已经没了、或者宿主拒绝，都跳过：只是少一个自动标已读，不影响工单。
 */
async function tagExistingWorkers(ctx: Ctx): Promise<number> {
  if ((await ctx.storage.get(WORKER_TAGS_KEY)) === 1) return 0
  let tagged = 0
  for (const ticket of await listTickets(ctx.storage)) {
    if (!ticket.workerSessionID) continue
    try {
      const session = (await ctx.session.get({ sessionID: ticket.workerSessionID as never })) as { metadata?: unknown }
      if (isWorkerSession(session.metadata)) continue
      const metadata = typeof session.metadata === "object" && session.metadata !== null ? session.metadata : {}
      await ctx.session.update({
        sessionID: ticket.workerSessionID as never,
        metadata: { ...(metadata as object), ...workerMetadata(ticket.id) } as never,
      })
      tagged += 1
    } catch {
      // 会话没了或者宿主拒绝：跳过。
    }
  }
  await ctx.storage.set(WORKER_TAGS_KEY, 1 as never)
  return tagged
}

/** 当家的实例跑起来的东西（见 host/global.ts）。返回停下的函数。 */
async function startGlobal(ctx: Ctx, config: Config, runtime: Runtime): Promise<() => Promise<void>> {
  // 状态监听：事件订阅是全局的，只能跑一份。工具读 runtime.activity 拿到的就是这一份。
  const activity = startActivity(ctx)
  shared.activity = activity

  // 全局一个 Router，住在家目录：有就复用，没有就建。
  let routerSessionID: string | undefined
  try {
    routerSessionID = await ensureRouter(ctx, { model: modelFor(config, runtime, "router"), home: config.home })
  } catch (error) {
    console.error(`[superagent] 无法创建 ${ROUTER_TITLE} 会话：`, error)
  }

  // 先起队列，恢复时投递的 resume 消息才有地方落地。
  const stopQueue = startQueue(ctx, { global: true })

  try {
    const recovered = await recoverTickets(ctx, (effect) => enqueue(ctx.storage, effect))
    if (recovered.resumed > 0 || recovered.failed > 0) {
      console.log(`[superagent] 恢复：${recovered.resumed} 个续跑，${recovered.failed} 个标记失败`)
    }
  } catch (error) {
    console.error("[superagent] 恢复中断的工单时出错：", error)
  }

  // 以前建的 worker 会话没有标记，桌面端认不出来、不会自动标已读：补一次。只做一次。
  await tagExistingWorkers(ctx).catch((error) => {
    console.error("[superagent] 给已有 worker 会话补标记时出错：", error)
  })

  // Watchdog：定时收集信号，有新的才叫醒模型。间隔为 0 时不起。
  let watchdog: WatchdogHandle | undefined
  try {
    watchdog = startWatchdog(ctx, {
      intervalMinutes: config.watchdogIntervalMinutes,
      activity,
      thresholds: thresholdsOf(config),
      model: () => modelFor(config, runtime, "watchdog"),
      home: config.home,
    })
  } catch (error) {
    console.error("[superagent] Watchdog 定时器没起来：", error)
  }

  // 事件入口 + 只读面板。没有 Router 就不起，否则进来的事件投不出去。
  let server: StartedServer | undefined
  if (config.port > 0 && routerSessionID) {
    const router = routerSessionID
    try {
      server = await startServer({
        port: config.port,
        host: config.host,
        board: async () => {
          const tickets = await listTickets(ctx.storage)
          const effects = await listEffects(ctx.storage)
          const queue = stats(effects)
          const receipts = await listReceipts(ctx.storage)
          return {
            paused: await isPaused(ctx.storage),
            tickets: tickets.slice(0, 50).map((t) => ({
              id: t.id,
              title: t.title,
              state: t.state,
              updatedAt: t.updatedAt,
              needsPerson: needsAttention(t),
              ...(t.project ? { project: basename(t.project) } : {}),
            })),
            queue: { pending: queue.pending, dead: queue.dead },
            receipts: receipts.slice(0, 30).map((r) => ({
              at: r.at,
              title: r.title,
              source: r.source,
              accepted: r.accepted,
              reason: r.reason,
            })),
            router: (await getRouterRecord(ctx.storage))?.current || null,
          }
        },
        ticket: async (id) => {
          const ticket = await getTicket(ctx.storage, id)
          if (!ticket) return null
          const effects = (await listEffects(ctx.storage))
            .filter((effect) => effect.ticketID === id)
            .sort((a, b) => a.createdAt - b.createdAt)
            .map(toEffectView)
          return {
            id: ticket.id,
            title: ticket.title,
            state: ticket.state,
            request: ticket.request,
            workerSessionID: ticket.workerSessionID,
            createdAt: ticket.createdAt,
            updatedAt: ticket.updatedAt,
            report: ticket.report
              ? { status: ticket.report.status, message: ticket.report.message, at: ticket.report.at }
              : null,
            inputs: (ticket.inputs ?? []).map((input) => ({
              at: input.at,
              from: input.from,
              urgent: input.urgent,
              text: input.text,
            })),
            effects,
          }
        },
        deadLetters: async () =>
          (await listEffects(ctx.storage))
            .filter(isDead)
            .sort((a, b) => b.createdAt - a.createdAt)
            .slice(0, 50)
            .map(toEffectView),
        onTrigger: async (payload) => {
          const parsed = parseTrigger(payload, Date.now())
          if (!parsed.ok) return { status: "rejected", reason: parsed.error }
          // Router 可能在运行中被换掉：每次都取现在的，启动时那个只是兜底。
          const target = (await getRouterRecord(ctx.storage))?.current ?? router
          const result = await intake(ctx, parsed.trigger, target, {
            ...(config.allowedSenders ? { allowedSenders: config.allowedSenders } : {}),
          })
          return { status: result.status, reason: result.reason }
        },
      })
      console.log(`[superagent] 事件入口与面板：${server.url}`)
    } catch (error) {
      // 端口被占之类不该拖垮插件，工具仍然可用。
      console.error(`[superagent] 端口 ${config.port} 起服务失败：`, error)
    }
  }

  return async () => {
    watchdog?.stop()
    stopQueue()
    await server?.close().catch(() => {})
    await activity.stop().catch(() => {})
    if (shared.activity === activity) delete shared.activity
  }
}

/** 所有实例共用的东西。插件模块在各项目之间是同一份，所以放模块级。 */
const shared: { activity?: ActivityMonitor } = {}

/** 还没有当家的实例（或者它的状态监听还没起来）时，工具读到的是这个：什么都没在听。 */
const NO_ACTIVITY: ActivityMonitor = {
  get: () => undefined,
  snapshot: () => new Map(),
  listening: () => false,
  seen: () => 0,
  stop: async () => {},
}

export default Plugin.define({
  id: "superagent",
  async setup(host) {
    // 全局一份存储（加了自己的前缀，和旧版本按项目分开存的记录互不相干，见 host/scope.ts）。
    const ctx = globalContext(host)
    const config = readConfig(ctx)
    const removed = removedOptionsWarning(ctx.options)
    if (removed) console.warn(removed)
    const directory = ctx.location.directory

    // 记下这个项目，Router 派单时能按名字找到它。家目录、用户主目录不算项目。
    if (isProjectDirectory(directory, config.home)) {
      await rememberProject(ctx.storage as never, directory).catch((error) => {
        console.error("[superagent] 登记项目失败：", error)
      })
    }

    // 以下每个项目的实例都装：钩子按项目触发，各管各项目里的会话（见 host/global.ts）。

    // 模型失败自动切换：只在配了模型列表时起。钩子挂不上只记日志，health 里看得到。
    let failover: FailoverHandle | undefined
    if ((["router", "worker", "watchdog"] as const).some((role) => candidatesOf(config, role).length > 0)) {
      failover = await startFailover(ctx, {
        router: candidatesOf(config, "router"),
        worker: candidatesOf(config, "worker"),
        watchdog: candidatesOf(config, "watchdog"),
        policy: { afterAttempts: config.failoverAttempts, cooldownMs: config.failoverCooldownMinutes * 60_000 },
      })
    }

    // 调度会话（Router / Watchdog）调动手的工具时直接拒绝：权限规则会被用户全局配置盖掉，这是兜底。
    let guard: GuardHandle | undefined
    try {
      guard = await installDispatcherGuard(ctx, async ({ sessionID, agent }) => {
        if (agent === ROUTER_AGENT_ID || agent === WATCHDOG_AGENT_ID) return true
        if (!sessionID) return false
        const router = await getRouterRecord(ctx.storage)
        if (router && (router.current === sessionID || router.retired.includes(sessionID))) return true
        return isWatchdogSession(ctx.storage, sessionID)
      })
    } catch (error) {
      console.error("[superagent] 给调度会话装工具闸失败（只剩权限规则在拦）：", error)
    }

    const runtime: Runtime = {
      get activity() {
        return shared.activity ?? NO_ACTIVITY
      },
      ...(failover ? { failover } : {}),
      ...(guard ? { guard } : {}),
    }

    await registerRouterAgent(ctx)
    // Watchdog 的 agent 挂不上不该连累工具：会话照样能建，只是没有它的提示词和 agent 级的 deny。
    try {
      await registerWatchdogAgent(ctx)
    } catch (error) {
      console.error("[superagent] 注册 Watchdog agent 失败：", error)
    }
    await registerTools(ctx, config, runtime)
    // 斜杠命令是另一条注册路径，挂不上不该连累工具。
    try {
      await registerCommands(ctx, config, runtime)
    } catch (error) {
      console.error("[superagent] 注册 /super-router 命令失败（工具 superagent_router 仍可用）：", error)
    }

    // worker 没汇报就停住：催一次，再犯上报给 Router。钩子是实验接口，挂不上不该拖垮插件。
    let stopWatching: (() => Promise<void>) | undefined
    try {
      stopWatching = await watchWorkers(ctx)
    } catch (error) {
      console.error("[superagent] 挂不上空闲钩子，worker 没汇报就停住时不会有人知道：", error)
    }

    // 只能有一份的东西交给当家的实例；没有当家的，这个实例就当家。
    const joined = joinGlobal(directory, () => startGlobal(ctx, config, runtime))

    // 旧版本在这个项目里建过自己的 Router：等全局的 Router 建好后把它标成已停用。
    const retire = () =>
      retireProjectRouter(ctx, directory, config.home).catch((error) => {
        console.error("[superagent] 停用这个项目的旧 Router 时出错：", error)
      })
    if (joined.leading) {
      // 当家的等自己的全局部分起完再返回，和以前「setup 返回时 Router 已经在了」一样。
      await joined.ready()
      await retire()
    } else {
      // 别的实例不等：当家的实例可能正在别的项目里建会话，宿主为此加载这个实例时不能反过来等它。
      void joined.ready().then(retire)
    }

    return async () => {
      await joined.leave()
      await failover?.stop().catch(() => {})
      await stopWatching?.().catch(() => {})
    }
  },
})
