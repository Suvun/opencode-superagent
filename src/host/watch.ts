/**
 * worker 没汇报就停住时的处理。对应文章第 6 节里最小的那一块：不是进程死了，
 * 而是任务没有进展、也没人知道。
 *
 * 这一块不需要模型：宿主在会话「做完模型工作、没有待处理输入、即将空闲」时
 * 会调 `experimental.idle` 钩子，这个时刻本身就是全部信号。规则（催一次、再犯上报）是
 * `core/tickets.ts` 里的纯函数，这里只负责取数和落投递队列。
 * 钩子不来的那几种停法（被中断、模型调用失败）由 `activity.ts` 的状态监听兜。
 */
import { effectID, isDead, newEffect } from "../core/effects.js"
import { reportTarget } from "../core/routing.js"
import { onWorkerIdle } from "../core/tickets.js"
import { enqueue } from "./queue.js"
import type { Ctx } from "./sessions.js"
import { settleDropped } from "./speculation.js"
import { findByWorkerSession, getRouterRecord, listEffects, saveTicket } from "./store.js"

/** 钩子入参里我们用到的部分。`background` 是还在跑的后台工作，每项都带所属会话。 */
export interface IdleInput {
  readonly sessionID: string
  readonly background: ReadonlyArray<{ readonly sessionID: string }>
}

export type IdleOutcome = "not-a-worker" | "busy" | "pending-input" | "ignored" | "nudged" | "escalated" | "dropped"

/** 空闲钩子处理过一个 worker 的这次空闲时通知谁：状态监听（`activity.ts`）靠它避免同一次空闲处理两遍。 */
export interface IdleListener {
  markHandled(sessionID: string): void
}

export async function handleWorkerIdle(ctx: Ctx, input: IdleInput, listener?: IdleListener): Promise<IdleOutcome> {
  // 这个钩子对所有会话都会触发（包括 Router 和用户自己的会话），先认出是不是 worker。
  const ticket = await findByWorkerSession(ctx.storage, input.sessionID)
  if (!ticket) return "not-a-worker"
  // 不管下面判成什么（后台还在跑、有消息在路上、催一次……），这次空闲都归钩子管了：
  // 钩子来过说明是正常收尾，不是被中断或模型失败，状态监听不该再当成「停住了」上报。
  listener?.markHandled(input.sessionID)

  // 它自己起的 shell / 子代理还在跑：跑完会把它叫醒，钩子会再来一次，现在不算停。
  // 子代理留下的后台工作只会叫醒子代理，和这个会话停没停无关，所以只看自己名下的。
  if (input.background.some((job) => job.sessionID === input.sessionID)) return "busy"

  // 还有消息在路上（刚 tell 的补充、重启后的续跑说明、上一次的催问）：
  // 送到之后它会再跑一轮，等那一轮结束再判。
  const effects = await listEffects(ctx.storage)
  if (effects.some((effect) => effect.sessionID === input.sessionID && !isDead(effect))) return "pending-input"

  const now = Date.now()
  const verdict = onWorkerIdle(ticket, now)
  if (verdict.kind === "ignore") return "ignored"
  // 投机工单催过还不汇报：不上报，直接丢掉并删工作树。没有要入队的消息，也就没有要回滚的。
  if (verdict.kind === "drop") {
    await settleDropped(ctx, verdict.ticket)
    return "dropped"
  }

  await saveTicket(ctx.storage, verdict.ticket)
  try {
    await enqueue(
      ctx.storage,
      newEffect({
        id: effectID(verdict.kind, ticket.id, now),
        kind: "wake",
        // 上报给现在的 Router：派单的那个可能已经被换掉了。
        sessionID:
          verdict.kind === "nudge"
            ? ticket.workerSessionID
            : reportTarget(await getRouterRecord(ctx.storage), ticket.parentSessionID),
        text: verdict.text,
        now,
        ticketID: ticket.id,
      }),
    )
  } catch (error) {
    // 消息没进队列就把工单改回去：否则工单停在 attention、计数也加了，却没有任何人被通知。
    await saveTicket(ctx.storage, ticket).catch(() => {})
    throw error
  }
  return verdict.kind === "nudge" ? "nudged" : "escalated"
}

/**
 * 挂上钩子，返回摘除函数。钩子里任何异常都吞掉并记日志：
 * 它跑在宿主的会话收尾路径上，抛出去会影响一个和我们无关的会话。
 */
export async function watchWorkers(ctx: Ctx, listener?: IdleListener): Promise<() => Promise<void>> {
  const registration = await ctx.session.hook("experimental.idle", async (input) => {
    try {
      await handleWorkerIdle(ctx, input as unknown as IdleInput, listener)
    } catch (error) {
      console.error("[superagent] 处理 worker 空闲时出错：", error instanceof Error ? error.message : String(error))
    }
  })
  return () => registration.dispose()
}
