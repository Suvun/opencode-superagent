/**
 * 投递队列：把落盘的 Effect 取出来，真的送进会话。
 *
 * 纯逻辑（到期判断、退避、死亡）在 `core/effects.ts`，这里只负责定时、暂停、
 * 重入保护和「失败也不丢」的收尾。
 */
import { due, failed, isDead, type Effect } from "../core/effects.js"
import type { Ctx } from "./sessions.js"
import { notifyQuietly, wake } from "./sessions.js"
import { isPaused, listEffects, removeEffect, saveEffect, type KV } from "./store.js"

/** 每轮最多投递多少条，避免一次 tick 卡在大量会话上。 */
const BATCH = 8

/** 默认轮询间隔（毫秒）。 */
const DEFAULT_INTERVAL_MS = 2_000

/**
 * 当前正在跑的队列的「提前触发」入口。enqueue 用它把新任务立刻推给下一轮，
 * 不必等满一个 interval。
 */
let kick: (() => void) | undefined

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/** 落盘并尽快触发一次排空。 */
export async function enqueue(kv: KV, effect: Effect): Promise<void> {
  await saveEffect(kv, effect)
  kick?.()
}

/**
 * 起后台循环：默认每 2 秒排空一次，启动时立刻跑一轮。
 * 返回停止函数。
 */
export function startQueue(ctx: Ctx, options?: { readonly intervalMs?: number }): () => void {
  const intervalMs = options?.intervalMs ?? DEFAULT_INTERVAL_MS

  let running = false
  /** 跑的过程中又来了新任务，跑完再补一轮。 */
  let requested = false
  /** 上一轮看到的暂停状态。 */
  let paused = false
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
      paused = await isPaused(ctx.storage)
      if (paused) return

      const now = Date.now()
      const batch = due(await listEffects(ctx.storage), now).slice(0, BATCH)

      for (const effect of batch) {
        try {
          if (effect.kind === "notice") {
            await notifyQuietly(ctx, effect.sessionID, effect.text)
          } else {
            await wake(ctx, effect.sessionID, effect.text)
          }
          await removeEffect(ctx.storage, effect.id)
        } catch (error) {
          const message = describeError(error)
          const next = failed(effect, Date.now(), message)
          await saveEffect(ctx.storage, next)
          if (isDead(next)) {
            // 死掉的投递不删：留在存储里让健康检查看得到。
            console.error(
              `[superagent] 投递失败已达上限，保留待检查：id=${next.id} attempts=${next.attempts} lastError=${next.lastError ?? message}`,
            )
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

  kick = schedule

  const timer = setInterval(() => {
    void runRound()
  }, intervalMs)

  // 启动时立刻跑一次。
  void runRound()

  return () => {
    stopped = true
    if (kick === schedule) kick = undefined
    clearInterval(timer)
  }
}
