/**
 * 事件准入：把外部事件（Trigger）变成一条投给 Router 的唤醒，或者明确记下「没进」。
 *
 * 顺序是固定的：先去重（同一来源的同一条事件只算一次），再过程序层的 fast path，
 * 无论结果如何都留一条回执，最后才落投递队列。回执既是去重依据，也是面板上的近期流量。
 */
import { newEffect } from "../core/effects.js"
import { formatTrigger, triage, triggerKey, type IntakePolicy, type Trigger } from "../core/source.js"
import { enqueue } from "./queue.js"
import type { Ctx } from "./sessions.js"
import {
  hasReceipt,
  pruneReceipts,
  removeReceipt,
  removeTrigger,
  saveReceipt,
  saveTrigger,
  ticketsOnThread,
} from "./store.js"

export interface IntakeResult {
  readonly status: "duplicate" | "filtered" | "accepted"
  readonly reason: string
}

/** 投给 Router 的正文怎么写：和准入无关，所以不放进 `IntakePolicy`。 */
export interface IntakeFormat {
  /** 投机执行开着：事件正文结尾多一句怎么用 speculative 派单。 */
  readonly speculation?: boolean
}

/** 同一进程内正在处理的事件键，用来挡并发重复投递。 */
const inFlight = new Set<string>()

/** 回执保留窗口：7 天。比这更早的事件不会重复投递，也没必要占着存储。 */
export const RECEIPT_TTL_MS = 7 * 24 * 60 * 60 * 1000

/**
 * 收掉过期回执。纯粹是清理，任何失败都不能让一次正常的准入失败。
 */
async function pruneQuietly(ctx: Ctx, trigger: Trigger): Promise<void> {
  try {
    await pruneReceipts(ctx.storage, trigger.at - RECEIPT_TTL_MS)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`[superagent] 旧事件回执清理失败，已忽略：${message}`)
  }
}

/**
 * 一条事件的完整准入流程。`routerSessionID` 是投递目标。
 *
 * `enqueue` 抛错会往外抛：投递没落盘就不能让调用方以为收下了。
 */
export async function intake(
  ctx: Ctx,
  trigger: Trigger,
  routerSessionID: string,
  policy: IntakePolicy = {},
  format: IntakeFormat = {},
): Promise<IntakeResult> {
  const key = triggerKey(trigger)

  // 0. 「先查后写」不是原子的：同一进程里两个并发请求会都查不到回执，各自投一次。
  //    用一个在途集合挡住，跨进程的并发仍然可能出现，那是本地入口可接受的取舍
  //    （重复投递的代价小于丢事件）。
  if (inFlight.has(key)) return { status: "duplicate", reason: "同一条事件正在处理中" }
  inFlight.add(key)

  try {
    return await accept(ctx, trigger, routerSessionID, key, policy, format)
  } finally {
    inFlight.delete(key)
  }
}

async function accept(
  ctx: Ctx,
  trigger: Trigger,
  routerSessionID: string,
  key: string,
  policy: IntakePolicy,
  format: IntakeFormat,
): Promise<IntakeResult> {
  // 1. 同一条事件已经处理过：什么都不写，但照样顺手清理过期回执。
  if (await hasReceipt(ctx.storage, key)) {
    await pruneQuietly(ctx, trigger)
    return { status: "duplicate", reason: "同一条事件已经处理过" }
  }

  // 2. 程序层判断：按来源和发件人，不看内容像不像请求。
  const verdict = triage(trigger, policy)

  // 3. 接受与否都留回执，去重靠它。
  await saveReceipt(ctx.storage, {
    key,
    title: trigger.title,
    source: trigger.source,
    threadKey: trigger.threadKey,
    at: trigger.at,
    accepted: verdict.accept,
    reason: verdict.reason,
  })

  if (!verdict.accept) {
    // 被过滤的事件也写了回执，同样要参与清理，否则这类回执永远不删。
    await pruneQuietly(ctx, trigger)
    return { status: "filtered", reason: verdict.reason }
  }

  // 4. 留原文 + 落投递队列。这里抛错要往外抛，别静默成功。
  //    但回执已经写了：不撤掉的话这条事件会被判成「重复」，永久丢失。
  try {
    // 原文先落盘：Router 派单时只传事件编号，worker 拿到的是这里存的原话，不是转述。
    await saveTrigger(ctx.storage, key, trigger)
    // 同一条会话流上已有的工单内联给 Router，它不用凭记忆对号。
    const related = (await ticketsOnThread(ctx.storage, trigger.source, trigger.threadKey)).map((t) => ({
      id: t.id,
      title: t.title,
      state: t.state,
    }))
    await enqueue(
      ctx.storage,
      newEffect({
        id: `trigger-${key}-${trigger.at}`,
        kind: "wake",
        sessionID: routerSessionID,
        text: formatTrigger(trigger, { key, tickets: related, ...(format.speculation ? { speculation: true } : {}) }),
        now: Date.now(),
      }),
    )
  } catch (error) {
    await removeReceipt(ctx.storage, key).catch(() => {})
    await removeTrigger(ctx.storage, key).catch(() => {})
    throw error
  }

  // 5. 收尾顺手清理过期回执，失败忽略。
  await pruneQuietly(ctx, trigger)

  return { status: "accepted", reason: verdict.reason }
}
