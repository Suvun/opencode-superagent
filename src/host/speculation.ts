/**
 * 投机工单在宿主这一侧的收尾：丢掉（删排队消息、删工作树）、超时预算、被接手后恢复权限。
 *
 * 规则（什么时候丢、什么时候算超时）在 `core/tickets.ts`，这里只做 I/O。
 * 投机的结局大多是「无声丢掉」，所以这里的每一步都不投任何消息给 Router。
 */
import { dropTicket, overBudget } from "../core/tickets.js"
import type { Ticket } from "../core/types.js"
import type { Ctx } from "./sessions.js"
import { WORKER_PERMISSIONS } from "./sessions.js"
import { listEffects, listTickets, removeEffect, saveTicket } from "./store.js"
import { discardWorkspace } from "./workspace.js"

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/**
 * 把一张已经判成 `dropped` 的工单落盘，再收拾它留下的东西。
 *
 * 先落盘：工单一旦是 dropped，之后的汇报、补话都不收，就算下面的清理失败，它也不会再被当成在跑。
 * 清理失败只记日志——不能让工单停在「状态改了一半」的样子，也不能因为删不掉目录就把它改回去。
 * 落盘本身失败就往外抛，什么都没动。
 */
export async function settleDropped(ctx: Ctx, dropped: Ticket): Promise<void> {
  await saveTicket(ctx.storage, dropped)
  // 还在排队的消息（催它汇报的、Watchdog 的提醒）不能再投：投过去会把一个已丢弃的 worker 叫起来接着干。
  try {
    for (const effect of (await listEffects(ctx.storage)).filter((e) => e.ticketID === dropped.id)) {
      await removeEffect(ctx.storage, effect.id).catch((error) => {
        console.error(`[superagent] 丢弃 ${dropped.id} 时没能删掉排队消息 ${effect.id}：`, describe(error))
      })
    }
  } catch (error) {
    console.error(`[superagent] 丢弃 ${dropped.id} 时读不到投递队列：`, describe(error))
  }
  // discardWorkspace 自己吞错并记日志。
  if (dropped.directory) await discardWorkspace(ctx, dropped.directory)
}

/**
 * 超过时间预算的投机工单：中断 worker、丢掉、删工作树。返回丢掉的工单号。
 * 单张出错不影响其余。
 */
export async function dropOverBudget(ctx: Ctx, minutes: number, now: number): Promise<string[]> {
  const dropped: string[] = []
  for (const ticket of await listTickets(ctx.storage)) {
    if (!overBudget(ticket, now, minutes)) continue
    try {
      // 先中断再落盘：反过来的话，落盘之后、中断之前 worker 还能跑一步，那一步的汇报会被拒，白花钱。
      await ctx.session.interrupt({ sessionID: ticket.workerSessionID as never }).catch((error) => {
        // 会话可能已经不在了：工单照样丢。
        console.error(`[superagent] 中断超时的投机工单 ${ticket.id} 失败：`, describe(error))
      })
      await settleDropped(ctx, dropTicket(ticket, now, `超过时间预算（${minutes} 分钟）`))
      dropped.push(ticket.id)
    } catch (error) {
      console.error(`[superagent] 丢弃超时的投机工单 ${ticket.id} 失败：`, describe(error))
    }
  }
  return dropped
}

/**
 * 投机工单被接手后，把 worker 会话的权限换回普通 worker 的（去掉 push / gh 的 deny）。
 * 失败抛给调用方：它要在回复里说明权限可能没恢复。
 */
export async function restoreWorkerPermissions(ctx: Ctx, sessionID: string): Promise<void> {
  await ctx.session.update({ sessionID: sessionID as never, permissions: [...WORKER_PERMISSIONS] as never })
}
