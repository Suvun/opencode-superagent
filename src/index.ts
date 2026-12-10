/**
 * opencode-superagent — a Router/Worker skeleton.
 *
 * Shape: the user talks to the Router session; every unit of work becomes a
 * ticket running in its own child session; workers report back and the Router
 * decides what to do next.
 *
 * Deliberately not here yet: IM/GitHub triggers, proactive work, panels,
 * cross-platform adapters. See BACKLOG.md.
 */
import { Plugin } from "@opencode/plugin"

import { isDead, newEffect, revive, stats, type Effect } from "./core/effects.js"
import { parseTrigger } from "./core/source.js"
import { spill } from "./core/spill.js"
import {
  applyReport,
  formatReport,
  isDuplicateDelivery,
  isUrgent,
  newTicketID,
  openTicket,
  reopenForInput,
  reportKey,
  stopTicket,
  withDelivery,
  withInput,
} from "./core/tickets.js"
import { isTerminal, needsPerson, type ReportStatus, type Ticket } from "./core/types.js"
import { parseModelRef, type ModelRef } from "./host/models.js"
import { enqueue, startQueue } from "./host/queue.js"
import { recoverTickets } from "./host/recover.js"
import { ensureRouter, ROUTER_TITLE } from "./host/router.js"
import { startServer, type EffectView, type StartedServer } from "./host/server.js"
import { intake } from "./host/trigger.js"
import { notifyQuietly, spawnWorker, wake, type Ctx } from "./host/sessions.js"
import {
  findByWorkerSession,
  getTicket,
  isPaused,
  listEffects,
  listTickets,
  listReceipts,
  openTickets,
  removeEffect,
  saveTicket,
  setPaused,
} from "./host/store.js"
import { ROUTER_AGENT_ID, ROUTER_SYSTEM, workerAssignment } from "./prompts.js"

const DEFAULT_WORKER_AGENT = "build"

/** 正在派单但还没落盘的数量，参与并发上限判断，堵住「检查完到建好之间」的窗口。 */
let pendingDispatch = 0
const DEFAULT_MAX_WORKERS = 4
const DEFAULT_REPORT_LIMIT = 1_200
const DEFAULT_PORT = 7_419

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
}

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

function readConfig(ctx: Ctx): Config {
  return {
    routerModel: parseModelRef(ctx.options.routerModel),
    workerModel: parseModelRef(ctx.options.workerModel),
    maxWorkers: positiveInt(ctx.options.maxWorkers, DEFAULT_MAX_WORKERS),
    reportLimit: positiveInt(ctx.options.reportLimit, DEFAULT_REPORT_LIMIT),
    port: typeof ctx.options.port === "number" && ctx.options.port >= 0 ? Math.floor(ctx.options.port) : DEFAULT_PORT,
    host: typeof ctx.options.host === "string" && ctx.options.host ? ctx.options.host : "127.0.0.1",
  }
}

const json = (value: unknown): { content: string } => ({
  content: typeof value === "string" ? value : JSON.stringify(value, null, 2),
})

function renderTicket(ticket: Ticket): string {
  const lines = [
    `${ticket.id}  ${ticket.title}  [${ticket.state}]`,
    `  worker: ${ticket.workerSessionID}`,
    `  请求: ${ticket.request.split("\n")[0]?.slice(0, 120) ?? ""}`,
  ]
  if (ticket.report) {
    lines.push(`  最近汇报(${ticket.report.status}): ${ticket.report.message.split("\n")[0]?.slice(0, 200) ?? ""}`)
  }
  if (ticket.inputs?.length) lines.push(`  已投递输入: ${ticket.inputs.length} 条`)
  return lines.join("\n")
}

async function registerRouterAgent(ctx: Ctx): Promise<void> {
  await ctx.agent.transform((editor) => {
    editor.update(ROUTER_AGENT_ID, (agent) => {
      agent.description = "Super-agent 调度者：只派单、只汇报，不自己动手"
      agent.mode = "primary"
      agent.system = ROUTER_SYSTEM
      // 结构上禁止 Router 动手，而不是靠提示词劝它别动手。
      // 与 DSH 的工具白名单等效：opencode 的 agent 没有工具列表字段，权限是唯一手段。
      agent.permissions = [
        { action: "shell", resource: "*", effect: "deny" },
        { action: "edit", resource: "*", effect: "deny" },
        { action: "execute", resource: "*", effect: "deny" },
        // 不禁 subagent，Router 就能派子代理替它动手，等于绕过上面三条。
        { action: "subagent", resource: "*", effect: "deny" },
      ]
    })
  })
}

