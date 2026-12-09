/**
 * Persistence. The only place that knows the storage key layout.
 */
import type { Effect } from "../core/effects.js"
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
const EFFECT_PREFIX = "effect/"
const PAUSED_KEY = "state/paused"

const ticketKey = (id: string) => `${TICKET_PREFIX}${id}`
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

/* state */

export async function isPaused(kv: KV): Promise<boolean> {
  return (await kv.get(PAUSED_KEY)) === true
}

export async function setPaused(kv: KV, paused: boolean): Promise<void> {
  await kv.set(PAUSED_KEY, paused as never)
}
