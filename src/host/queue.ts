/**
 * 投递队列：把落盘的 Effect 取出来，真的送进会话。
 *
 * 纯逻辑（到期判断、退避、死亡）在 `core/effects.ts`，这里只负责定时、暂停、
 * 重入保护和「失败也不丢」的收尾。
 */
import { due, failed, isDead, type Effect } from "../core/effects.js"
import { clearDeliveryFailure, markUndelivered } from "../core/tickets.js"
import type { Ctx } from "./sessions.js"
import { notifyQuietly, wake } from "./sessions.js"
import { getTicket, isPaused, listEffects, removeEffect, saveEffect, saveTicket, type KV } from "./store.js"

/** 每轮最多投递多少条，避免一次 tick 卡在大量会话上。 */
const BATCH = 8

/** 默认轮询间隔（毫秒）。 */
const DEFAULT_INTERVAL_MS = 2_000

/**
 * 当前正在跑的队列的「提前触发」入口。enqueue 用它把新任务立刻推给下一轮，
 * 不必等满一个 interval。
 */
const kicks = new WeakMap<object, () => void>()

/**
 * 全局队列的提前触发入口。全局只有一个队列（当家的实例起的，见 host/global.ts），
 * 而别的项目的实例排队时手上的存储对象不是同一个，按存储对象找不到它。
 */
let globalKick: (() => void) | undefined

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * 落盘并尽快触发一次排空。
 * 注意：队列没启动时 `kick` 为空，这里只会落盘、不会投递，等 `startQueue` 起来才发。
 */
export async function enqueue(kv: KV, effect: Effect): Promise<void> {
  await saveEffect(kv, effect)
  ;(kicks.get(kv) ?? globalKick)?.()
}

/**
 * 起后台循环：默认每 2 秒排空一次，启动时立刻跑一轮。
 * 返回停止函数。
 */
export function startQueue(ctx: Ctx, options?: { readonly intervalMs?: number; readonly global?: boolean }): () => void {
  const intervalMs = options?.intervalMs ?? DEFAULT_INTERVAL_MS

  let running = false
  /** 跑的过程中又来了新任务，跑完再补一轮。 */
  let requested = false
  let scheduled = false
  let stopped = false

  const runRound = async (): Promise<void> => {
    if (stopped) return
    // 重入保护：上一轮没跑完就只记下这次请求，等它跑完再来一轮。
    if (running) {
      requested = true
      return
    }
    running = true
    try {
      do {
        requested = false
        await drain()
      } while (requested && !stopped)
    } finally {
      running = false
    }
  }

  const drain = async (): Promise<void> => {
    try {
      if (await isPaused(ctx.storage)) return

      const now = Date.now()
      const batch = due(await listEffects(ctx.storage), now).slice(0, BATCH)

      for (const effect of batch) {
        try {
          if (effect.kind === "notice") {
            await notifyQuietly(ctx, effect.sessionID, effect.text)
          } else {
            await wake(ctx, effect.sessionID, effect.text, effect.delivery ?? "queue")
          }
        } catch (error) {
          const message = describeError(error)
          const next = failed(effect, Date.now(), message)
          await saveEffect(ctx.storage, next)
          if (isDead(next)) {
            // 死掉的投递不删：留在存储里让健康检查看得到，也能手动重发。
            console.error(
              `[superagent] 投递失败已达上限，保留待检查：id=${next.id} attempts=${next.attempts} lastError=${next.lastError ?? message}`,
            )
            // 工单不能看起来一切正常：有消息没送到，得有个人知道。
            // 已经结束的工单也要标——「已完成」那条汇报没送到 Router，是最不该无声的一种。
            if (next.ticketID) {
              const ticket = await getTicket(ctx.storage, next.ticketID)
              if (ticket) {
                await saveTicket(
                  ctx.storage,
                  markUndelivered(ticket, Date.now(), {
                    effectID: next.id,
                    error: `${next.attempts} 次尝试后放弃投递（${next.lastError ?? "未知错误"}）。用 superagent_retry_dead 重发。`,
                  }),
                )
              }
            }
          }
          continue
        }

        // 投递已经生效，删除失败只能记日志：算成投递失败会重复投一次。
        try {
          await removeEffect(ctx.storage, effect.id)
        } catch (error) {
          console.error(`[superagent] 投递已生效但记录没删掉，可能重复一次：id=${effect.id}`, describeError(error))
        }

        // 这条之前被放弃过、现在重发成功了：把工单上的「没送到」标记清掉。
        // 不能拿 attempts 判断是不是重发的——复活时次数已经清零。
        if (effect.ticketID) {
          try {
            const ticket = await getTicket(ctx.storage, effect.ticketID)
            if (ticket) {
              const cleared = clearDeliveryFailure(ticket, effect.id)
              if (cleared !== ticket) await saveTicket(ctx.storage, cleared)
            }
          } catch (error) {
            console.error(`[superagent] 清除投递失败标记时出错：id=${effect.id}`, describeError(error))
          }
        }
      }
    } catch (error) {
      // 最外层兜底：任何异常都不能从定时器里抛出去。
      console.error("[superagent] 队列排空异常：", describeError(error))
    }
  }

  /** 尽快跑一轮：合并同一帧里的多次触发。 */
  const schedule = (): void => {
    if (stopped || scheduled) return
    scheduled = true
    setTimeout(() => {
      scheduled = false
      void runRound()
    }, 0)
  }

  kicks.set(ctx.storage, schedule)
  if (options?.global) globalKick = schedule

  const timer = setInterval(() => {
    void runRound()
  }, intervalMs)

  // 启动时立刻跑一次。
  void runRound()

  return () => {
    stopped = true
    if (kicks.get(ctx.storage) === schedule) kicks.delete(ctx.storage)
    if (globalKick === schedule) globalKick = undefined
    clearInterval(timer)
  }
}
