/**
 * 进程重启后的工单恢复：worker 会话还在就投一条续跑说明，不在就把工单标失败。
 */
import { newEffect, type Effect } from "../core/effects.js"
import { markFailed, resumeNote } from "../core/tickets.js"
import type { Ctx } from "./sessions.js"
import { openTickets, saveTicket } from "./store.js"

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * 逐个检查未结束工单的 worker 会话。
 * 单个工单出错不影响其余，最后返回续跑与失败的计数。
 *
 * 只恢复 `open` 的工单：`attention` 表示在等人拍板，重启后自动唤醒等于替人做了决定。
 */
export async function recoverTickets(
  ctx: Ctx,
  enqueue: (effect: Effect) => Promise<void>,
): Promise<{ resumed: number; failed: number }> {
  const tickets = (await openTickets(ctx.storage)).filter((ticket) => ticket.state === "open")

  let resumed = 0
  let failedCount = 0

  for (const ticket of tickets) {
    try {
      let alive = true
      try {
        await ctx.session.get({ sessionID: ticket.workerSessionID as never })
      } catch {
        alive = false
      }

      if (!alive) {
        const now = Date.now()
        await saveTicket(ctx.storage, markFailed(ticket, now, "worker 会话已不存在"))
        failedCount += 1
        continue
      }

      const now = Date.now()
      await enqueue(
        newEffect({
          id: `resume-${ticket.id}-${now}`,
          kind: "wake",
          sessionID: ticket.workerSessionID,
          text: resumeNote(ticket),
          now,
          ticketID: ticket.id,
        }),
      )
      resumed += 1
    } catch (error) {
      // 单个工单失败就跳过，别中断整轮恢复。
      console.error(`[superagent] 恢复工单 ${ticket.id} 失败：`, describeError(error))
    }
  }

  return { resumed, failed: failedCount }
}
