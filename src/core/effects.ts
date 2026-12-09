/**
 * Durable delivery queue primitives. Pure: no timers, no I/O, so the retry and
 * ordering rules are testable without a host.
 *
 * Mirrors DSH's `Effects` in shape: an enqueue happens inside a command, the
 * work runs after it commits, failures back off, and a dead effect stays visible
 * instead of disappearing.
 */

export type EffectKind =
  /** Wake a session (Router gets a report, worker gets an assignment). */
  | "wake"
  /** Inject without waking. */
  | "notice"

export interface Effect {
  readonly id: string
  readonly kind: EffectKind
  /** Session the message is delivered to. */
  readonly sessionID: string
  readonly text: string
  readonly ticketID?: string
  readonly createdAt: number
  readonly attempts: number
  /** Earliest time this may run. */
  readonly nextAt: number
  readonly lastError?: string
}

export const MAX_ATTEMPTS = 5
export const BASE_DELAY_MS = 2_000
export const MAX_DELAY_MS = 60_000

/** 2s, 4s, 8s, 16s, capped at 60s. */
export function backoff(attempts: number): number {
  const exponent = Math.max(0, attempts - 1)
  return Math.min(BASE_DELAY_MS * 2 ** exponent, MAX_DELAY_MS)
}

export interface NewEffect {
  readonly id: string
  readonly kind: EffectKind
  readonly sessionID: string
  readonly text: string
  readonly now: number
  readonly ticketID?: string
}

export function newEffect(input: NewEffect): Effect {
  return {
    id: input.id,
    kind: input.kind,
    sessionID: input.sessionID,
    text: input.text,
    ...(input.ticketID ? { ticketID: input.ticketID } : {}),
    createdAt: input.now,
    attempts: 0,
    nextAt: input.now,
  }
}

export function isDead(effect: Effect): boolean {
  return effect.attempts >= MAX_ATTEMPTS
}

/** Effects that may run now, oldest first. Dead ones are never returned. */
export function due(effects: readonly Effect[], now: number): Effect[] {
  return effects
    .filter((effect) => !isDead(effect) && effect.nextAt <= now)
    .sort((a, b) => a.nextAt - b.nextAt || a.createdAt - b.createdAt)
}

export function failed(effect: Effect, now: number, error: string): Effect {
  const attempts = effect.attempts + 1
  return { ...effect, attempts, nextAt: now + backoff(attempts), lastError: error }
}

/** Put a dead effect back in the queue with a clean attempt count. */
export function revive(effect: Effect, now: number): Effect {
  return { ...effect, attempts: 0, nextAt: now, lastError: undefined }
}

/** Queue depth by state, for the health tool. */
export interface QueueStats {
  readonly pending: number
  readonly dead: number
  readonly nextAt?: number
}

export function stats(effects: readonly Effect[]): QueueStats {
  const dead = effects.filter(isDead)
  const live = effects.filter((effect) => !isDead(effect))
  const next = live.map((effect) => effect.nextAt).sort((a, b) => a - b)[0]
  return { pending: live.length, dead: dead.length, ...(next === undefined ? {} : { nextAt: next }) }
}

/** Same ticket + same text + same kind is one delivery, whatever the retries. */
export function deliveryKey(kind: EffectKind, sessionID: string, text: string): string {
  return `${kind}\u0000${sessionID}\u0000${text}`
}

export function hasEquivalent(
  effects: readonly Effect[],
  kind: EffectKind,
  sessionID: string,
  text: string,
): boolean {
  const key = deliveryKey(kind, sessionID, text)
  return effects.some((effect) => deliveryKey(effect.kind, effect.sessionID, effect.text) === key)
}
