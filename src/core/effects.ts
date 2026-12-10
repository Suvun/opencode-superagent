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

/**
 * 目标会话正在跑的时候，这条消息什么时候送到：
 * - `steer`：它当前这一步结束后就到，不用等整个回合跑完；
 * - `queue`：等它空闲了才到。
 * 会话本来就空闲时两者没有区别。
 */
export type EffectDelivery = "steer" | "queue"

export interface Effect {
  readonly id: string
  readonly kind: EffectKind
  /** Session the message is delivered to. */
  readonly sessionID: string
  readonly text: string
  readonly ticketID?: string
  /** 只对 `wake` 有意义；缺省按 `queue`，旧记录里没有这个字段。 */
  readonly delivery?: EffectDelivery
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
  readonly delivery?: EffectDelivery
}

let sequence = 0

/**
 * 给一条投递起 id。只用「前缀 + 毫秒时间戳」不够：同一毫秒里对同一张工单入队两条
 * （比如连着两次汇报），id 相同，后一条会在存储里盖掉前一条；队列投完前一条再按 id 删，
 * 删掉的其实是后一条——两条里丢一条，没有任何报错。所以再补一个进程内递增的序号。
 * 重启后序号归零不要紧，时间戳已经不同了。
 */
export function effectID(prefix: string, scope: string, now: number): string {
  sequence = (sequence + 1) % 1_000_000
  return `${prefix}-${scope}-${now}-${sequence.toString(36)}`
}

export function newEffect(input: NewEffect): Effect {
  return {
    id: input.id,
    kind: input.kind,
    sessionID: input.sessionID,
    text: input.text,
    ...(input.ticketID ? { ticketID: input.ticketID } : {}),
    ...(input.delivery ? { delivery: input.delivery } : {}),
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
