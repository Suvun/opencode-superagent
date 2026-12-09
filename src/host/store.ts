/**
 * Ticket persistence. The only place that knows the storage key layout.
 */
import { isTerminal, type Ticket } from "../core/types.js"

/**
 * The narrow slice of `ctx.storage` we use. Typed structurally so core logic
 * and tests never depend on the plugin context type.
 */
export interface TicketStorage {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  scan(options: { prefix: string }): Promise<{ entries: readonly { key: string; value: unknown }[] }>
}

const PREFIX = "ticket/"

const keyOf = (id: string) => `${PREFIX}${id}`

function isTicket(value: unknown): value is Ticket {
  if (typeof value !== "object" || value === null) return false
  const v = value as Record<string, unknown>
  return typeof v.id === "string" && typeof v.state === "string" && typeof v.workerSessionID === "string"
}

export async function saveTicket(storage: TicketStorage, ticket: Ticket): Promise<void> {
  // The stored shape is plain JSON; the cast only satisfies the storage's Json type.
  await storage.set(keyOf(ticket.id), ticket as never)
}

export async function getTicket(storage: TicketStorage, id: string): Promise<Ticket | undefined> {
  const value = await storage.get(keyOf(id))
  return isTicket(value) ? value : undefined
}

export async function listTickets(storage: TicketStorage): Promise<Ticket[]> {
  const page = await storage.scan({ prefix: PREFIX })
  const tickets: Ticket[] = []
  for (const entry of page.entries) {
    if (isTicket(entry.value)) tickets.push(entry.value)
  }
  return tickets.sort((a, b) => b.createdAt - a.createdAt)
}

export async function openTickets(storage: TicketStorage): Promise<Ticket[]> {
  return (await listTickets(storage)).filter((t) => !isTerminal(t.state))
}

export async function findByWorkerSession(
  storage: TicketStorage,
  workerSessionID: string,
): Promise<Ticket | undefined> {
  const tickets = await listTickets(storage)
  return tickets.find((t) => t.workerSessionID === workerSessionID)
}
