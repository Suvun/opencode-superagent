/**
 * 进程重启后的工单恢复：worker 会话还在就投一条续跑说明，不在就把工单标失败。
 * 投机工单不续跑，直接丢掉。
 */
import { effectID, newEffect, type Effect } from "../core/effects.js"
import { dropTicket, markFailed, resumeNote } from "../core/tickets.js"
import type { Ctx } from "./sessions.js"
import { settleDropped } from "./speculation.js"
import { openTickets, saveTicket } from "./store.js"

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/** host 在会话不存在时的报错措辞没有公开契约，只能按文本判断，判不出就不当「不存在」。 */
function isNotFound(error: unknown): boolean {
  return /not.?found|no such|missing|does not exist/i.test(describeError(error))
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
): Promise<{ resumed: number; failed: number; dropped: number }> {
  const tickets = (await openTickets(ctx.storage)).filter((ticket) => ticket.state === "open")

  let resumed = 0
  let failedCount = 0
  let dropped = 0

  for (const ticket of tickets) {
    try {
      // 投机工单不续跑：重启后再花钱接着做一件没人要求的事不划算。不管会话在不在，直接丢掉、删工作树。
      if (ticket.speculative) {
        // 宿主没重启、只是插件重新加载的话，worker 可能还在跑：先停掉它。
        await ctx.session.interrupt({ sessionID: ticket.workerSessionID as never }).catch(() => {})
        await settleDropped(ctx, dropTicket(ticket, Date.now(), "进程重启过，投机工单不续跑"))
        dropped += 1
        continue
      }

      let alive = true
      try {
        await ctx.session.get({ sessionID: ticket.workerSessionID as never })
      } catch (error) {
        // 只有「确实不存在」才算工单失败。启动期的瞬时错误（host 忙、代理、网络）
        // 不能把健康工单永久标 failed——failed 之后没有任何逻辑会再救它。
        if (!isNotFound(error)) {
          console.error(`[superagent] 恢复时查不到工单 ${ticket.id} 的会话（非 not-found，跳过）：`, describeError(error))
          continue
        }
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
          id: effectID("resume", ticket.id, now),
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

  return { resumed, failed: failedCount, dropped }
}
