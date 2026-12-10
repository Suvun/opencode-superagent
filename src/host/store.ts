/**
 * Persistence. The only place that knows the storage key layout.
 */
import type { Effect } from "../core/effects.js"
import type { RouterRecord } from "../core/routing.js"
import type { Trigger } from "../core/source.js"
import type { Reported } from "../core/watchdog.js"
import { isTerminal, type Ticket } from "../core/types.js"

/**
 * The narrow slice of `ctx.storage` we use. Typed structurally so core logic
 * and tests never depend on the plugin context type.
 */
export interface KV {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  remove(key: string): Promise<void>
  scan(options: { prefix: string }): Promise<{ entries: readonly { key: string; value: unknown }[] }>
}

const TICKET_PREFIX = "ticket/"
const RECEIPT_PREFIX = "receipt/"
const TRIGGER_PREFIX = "trigger/"
const EFFECT_PREFIX = "effect/"
const PAUSED_KEY = "state/paused"
const ROUTER_KEY = "state/router"

const ticketKey = (id: string) => `${TICKET_PREFIX}${id}`
const receiptKey = (key: string) => `${RECEIPT_PREFIX}${key}`
const triggerRecordKey = (key: string) => `${TRIGGER_PREFIX}${key}`
const effectKey = (id: string) => `${EFFECT_PREFIX}${id}`

function isTicket(value: unknown): value is Ticket {
  if (typeof value !== "object" || value === null) return false
  const v = value as Record<string, unknown>
  return typeof v.id === "string" && typeof v.state === "string" && typeof v.workerSessionID === "string"
}

function isEffect(value: unknown): value is Effect {
  if (typeof value !== "object" || value === null) return false
  const v = value as Record<string, unknown>
  return typeof v.id === "string" && typeof v.kind === "string" && typeof v.sessionID === "string"
}

async function scanAll<T>(kv: KV, prefix: string, guard: (value: unknown) => value is T): Promise<T[]> {
  const page = await kv.scan({ prefix })
  const out: T[] = []
  for (const entry of page.entries) {
    if (guard(entry.value)) out.push(entry.value)
  }
  return out
}

/* tickets */

export async function saveTicket(kv: KV, ticket: Ticket): Promise<void> {
  // The stored shape is plain JSON; the cast only satisfies the storage's Json type.
  await kv.set(ticketKey(ticket.id), ticket as never)
}

export async function getTicket(kv: KV, id: string): Promise<Ticket | undefined> {
  const value = await kv.get(ticketKey(id))
  return isTicket(value) ? value : undefined
}

export async function listTickets(kv: KV): Promise<Ticket[]> {
  const tickets = await scanAll(kv, TICKET_PREFIX, isTicket)
  return tickets.sort((a, b) => b.createdAt - a.createdAt)
}

export async function openTickets(kv: KV): Promise<Ticket[]> {
  return (await listTickets(kv)).filter((t) => !isTerminal(t.state))
}

export async function findByWorkerSession(kv: KV, workerSessionID: string): Promise<Ticket | undefined> {
  const tickets = await listTickets(kv)
  return tickets.find((t) => t.workerSessionID === workerSessionID)
}

/** 来自同一条会话流的工单，新的在前。 */
export async function ticketsOnThread(kv: KV, source: string, threadKey: string): Promise<Ticket[]> {
  const tickets = await listTickets(kv)
  return tickets.filter((t) => t.origin?.source === source && t.origin.threadKey === threadKey)
}

/* effects */

export async function saveEffect(kv: KV, effect: Effect): Promise<void> {
  await kv.set(effectKey(effect.id), effect as never)
}

export async function removeEffect(kv: KV, id: string): Promise<void> {
  await kv.remove(effectKey(id))
}

export async function listEffects(kv: KV): Promise<Effect[]> {
  return scanAll(kv, EFFECT_PREFIX, isEffect)
}

/* trigger receipts: 去重 + 面板上的近期流量 */

export interface TriggerReceipt {
  readonly key: string
  readonly title: string
  readonly source: string
  readonly threadKey: string
  readonly at: number
  readonly accepted: boolean
  readonly reason: string
  /**
   * 观察模式下 Router 想对这条事件投机、系统没有执行：记下它什么时候、为什么想动手，
   * 让人先看它会在什么时候出手，再决定要不要放开。
   */
  readonly wouldSpeculate?: { readonly at: number; readonly reason: string }
}

function isReceipt(value: unknown): value is TriggerReceipt {
  if (typeof value !== "object" || value === null) return false
  const v = value as Record<string, unknown>
  return typeof v.key === "string" && typeof v.accepted === "boolean"
}

export async function hasReceipt(kv: KV, key: string): Promise<boolean> {
  // 不假设「不存在」一定返回 undefined（其它读取点都走类型守卫），
  // 否则后端返回 null 时所有事件会被判成 duplicate，入口静默失效。
  return isReceipt(await kv.get(receiptKey(key)))
}

export async function removeReceipt(kv: KV, key: string): Promise<void> {
  await kv.remove(receiptKey(key))
}

export async function saveReceipt(kv: KV, receipt: TriggerReceipt): Promise<void> {
  await kv.set(receiptKey(receipt.key), receipt as never)
}

