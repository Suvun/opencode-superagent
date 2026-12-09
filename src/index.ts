/**
 * opencode-superagent — a Router/Worker skeleton.
 *
 * Shape: the user talks to the Router agent; every unit of work becomes a
 * ticket running in its own child session; workers report back and the Router
 * decides what to do next.
 *
 * Deliberately not here yet: IM/GitHub triggers, proactive work, panels,
 * cross-platform adapters. See BACKLOG.md.
 */
import { Plugin } from "@opencode/plugin"

import {
  applyReport,
  formatReport,
  isDuplicateDelivery,
  isUrgent,
  newTicketID,
  openTicket,
  reportKey,
  stopTicket,
  withDelivery,
} from "./core/tickets.js"
import { isTerminal, needsPerson, type ReportStatus, type Ticket } from "./core/types.js"
import { parseModelRef, type ModelRef } from "./host/models.js"
import { ensureRouter, ROUTER_TITLE } from "./host/router.js"
import { notifyQuietly, spawnWorker, wake, type Ctx } from "./host/sessions.js"
import { findByWorkerSession, getTicket, listTickets, saveTicket } from "./host/store.js"
import { ROUTER_AGENT_ID, ROUTER_SYSTEM, workerAssignment } from "./prompts.js"

const DEFAULT_WORKER_AGENT = "build"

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
  return lines.join("\n")
}

interface Config {
  /** 便宜模型：Router 只做分派和转述 */
  readonly routerModel?: ModelRef
  /** 干活用的模型，省略则用宿主默认 */
  readonly workerModel?: ModelRef
}

function readConfig(ctx: Ctx): Config {
  return {
    routerModel: parseModelRef(ctx.options.routerModel),
    workerModel: parseModelRef(ctx.options.workerModel),
  }
}

async function registerRouterAgent(ctx: Ctx): Promise<void> {
  await ctx.agent.transform((editor) => {
    editor.update(ROUTER_AGENT_ID, (agent) => {
      agent.description = "Super-agent 调度者：只派单、只汇报，不自己动手"
      agent.mode = "primary"
      agent.system = ROUTER_SYSTEM
      // 结构上禁止 Router 动手，而不是靠提示词劝它别动手。
      agent.permissions = [
        { action: "shell", resource: "*", effect: "deny" },
        { action: "edit", resource: "*", effect: "deny" },
        { action: "execute", resource: "*", effect: "deny" },
      ]
    })
  })
}

async function registerTools(ctx: Ctx, config: Config): Promise<void> {
  await ctx.tool.transform((editor) => {
    editor.namespace({
      name: "superagent",
      description: "Router/Worker 调度：派单、查进度、汇报",
    })

    editor.add({
      name: "delegate",
      options: { namespace: "superagent" },
      description:
        "把一个可以独立推进的任务派给一个新的 worker 会话。立刻返回，不等待完成。每个任务只派一次。",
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
        const title =
          typeof args.title === "string" && args.title.trim() ? args.title.trim() : request.split("\n")[0]!.slice(0, 24)

        const parentSessionID = context.sessionID as string

        // 不允许 worker 再开 worker：层级只两层。
        const parentTicket = await findByWorkerSession(ctx.storage, parentSessionID)
        if (parentTicket) {
          return json(`你是 worker（${parentTicket.id}），不能再派单。把要做的事写进 report 交给 Router。`)
        }

        const now = Date.now()
        const ticketID = newTicketID(now)
        const agent = typeof args.agent === "string" && args.agent.trim() ? args.agent.trim() : DEFAULT_WORKER_AGENT

        let workerSessionID: string
        try {
          workerSessionID = await spawnWorker(ctx, {
            parentSessionID,
            title: `${ticketID} ${title}`,
            assignment: workerAssignment({ ticketID, title, request }),
            agent,
            ...(config.workerModel ? { model: config.workerModel } : {}),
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
        })
        await saveTicket(ctx.storage, ticket)

        return json(`已派单 ${ticketID}「${title}」，worker 会话 ${workerSessionID}。它跑完或要拍板时会回报。`)
      },
    })

    editor.add({
      name: "tickets",
      options: { namespace: "superagent" },
      description: "列出所有任务及其状态。",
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
      options: { namespace: "superagent" },
      description: "查看某个任务的完整信息，包括最近一次汇报全文。",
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
        return json({ ...ticket, state: ticket.state, needs_person: needsPerson(ticket.state) })
      },
    })

    editor.add({
      name: "stop_ticket",
      options: { namespace: "superagent" },
      description: "终止一个任务。worker 会话会被中断。",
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

        // interrupt 对空闲或不存在的会话都返回 false 而不报错，所以结果要如实转述，
        // 不能一律说「已终止」。
        let interrupted = false
        try {
          const result = await ctx.session.interrupt({ sessionID: ticket.workerSessionID as never })
          interrupted = result.interrupted
        } catch {
          // 会话可能已经不在了：工单照样终止。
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
      name: "report",
      options: { namespace: "superagent" },
      description:
        "worker 向 Router 汇报。status 取 progress / question / done / failed。question 和 failed 会立刻叫醒 Router。",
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

        const text = formatReport(next, message, status)
        if (isUrgent(status)) {
          await wake(ctx, ticket.parentSessionID, text)
        } else {
          await notifyQuietly(ctx, ticket.parentSessionID, text)
        }

        return json(`已汇报给 Router（${status}）。`)
      },
    })
  })
}

export default Plugin.define({
  id: "superagent",
  async setup(ctx) {
    const config = readConfig(ctx)

    await registerRouterAgent(ctx)
    await registerTools(ctx, config)

    // 固定 id 的 Router 会话：有就复用，没有就建。用户在会话列表里永远能看到它。
    try {
      await ensureRouter(ctx, { model: config.routerModel })
    } catch (error) {
      console.error(`[superagent] 无法创建 ${ROUTER_TITLE} 会话：`, error)
    }

    return async () => {
      // Registrations are disposed by the host on unload; nothing to release.
    }
  },
})
