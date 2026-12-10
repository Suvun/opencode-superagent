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
 * Speculation (off by default): when an external event matches a rule the
 * person wrote, the Router may dispatch a speculative ticket that works in its
 * own worktree and is silently dropped unless it produces something worth
 * offering.
 *
 * Deliberately not here yet: IM/GitHub adapters, replying on the source
 * channel, subscription pass-through. See BACKLOG.md.
 */
import { Plugin } from "@opencode/plugin"

import { effectID, isDead, newEffect, revive, stats, type Effect } from "./core/effects.js"
import { isRetiredRouter, reportTarget } from "./core/routing.js"
import { portForDirectory } from "./core/port.js"
import { parseTrigger } from "./core/source.js"
import { spill } from "./core/spill.js"
import {
  acceptsInput,
  adoptSpeculative,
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
import { DISPATCHER_PERMISSIONS } from "./host/permissions.js"
import { parseModelRef, type ModelRef } from "./host/models.js"
import { enqueue, startQueue } from "./host/queue.js"
import { recoverTickets } from "./host/recover.js"
import { adoptRouter, createRouter, ensureRouter, replaceRouter, ROUTER_TITLE } from "./host/router.js"
import { startServer, type EffectView, type StartedServer } from "./host/server.js"
import { intake } from "./host/trigger.js"
import { watchWorkers } from "./host/watch.js"
import { currentSignals, startWatchdog, WATCHDOG_PERMISSIONS, type WatchdogHandle } from "./host/watchdog.js"
import { createWorkspace, discardWorkspace } from "./host/workspace.js"
import { notifyQuietly, SPECULATIVE_PERMISSIONS, spawnWorker, wake, type Ctx } from "./host/sessions.js"
import { restoreWorkerPermissions, settleDropped } from "./host/speculation.js"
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
  markWouldSpeculate,
  openTickets,
  removeEffect,
  saveTicket,
  setPaused,
} from "./host/store.js"
import {
  ROUTER_AGENT_ID,
  ROUTER_SYSTEM,
  routerSpeculationSection,
  WATCHDOG_AGENT_ID,
  WATCHDOG_SYSTEM,
  workerAssignment,
} from "./prompts.js"

const DEFAULT_WORKER_AGENT = "build"

/** 正在派单但还没落盘的数量，参与并发上限判断，堵住「检查完到建好之间」的窗口。 */
let pendingDispatch = 0
/** 同上，投机工单那一份。两个名额分开算，占位也分开。 */
let pendingSpeculative = 0
const DEFAULT_MAX_WORKERS = 4
const DEFAULT_REPORT_LIMIT = 1_200


/** Router 附注的上限。附注只放路由背景，长了就是在替 worker 写方案。 */
const MAX_NOTE_CHARS = 200

const DEFAULT_WATCHDOG_INTERVAL_MINUTES = 5
/** worker_trace 默认看几条、最多看几条。多了 Watchdog 的上下文就被别人的输出占满了。 */
const DEFAULT_TRACE_LIMIT = 8
const MAX_TRACE_LIMIT = 20

type Isolation = "shared" | "worktree"

/** 投机执行：off 不提、不收；observe 只记「本会提前做」，不执行；auto 真的执行。 */
type SpeculationMode = "off" | "observe" | "auto"

const DEFAULT_MAX_SPECULATIVE = 1
const DEFAULT_SPECULATIVE_MINUTES = 30