/** 最近的事件回执，新的在前。保留窗口由调用方决定。 */
/**
 * 在一条事件的回执上记一笔「本会提前做」。回执不在了（过了保留期）返回 false。
 * 同一条事件被记多次只留最后一次：它说明的是「这条事件 Router 会动手」，不是动手了几次。
 */
export async function markWouldSpeculate(kv: KV, key: string, record: { at: number; reason: string }): Promise<boolean> {
  const value = await kv.get(receiptKey(key))
  if (!isReceipt(value)) return false
  await kv.set(receiptKey(key), { ...value, wouldSpeculate: { at: record.at, reason: record.reason } } as never)
  return true
}

export async function listReceipts(kv: KV): Promise<TriggerReceipt[]> {
  const receipts = await scanAll(kv, RECEIPT_PREFIX, isReceipt)
  return receipts.sort((a, b) => b.at - a.at)
}

export async function pruneReceipts(kv: KV, olderThan: number): Promise<number> {
  const stale = (await listReceipts(kv)).filter((r) => r.at < olderThan)
  for (const receipt of stale) {
    await kv.remove(receiptKey(receipt.key))
    // 原文和回执同生共死：回执没了，这条事件也就不可能再被派单引用。
    await kv.remove(triggerRecordKey(receipt.key))
  }
  return stale.length
}

/* trigger originals: 派单时原样交给 worker 的事件原文 */

function isTrigger(value: unknown): value is Trigger {
  if (typeof value !== "object" || value === null) return false
  const v = value as Record<string, unknown>
  return typeof v.id === "string" && typeof v.source === "string" && typeof v.body === "string"
}

/** 只存通过准入的事件。键和回执用同一个去重键。 */
export async function saveTrigger(kv: KV, key: string, trigger: Trigger): Promise<void> {
  await kv.set(triggerRecordKey(key), trigger as never)
}

export async function getTrigger(kv: KV, key: string): Promise<Trigger | undefined> {
  const value = await kv.get(triggerRecordKey(key))
  return isTrigger(value) ? value : undefined
}

export async function removeTrigger(kv: KV, key: string): Promise<void> {
  await kv.remove(triggerRecordKey(key))
}

/* state */

export async function isPaused(kv: KV): Promise<boolean> {
  return (await kv.get(PAUSED_KEY)) === true
}

export async function setPaused(kv: KV, paused: boolean): Promise<void> {
  await kv.set(PAUSED_KEY, paused as never)
}

/* router: 现在谁是 Router，以及换下来过哪些 */

function isRouterRecord(value: unknown): value is RouterRecord {
  if (typeof value !== "object" || value === null) return false
  const v = value as Record<string, unknown>
  return (
    typeof v.current === "string" &&
    v.current !== "" &&
    Array.isArray(v.retired) &&
    v.retired.every((id) => typeof id === "string")
  )
}

export async function getRouterRecord(kv: KV): Promise<RouterRecord | undefined> {
  const value = await kv.get(ROUTER_KEY)
  return isRouterRecord(value) ? value : undefined
}

export async function saveRouterRecord(kv: KV, record: RouterRecord): Promise<void> {
  await kv.set(ROUTER_KEY, record as never)
}

/* watchdog: Watchdog 会话是哪个，以及哪些信号什么时候报过 */

export interface WatchdogRecord {
  /** 宿主生成的会话 id。第一次有信号要报时才建，所以可以没有。 */
  readonly sessionID?: string
  /** 信号指纹 → 上次上报的时间和报过的次数，用来做冷却。 */
  readonly reported: Reported
}

const WATCHDOG_KEY = "state/watchdog"

export async function getWatchdogRecord(kv: KV): Promise<WatchdogRecord> {
  const value = await kv.get(WATCHDOG_KEY)
  if (typeof value !== "object" || value === null) return { reported: {} }
  const v = value as Record<string, unknown>
  const reported: Record<string, { at: number; times: number }> = {}
  if (typeof v.reported === "object" && v.reported !== null) {
    for (const [key, entry] of Object.entries(v.reported as Record<string, unknown>)) {
      const e = entry as { at?: unknown; times?: unknown } | null
      if (e && typeof e.at === "number" && typeof e.times === "number") reported[key] = { at: e.at, times: e.times }
    }
  }
  return typeof v.sessionID === "string" && v.sessionID !== "" ? { sessionID: v.sessionID, reported } : { reported }
}

export async function saveWatchdogRecord(kv: KV, record: WatchdogRecord): Promise<void> {
  await kv.set(WATCHDOG_KEY, record as never)
}

/** 这个会话是不是现在的 Watchdog。 */
export async function isWatchdogSession(kv: KV, sessionID: string): Promise<boolean> {
  return (await getWatchdogRecord(kv)).sessionID === sessionID
}

/* permissions: 某个会话的权限规则是按哪一版写上去的 */

const permissionsKey = (sessionID: string) => `state/permissions/${sessionID}`

export async function getPermissionsVersion(kv: KV, sessionID: string): Promise<number | undefined> {
  const value = await kv.get(permissionsKey(sessionID))
  return typeof value === "number" ? value : undefined
}

export async function savePermissionsVersion(kv: KV, sessionID: string, version: number): Promise<void> {
  await kv.set(permissionsKey(sessionID), version as never)
}