async function registerTools(ctx: Ctx, config: Config): Promise<void> {
  await ctx.tool.transform((editor) => {
    editor.namespace({
      name: "superagent",
      description: "Router/Worker 调度：派单、查进度、插话、汇报",
    })

    editor.add({
      name: "delegate",
      description:
        "把一个可以独立推进的任务派给一个新的 worker 会话。立刻返回，不等待完成。每个任务只派一次。",
      options: { namespace: "superagent" },
      input: {
        type: "object",
        properties: {
          request: {
            type: "string",
            description: "给 worker 的完整任务说明：目标、边界、验收标准。worker 看不到对话历史。",
          },
          title: { type: "string", description: "十个字以内的任务短名，用于列表显示" },
          agent: { type: "string", description: "可选，worker 使用的 agent，默认 build" },
        },
        required: ["request"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const args = input as { request?: unknown; title?: unknown; agent?: unknown }
        const request = typeof args.request === "string" ? args.request.trim() : ""
        if (!request) return json("缺少 request。")

        const parentSessionID = context.sessionID as string

        // 不允许 worker 再开 worker：层级只两层。
        const parentTicket = await findByWorkerSession(ctx.storage, parentSessionID)
        if (parentTicket) {
          return json(`你是 worker（${parentTicket.id}），不能再派单。把要做的事写进 report 交给 Router。`)
        }

        if (await isPaused(ctx.storage)) {
          return json("调度已暂停，先 superagent_pause({paused:false}) 恢复。")
        }

        const running = (await openTickets(ctx.storage)).filter((t) => t.state === "open")
        if (running.length + pendingDispatch >= config.maxWorkers) {
          const names = running.map((t) => `${t.id}「${t.title}」`).join("、")
          return json(
            `已达并发上限 ${config.maxWorkers}，占用的任务：${names}。` +
              `等它们结束，或先 stop_ticket 停掉不重要的。`,
          )
        }

        const title =
          typeof args.title === "string" && args.title.trim() ? args.title.trim() : request.split("\n")[0]!.slice(0, 24)

        const now = Date.now()
        const ticketID = newTicketID(now)
        const agent = typeof args.agent === "string" && args.agent.trim() ? args.agent.trim() : DEFAULT_WORKER_AGENT

        pendingDispatch += 1
        let workerSessionID: string
        try {
          workerSessionID = await spawnWorker(ctx, {
            title: `${ticketID} ${title}`,
            assignment: workerAssignment({ ticketID, title, request }),
            agent,
            ...(config.workerModel ? { model: config.workerModel } : {}),
          })
        } catch (error) {
          return json(`派单失败：${error instanceof Error ? error.message : String(error)}`)
        } finally {
          pendingDispatch -= 1
        }

        const ticket = openTicket({
          id: ticketID,
          title,
          request,
          parentSessionID,
          workerSessionID,
          now,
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

        return json(`已派单 ${ticketID}「${title}」，worker 会话 ${workerSessionID}。它跑完或要拍板时会回报。`)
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
        return json({ ...ticket, needs_person: needsPerson(ticket.state) })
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
      execute: async (input) => {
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
      execute: async (input) => {
        const args = input as { ticket_id?: unknown; message?: unknown }
        const id = String(args.ticket_id ?? "")
        const message = typeof args.message === "string" ? args.message.trim() : ""
        if (!message) return json("message 不能为空。")

        const ticket = await getTicket(ctx.storage, id)
        if (!ticket) return json(`没有 ${id}。`)
        if (isTerminal(ticket.state)) return json(`${id} 已经结束（${ticket.state}），要接着做就重新派单。`)

        const now = Date.now()
        // 答复了 question，工单不该继续显示「待人拍板」；否则 health 一直报需要人，重启也不续跑。
        const resumed = reopenForInput(ticket, now)
        await saveTicket(ctx.storage, withInput(resumed, { at: now, text: message, from: "router", urgent: false }))
        await enqueue(
          ctx.storage,
          newEffect({
            id: `tell-${id}-${now}`,
            kind: "wake",
            sessionID: ticket.workerSessionID,
            text: `[${id}｜${ticket.title}] Router 补充：\n${message}`,
            now,
            ticketID: id,
          }),
        )
        return json(`已投递给 ${id} 的 worker。`)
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
      execute: async (input) => {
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
        return json({
          paused: await isPaused(ctx.storage),
          max_workers: config.maxWorkers,
          running: open.filter((t) => t.state === "open").length,
          open_tickets: open.length,
          needs_person: open.filter((t) => needsPerson(t.state)).map((t) => `${t.id}「${t.title}」`),
          queue: stats(effects),
          dead_effects: dead.map((e) => ({ id: e.id, attempts: e.attempts, lastError: e.lastError })),
        })
      },
    })

    editor.add({
      name: "retry_dead",
      description: "重发已经放弃的投递（5 次失败后不再重试的那些）。工单被投递失败拉到 attention 后用它补救。",
      options: { namespace: "superagent" },
      input: { type: "object", properties: {}, additionalProperties: false },
      execute: async () => {
        const dead = (await listEffects(ctx.storage)).filter(isDead)
        if (dead.length === 0) return json("没有放弃的投递。")
        for (const effect of dead) await enqueue(ctx.storage, revive(effect, Date.now()))
        return json(`已重新排队 ${dead.length} 条：${dead.map((e) => e.id).join("、")}`)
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
        const duplicate = isDuplicateDelivery(ticket, key)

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
              id: `report-${next.id}-${now}`,
              kind: isUrgent(status) ? "wake" : "notice",
              sessionID: ticket.parentSessionID,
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

    await registerRouterAgent(ctx)
    await registerTools(ctx, config)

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
      if (recovered.resumed > 0 || recovered.failed > 0) {
        console.log(`[superagent] 恢复：${recovered.resumed} 个续跑，${recovered.failed} 个标记失败`)
      }
    } catch (error) {
      console.error("[superagent] 恢复中断的工单时出错：", error)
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
                needsPerson: needsPerson(t.state),
              })),
              queue: { pending: queue.pending, dead: queue.dead },
              receipts: receipts.slice(0, 30).map((r) => ({
                at: r.at,
                title: r.title,
                source: r.source,
                accepted: r.accepted,
                reason: r.reason,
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
            const result = await intake(ctx, parsed.trigger, router)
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
      stopQueue()
      await server?.close().catch(() => {})
    }
  },
})