interface Config {
  /** 便宜模型：Router 只做分派和转述 */
  readonly routerModel?: ModelRef
  /** 干活用的模型，省略则用宿主默认 */
  readonly workerModel?: ModelRef
  /** 同时能跑的 worker 上限 */
  readonly maxWorkers: number
  /** 汇报投递给 Router 时的正文上限，超出部分截断 */
  readonly reportLimit: number
  /** 本地 HTTP 服务的端口；0 表示不起服务 */
  readonly port: number
  readonly host: string
  /** 允许通过事件入口发起工作的发件人（`来源:发件人` 或 `来源:*`）；不配则不限制 */
  readonly allowedSenders?: readonly string[]
  /** worker 的工作目录：共用工作区，还是每张工单一个独立的工作树 */
  readonly isolation: Isolation
  /** Watchdog 用的模型，省略则用宿主默认 */
  readonly watchdogModel?: ModelRef
  /** 每隔几分钟收集一次信号；0 表示不起 Watchdog（状态监听照常工作） */
  readonly watchdogIntervalMinutes: number
  /** worker 一直在跑却这么久没汇报、没新输入，算卡住 */
  readonly stalledMinutes: number
  /** 投机执行的开关（配置原值）。实际生效的用 `speculationMode(config)`：没有规则等于 off。 */
  readonly speculation: SpeculationMode
  /** 人写的投机规则，自然语言，逐条原样交给 Router。 */
  readonly speculationRules: readonly string[]
  /** 同时在跑的投机工单上限，和 maxWorkers 分开算。 */
  readonly maxSpeculative: number
  /** 一张投机工单的时间预算（分钟）。 */
  readonly speculativeMinutes: number
}

/** 规则只认字符串数组；别的类型按空处理——没有规则就没有投机，配错了就是没开。 */
function readRules(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "").map((entry) => entry.trim())
}

/** 实际生效的投机模式。没有规则就没有投机：observe / auto 下规则为空等同 off。 */
function speculationMode(config: Config): SpeculationMode {
  return config.speculationRules.length === 0 ? "off" : config.speculation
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

function readConfig(ctx: Ctx): Config {
  return {
    routerModel: parseModelRef(ctx.options.routerModel),
    workerModel: parseModelRef(ctx.options.workerModel),
    maxWorkers: positiveInt(ctx.options.maxWorkers, DEFAULT_MAX_WORKERS),
    reportLimit: positiveInt(ctx.options.reportLimit, DEFAULT_REPORT_LIMIT),
    // 没显式配置端口就按工作区目录派生：插件是全局装的，每个目录各跑一份 setup，
    // 固定端口会让除第一个之外的目录绑不上。见 core/port.ts。
    port:
      typeof ctx.options.port === "number" && ctx.options.port >= 0
        ? Math.floor(ctx.options.port)
        : portForDirectory(ctx.location.directory),
    host: typeof ctx.options.host === "string" && ctx.options.host ? ctx.options.host : "127.0.0.1",
    ...(ctx.options.allowedSenders === undefined || ctx.options.allowedSenders === null
      ? {}
      : { allowedSenders: readAllowedSenders(ctx.options.allowedSenders) ?? [] }),
    isolation: ctx.options.isolation === "worktree" ? "worktree" : "shared",
    watchdogModel: parseModelRef(ctx.options.watchdogModel),
    // 0 是明确的「关掉」，不能被 positiveInt 当成没配退回默认。
    watchdogIntervalMinutes:
      ctx.options.watchdogIntervalMinutes === 0
        ? 0
        : positiveInt(ctx.options.watchdogIntervalMinutes, DEFAULT_WATCHDOG_INTERVAL_MINUTES) ||
          DEFAULT_WATCHDOG_INTERVAL_MINUTES,
    stalledMinutes: positiveInt(ctx.options.stalledMinutes, DEFAULT_THRESHOLDS.stalledMinutes) || DEFAULT_THRESHOLDS.stalledMinutes,
    // 只认这两个值，别的（拼错、大小写不对）都按 off：开投机必须是明确的决定。
    speculation: ctx.options.speculation === "observe" || ctx.options.speculation === "auto" ? ctx.options.speculation : "off",
    speculationRules: readRules(ctx.options.speculationRules),
    maxSpeculative: positiveInt(ctx.options.maxSpeculative, DEFAULT_MAX_SPECULATIVE) || DEFAULT_MAX_SPECULATIVE,
    speculativeMinutes:
      positiveInt(ctx.options.speculativeMinutes, DEFAULT_SPECULATIVE_MINUTES) || DEFAULT_SPECULATIVE_MINUTES,
  }
}

const thresholdsOf = (config: Config): Thresholds => ({ ...DEFAULT_THRESHOLDS, stalledMinutes: config.stalledMinutes })

/** setup 里起起来、工具要读的东西。 */
interface Runtime {
  readonly activity: ActivityMonitor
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
  const kind = ticket.speculative ? "  [投机：没人要求]" : ticket.speculationReason ? "  [原为投机，已接手]" : ""
  const lines = [
    `${ticket.id}  ${ticket.title}  [${ticket.state}]${kind}`,
    `  worker: ${ticket.workerSessionID}`,
    `  请求: ${ticket.request.split("\n")[0]?.slice(0, 120) ?? ""}`,
  ]
  if (ticket.report) {
    lines.push(`  最近汇报(${ticket.report.status}): ${ticket.report.message.split("\n")[0]?.slice(0, 200) ?? ""}`)
  }
  if (ticket.origin) lines.push(`  来源: ${ticket.origin.source}｜${ticket.origin.threadKey}`)
  if (ticket.directory) lines.push(`  工作目录: ${ticket.directory}`)
  if (ticket.inputs?.length) lines.push(`  已投递输入: ${ticket.inputs.length} 条`)
  if (ticket.silentStops) lines.push(`  没汇报就停住: ${ticket.silentStops} 次`)
  if (ticket.deliveryFailure) lines.push(`  有消息没送到: ${ticket.deliveryFailure.error}`)
  if (ticket.speculationReason) lines.push(`  投机理由: ${ticket.speculationReason}`)
  if (ticket.dropReason) lines.push(`  丢弃原因: ${ticket.dropReason}`)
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

async function registerRouterAgent(ctx: Ctx, config: Config): Promise<void> {
  // 投机没开（或没有规则）就一个字都不提：提了它就会想用。
  const system =
    speculationMode(config) === "off" ? ROUTER_SYSTEM : ROUTER_SYSTEM + routerSpeculationSection(config.speculationRules)
  await ctx.agent.transform((editor) => {
    editor.update(ROUTER_AGENT_ID, (agent) => {
      agent.description = "Super-agent 调度者：只派单、只汇报，不自己动手"
      agent.mode = "primary"
      agent.system = system
      // 结构上禁止 Router 动手，而不是靠提示词劝它别动手。
      // 与 DSH 的工具白名单等效：opencode 的 agent 没有工具列表字段，权限是唯一手段。
      // 只读的动作要明确放行：这个 agent 是从零建的，没有内置 agent 那条「全部放行」打底，
      // 规则里没写的动作宿主会逐次弹框问人（见 host/permissions.ts）。
      agent.permissions = [...DISPATCHER_PERMISSIONS] as never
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
      agent.permissions = WATCHDOG_PERMISSIONS as never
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

  const options = config.routerModel ? { model: config.routerModel } : {}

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
async function registerCommands(ctx: Ctx, config: Config): Promise<void> {
  await ctx.command.transform((editor) => {
    editor.add({
      name: "super-router",
      description: "查看、新建或更换 Super Router：不带参数看现状，new 新建，here 把当前会话设为 Router",
      execute: async (invocation) => {
        const caller = invocation.sessionID as string
        const word = (typeof invocation.prompt?.text === "string" ? invocation.prompt.text : "").trim().split(/\s+/)[0] ?? ""
        let reply: string
        try {
          if (word === "" || word === "status") reply = await manageRouter(ctx, config, { action: "status", caller })
          else if (word === "new") reply = await manageRouter(ctx, config, { action: "new", caller })
          else if (word === "here") reply = await manageRouter(ctx, config, { action: "adopt", caller })
          else reply = await manageRouter(ctx, config, { action: "adopt", caller, target: word })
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
          title: { type: "string", description: "十个字以内的任务短名，用于列表显示" },
          agent: { type: "string", description: "可选，worker 使用的 agent，默认 build" },
          speculative: {
            type: "boolean",
            description:
              "可选。投机派单：外部事件不是对你的明确请求、但命中了用户配的投机规则时用，必须同时给 trigger_id 和 reason。" +
              "用户当面说的请求永远不是投机。投机没开时不要用。",
          },
          reason: {
            type: "string",
            description: `投机派单的理由：命中了哪条规则、为什么值得提前做，一句话，最多 ${MAX_NOTE_CHARS} 字。`,
          },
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
          speculative?: unknown
          reason?: unknown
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

        // 投机：只对外部事件成立，而且得有人开了、写了规则。
        const speculative = args.speculative === true
        const reason = typeof args.reason === "string" ? args.reason.trim() : ""
        const mode = speculationMode(config)
        if (speculative) {
          if (mode === "off") {
            return json(
              "投机执行没有开（speculation 是 off，或者没有配规则），不能用 speculative: true 派单。" +
                "这条事件值得做就照常派，不值得就一句话说明为什么跳过。",
            )
          }
          if (!triggerID) {
            return json("speculative: true 必须带 trigger_id：投机只对外部事件成立。用户当面说的请求永远不是投机，照常派单。")
          }
          // 理由是观察模式唯一的产出，也是 Router 事后转述「为什么提前做了」的依据，不能空着。
          if (!reason) return json("speculative: true 要写 reason：一句话说明命中了哪条规则、为什么值得提前做。")
          if (reason.length > MAX_NOTE_CHARS) {
            return json(`reason 有 ${reason.length} 字，上限 ${MAX_NOTE_CHARS}。一句话说明命中了哪条规则就够了。`)
          }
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
          // 同一条事件只派一次（投机的也算）。Router 上下文被压缩后容易忘了自己派过。
          // 投机丢掉的那一单只挡投机：同一条事件不该再花一次钱去「提前做」；
          // 但有人明确要做了（tell 被拒后让重新派单），照常派。
          const already = (await listTickets(ctx.storage)).find(
            (t) =>
              t.origin?.triggerKey === triggerID && t.state !== "stopped" && !(t.state === "dropped" && !speculative),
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

        // 观察模式：不建会话、不建工作树、不建工单，只在这条事件的回执上记一笔。
        if (speculative && mode === "observe") {
          const marked = await markWouldSpeculate(ctx.storage, triggerID, { at: Date.now(), reason })
          return json(
            marked
              ? "观察模式：已记录，没有执行。这条事件的回执上记下了「本会提前做」和你的理由。不用告诉用户。"
              : "观察模式：没有执行。这条事件的回执已经不在了（超过保留期），没能记下来。不用告诉用户。",
          )
        }

        if (await isPaused(ctx.storage)) {
          return json("调度已暂停，先 superagent_pause({paused:false}) 恢复。")
        }

        // 两个名额分开算：投机绝不能挤占人明确要求的任务，普通派单也不受投机数量影响。
        const live = await openTickets(ctx.storage)
        if (speculative) {
          const guesses = live.filter((t) => t.speculative)
          if (guesses.length + pendingSpeculative >= config.maxSpeculative) {
            const names = guesses.map((t) => `${t.id}「${t.title}」`).join("、")
            return json(
              `投机名额已满（上限 ${config.maxSpeculative}），在跑的：${names || "正在派的那一单"}。` +
                "这条就不提前做了，不用告诉用户。",
            )
          }
        } else {
          const running = live.filter((t) => t.state === "open" && !t.speculative)
          if (running.length + pendingDispatch >= config.maxWorkers) {
            const names = running.map((t) => `${t.id}「${t.title}」`).join("、")
            return json(
              `已达并发上限 ${config.maxWorkers}，占用的任务：${names}。` +
                `等它们结束，或先 stop_ticket 停掉不重要的。`,
            )
          }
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
        if (speculative) pendingSpeculative += 1
        else pendingDispatch += 1
        try {
          let directory: string | undefined
          // 投机工单不管 isolation 怎么配都要独立工作树：它的产出必须能整体丢掉。
          if (speculative || config.isolation === "worktree") {
            try {
              directory = await createWorkspace(ctx, ticketID)
            } catch (error) {
              // 不退回共用目录：要的是隔离，悄悄不隔离比派不出去更糟。
              return json(
                `派单失败：${error instanceof Error ? error.message : String(error)}。` +
                  (speculative
                    ? "投机工单必须在独立工作树里做（产出要能整体丢掉），建不出来就不做。不用告诉用户。"
                    : `当前配置要求每张工单一个独立工作树（isolation: "worktree"），这需要工作区是一个 git 仓库。`),
              )
            }
          }

          let workerSessionID: string
          try {
            workerSessionID = await spawnWorker(ctx, {
              title: `${ticketID} ${title}`,
              assignment: workerAssignment({
                ticketID,
                title,
                request,
                ...(note ? { note } : {}),
                ...(origin ? { origin: { source: origin.source, threadKey: origin.threadKey, ...(from ? { from } : {}) } } : {}),
                ...(directory ? { directory } : {}),
                ...(speculative ? { speculative: { reason } } : {}),
              }),
              agent,
              ...(config.workerModel ? { model: config.workerModel } : {}),
              ...(directory ? { directory } : {}),
              // 投机 worker 多两条 deny：不能 push、不能用 gh。
              ...(speculative ? { permissions: SPECULATIVE_PERMISSIONS } : {}),
            })
          } catch (error) {
            if (directory) await discardWorkspace(ctx, directory)
            return json(`派单失败：${error instanceof Error ? error.message : String(error)}`)
          }

          const ticket = openTicket({
            id: ticketID,
            title,
            request,
            parentSessionID,
            workerSessionID,
            now,
            ...(note ? { note } : {}),
            ...(origin ? { origin } : {}),
            ...(directory ? { directory } : {}),
            ...(speculative ? { speculative: true, speculationReason: reason } : {}),
          })
          try {
            await saveTicket(ctx.storage, ticket)
          } catch (error) {
            // 工单存不下来就别留着那个 worker：它会一直跑，而 report 找不到工单。
            // 工作树不清：worker 可能已经在里面写了东西，留给人看比删掉安全。
            try {
              await ctx.session.interrupt({ sessionID: workerSessionID as never })
            } catch {
              // 已经没了也无所谓。
            }
            return json(`派单失败（工单无法保存）：${error instanceof Error ? error.message : String(error)}`)
          }

          if (speculative) {
            return json(
              `已在后台提前试做 ${ticketID}「${title}」（投机，没人要求），worker 会话 ${workerSessionID}，工作树 ${directory}。` +
                "没做出值得交付的东西会无声丢掉，你不会收到任何消息；做出来了会以「提前做好了（没人要求）」回报。现在不用告诉用户。" +
                (ignoredRequest ? "注意：worker 收到的是事件原文，你写的 request 没有采用。" : ""),
            )
          }
          return json(
            `已派单 ${ticketID}「${title}」，worker 会话 ${workerSessionID}。它跑完或要拍板时会回报。` +
              (directory ? `工作目录：${directory}。` : "") +
              (ignoredRequest ? "注意：用了 trigger_id，worker 收到的是事件原文，你写的 request 没有采用；要补背景用 note。" : ""),
          )
        } finally {
          if (speculative) pendingSpeculative -= 1
          else pendingDispatch -= 1
        }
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
        return json({ ...ticket, speculative: ticket.speculative === true, needs_person: needsAttention(ticket) })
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
        // 投机工单的产出本来就是可以整体丢掉的，停了就一起删掉；普通工单的工作树留给人看。
        const discarded = ticket.speculative === true && ticket.directory !== undefined
        if (discarded) await discardWorkspace(ctx, ticket.directory!)

        const reason = typeof args.reason === "string" ? ` 原因：${args.reason}` : ""
        const extra = discarded ? " 这是投机工单，工作树已一并删掉。" : ""
        return json(
          interrupted
            ? `已终止 ${id}，worker 当前回合已中断。${reason}${extra}`
            : `已终止 ${id}。worker 当时没有在跑，没有中断任何执行。${reason}${extra}`,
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
        // 丢掉的投机工单不能补话：工作树已经删了，worker 没有东西可以接着做。
        if (ticket.state === "dropped") {
          return json(
            `${id} 是已经丢弃的投机工单（${ticket.dropReason ?? "dropped"}），工作树已经删了，补话没有东西可接着做。` +
              (ticket.origin ? `要做就重新派单：superagent_delegate({ trigger_id: "${ticket.origin.triggerKey}" })，不标投机。` : "要做就重新派单。"),
          )
        }
        // 只有被人停掉的不能补话：stopped 是人的决定，一句补充不能把它翻回来。
        if (!acceptsInput(ticket)) {
          return json(`${id} 是被停掉的（stopped），补话不会让它继续。要接着做就重新派单。`)
        }

        const now = Date.now()
        // 已经结束（done / failed）的工单在原会话里续上：上下文还在，比重新派一单便宜。
        const ended = isTerminal(ticket.state) ? ticket.state : undefined
        // Router（或别的非 Watchdog 会话）对投机工单补话，说明有人接手了：从此按普通工单对待。
        // Watchdog 的补话不算——它是程序在催，不是有人要这件事。
        const adopting = ticket.speculative === true && !fromWatchdog
        // 答复了 question，工单不该继续显示「待人拍板」；否则 health 一直报需要人，重启也不续跑。
        const resumed = reopenForInput(adopting ? adoptSpeculative(ticket) : ticket, now)
        await saveTicket(ctx.storage, withInput(resumed, { at: now, text: message, from: fromWatchdog ? "watchdog" : "router", urgent: true }))
        // 权限换回普通 worker 的（去掉 push / gh 的 deny）。放在投消息之前：worker 收到「限制已解除」时最好已经是真的。
        // 失败不回滚接手：有人要这件事是事实，只是权限没跟上，如实告诉 Router。
        let permissionNote = ""
        if (adopting) {
          try {
            await restoreWorkerPermissions(ctx, ticket.workerSessionID)
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error)
            console.error(`[superagent] 接手投机工单 ${id} 后没能恢复 worker 的权限：`, detail)
            permissionNote = `注意：没能把 worker 的权限恢复成普通 worker 的（${detail}），它可能仍然不能 git push、不能用 gh。`
          }
        }
        await enqueue(
          ctx.storage,
          newEffect({
            id: effectID("tell", id, now),
            kind: "wake",
            sessionID: ticket.workerSessionID,
            text:
              // 让 worker 分得清是谁说的：Router 转的是人的意思，Watchdog 说的是程序发现它可能卡住了。
              `[${id}｜${ticket.title}] ${fromWatchdog ? "Watchdog 提醒" : "Router 补充"}：\n` +
              (adopting
                ? "（这件事原本没人要求，是你按规则提前做的；现在有人接手了。投机任务那几条限制不再适用：" +
                  "按普通任务做，需要人拍板可以报 question，汇报会转给 Router。）\n"
                : "") +
              (ended
                ? `（这个任务之前已经结束：${ended}。现在有后续，在之前的基础上接着做，做完再用 superagent_report 汇报一次。）\n`
                : "") +
              message,
            now,
            ticketID: id,
            // 必须 steer：queue 要等 worker 整个回合结束才送到，那时它多半已经汇报完了，
            // 补充的约束就成了马后炮。steer 在它当前这一步结束后送到，不打断这一步。
            delivery: "steer",
          }),
        )
        return json(
          (ended
            ? `${id} 之前已经结束（${ended}），现在重新打开，后续已投给原来的 worker 会话。`
            : `已投递给 ${id} 的 worker。`) +
            (adopting
              ? `${id} 原本是投机工单，现在由你接手：之后按普通工单对待（可以提问，汇报会转给你）。` +
                (permissionNote || "push / gh 的限制已解除。")
              : ""),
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
        const guesses = open.filter((t) => t.speculative)
        return json({
          paused: await isPaused(ctx.storage),
          max_workers: config.maxWorkers,
          // 和 max_workers 对得上：投机工单有自己的名额，不算在这里。
          running: open.filter((t) => t.state === "open" && !t.speculative).length,
          open_tickets: open.length,
          // 从全部工单里找，不只是没结束的：已完成但汇报没送到的也要人看。
          needs_person: tickets.filter(needsAttention).map((t) => `${t.id}「${t.title}」`),
          queue: stats(effects),
          dead_effects: dead.map((e) => ({ id: e.id, attempts: e.attempts, lastError: e.lastError })),
          watchdog: {
            enabled: config.watchdogIntervalMinutes > 0,
            interval_minutes: config.watchdogIntervalMinutes,
            session: (await getWatchdogRecord(ctx.storage)).sessionID ?? null,
            // 状态监听没在听的话，「卡住」「重试」两种信号都不会出现，信号列表空着不代表没事。
            status_listener: runtime.activity.listening(),
            signals: signals.map(
              (signal) => `${signal.ticketID ?? "调度"} ${signal.kind}：${signal.detail}（已持续 ${formatDuration(signal.forMs)}）`,
            ),
          },
          speculation: {
            // 配的是什么、实际生效的是什么：配了 auto 却没写规则，等于没开。
            mode: config.speculation,
            effective: speculationMode(config),
            rules: config.speculationRules.length,
            running: guesses.length,
            max: config.maxSpeculative,
            budget_minutes: config.speculativeMinutes,
            tickets: guesses.map((t) => `${t.id}「${t.title}」`),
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
        return json(await manageRouter(ctx, config, { action: args.action, caller, ...(target ? { target } : {}) }))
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
          : "未知（插件启动后没收到过它的状态变化）" + (runtime.activity.listening() ? "" : "；状态监听没在工作")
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
        if (ticket.speculative && !isTerminal(ticket.state)) {
          return json(
            `${id} 是投机工单（没人要求，按规则提前在做），不上报：那等于为没人要求的工作去打扰人。` +
              "它卡住了也不用管，超过时间预算会被自动丢掉；明显在空转烧 token 可以 superagent_stop_ticket。",
          )
        }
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
        "worker 向 Router 汇报。status 取 progress / question / done / failed / dropped。question、done、failed 会立刻叫醒 Router。" +
        "dropped 只给投机任务用：没有值得交付的东西，无声丢掉；投机任务不能报 question。",
      options: { namespace: "superagent" },
      input: {
        type: "object",
        properties: {
          status: { type: "string", enum: ["progress", "question", "done", "failed", "dropped"] },
          message: { type: "string", description: "说清结果、产出位置、怎么验证的；提问时把选项列出来" },
        },
        required: ["status", "message"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const args = input as { status?: unknown; message?: unknown }
        const status = args.status as ReportStatus
        const message = typeof args.message === "string" ? args.message : ""
        if (!["progress", "question", "done", "failed", "dropped"].includes(status)) {
          return json("status 必须是 progress / question / done / failed / dropped。")
        }
        if (!message.trim()) return json("message 不能为空。")

        const workerSessionID = context.sessionID as string
        const ticket = await findByWorkerSession(ctx.storage, workerSessionID)
        if (!ticket) return json("这个会话没有对应的工单，report 只能由被派单的 worker 调用。")

        const now = Date.now()
        const key = reportKey(status, message)
        const duplicate = isDuplicateDelivery(ticket, key, status)

        // 不收的汇报（工单已经结束、投机任务提问、普通任务报 dropped）：不记录，也不转给 Router。
        // 只挡 applyReport 不够——它原样返回工单，但下面的入队照常发生，Router 还是会被叫醒。
        // 重试造成的原样重复不算在内，它走下面「内容与上次相同」那条，本来就不投。
        const route = routeReport(ticket, status)
        if (!duplicate && route.kind === "refuse") return json(route.reason)

        const next = withDelivery(applyReport(ticket, { status, message, at: now }), key)

        // 投机工单没做出东西：工单进 dropped、删工作树，完全无声——不叫醒 Router，也不投 notice。
        if (!duplicate && route.kind === "drop") {
          await settleDropped(ctx, next)
          return json(`已记录（${status}）。这是投机任务，工单已丢弃，工作树已删掉，没有转给任何人。停下即可，不用再做什么。`)
        }

        await saveTicket(ctx.storage, next)

        // 重试会重复调用 report，同一个内容不再吵 Router 一次。
        if (duplicate) {
          return json(`已记录（${status}），内容与上次相同，未重复投递。`)
        }

        // 投机任务的进展只记录：没人在等它，不值得往 Router 那里塞东西。
        if (route.kind === "silent") {
          return json(`已记录（${status}）。这是投机任务，进展不转给 Router；做出结果报 done，没有就报 dropped。`)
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

export default Plugin.define({
  id: "superagent",
  async setup(ctx) {
    const config = readConfig(ctx)

    // 状态监听最先起：它不依赖别的，工具（worker_trace、health）要读它的表。订阅失败只记日志。
    const activity = startActivity(ctx)

    await registerRouterAgent(ctx, config)
    // Watchdog 的 agent 挂不上不该连累工具：会话照样能建，只是没有它的提示词和 agent 级的 deny。
    try {
      await registerWatchdogAgent(ctx)
    } catch (error) {
      console.error("[superagent] 注册 Watchdog agent 失败：", error)
    }
    await registerTools(ctx, config, { activity })
    // 斜杠命令是另一条注册路径，挂不上不该连累工具。
    try {
      await registerCommands(ctx, config)
    } catch (error) {
      console.error("[superagent] 注册 /super-router 命令失败（工具 superagent_router 仍可用）：", error)
    }

    // 固定 id 的 Router 会话：有就复用，没有就建。
    let routerSessionID: string | undefined
    try {
      routerSessionID = await ensureRouter(ctx, { model: config.routerModel })
    } catch (error) {
      console.error(`[superagent] 无法创建 ${ROUTER_TITLE} 会话：`, error)
    }

    // 先起队列，恢复时投递的 resume 消息才有地方落地。
    const stopQueue = startQueue(ctx)

    try {
      const recovered = await recoverTickets(ctx, (effect) => enqueue(ctx.storage, effect))
      if (recovered.resumed > 0 || recovered.failed > 0 || recovered.dropped > 0) {
        console.log(
          `[superagent] 恢复：${recovered.resumed} 个续跑，${recovered.failed} 个标记失败，${recovered.dropped} 个投机工单丢弃`,
        )
      }
    } catch (error) {
      console.error("[superagent] 恢复中断的工单时出错：", error)
    }

    // worker 没汇报就停住：催一次，再犯上报给 Router。钩子是实验接口，挂不上不该拖垮插件。
    // 钩子处理过的空闲要告诉状态监听，免得同一次空闲又被当成「停住了」上报一遍。
    let stopWatching: (() => Promise<void>) | undefined
    try {
      stopWatching = await watchWorkers(ctx, activity)
    } catch (error) {
      console.error("[superagent] 挂不上空闲钩子，worker 没汇报就停住时不会有人知道：", error)
    }

    // Watchdog：定时收集信号，有新的才叫醒模型。间隔为 0 时不起。
    // 投机真的在执行（auto）时顺带查时间预算；间隔为 0 时它自己起一个只查预算的定时器。
    let watchdog: WatchdogHandle | undefined
    try {
      watchdog = startWatchdog(ctx, {
        intervalMinutes: config.watchdogIntervalMinutes,
        activity,
        thresholds: thresholdsOf(config),
        ...(config.watchdogModel ? { model: config.watchdogModel } : {}),
        ...(speculationMode(config) === "auto" ? { speculativeMinutes: config.speculativeMinutes } : {}),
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
                speculative: t.speculative === true,
              })),
              queue: { pending: queue.pending, dead: queue.dead },
              receipts: receipts.slice(0, 30).map((r) => ({
                at: r.at,
                title: r.title,
                source: r.source,
                accepted: r.accepted,
                reason: r.reason,
                wouldSpeculate: r.wouldSpeculate ?? null,
              })),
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
            const result = await intake(
              ctx,
              parsed.trigger,
              target,
              { ...(config.allowedSenders ? { allowedSenders: config.allowedSenders } : {}) },
              { speculation: speculationMode(config) !== "off" },
            )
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
      await activity.stop().catch(() => {})
      await stopWatching?.().catch(() => {})
      stopQueue()
      await server?.close().catch(() => {})
    }
  },
})
