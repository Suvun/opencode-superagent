/**
 * 模型失败自动切换的判断逻辑。纯函数：不碰宿主、不碰时钟，时间由调用方传进来。
 *
 * 为什么需要它：宿主遇到连不上、超时、限流这类错误会**无限重试同一个模型**（实测 10 分钟重试到第 27 次，
 * 一直不报失败）。worker、Router、Watchdog 如果都用同一个提供商，它一坏，三者一起卡住，
 * 也就没有人能把「卡住了」告诉用户。
 *
 * 做法：同一个会话在同一个模型上连续失败到门槛次数，就换到候选列表里下一个可用的模型；
 * 坏掉的提供商冷却一段时间，这期间别的会话也直接跳过它。
 */

/** 和宿主的 `Model.Ref` 同形。core 不引宿主类型，所以这里自己写一份。 */
export interface ModelChoice {
  readonly providerID: string
  readonly id: string
  readonly variant?: string
}

/** 宿主重试钩子里带的错误（`SessionError.Error`），只取判断要用的字段。 */
export interface ModelFailure {
  readonly type: string
  readonly status?: number
}

export interface FailoverPolicy {
  /** 同一模型连续失败几次后换。限流例外：第一次就换。 */
  readonly afterAttempts: number
  /** 坏掉的提供商冷却多久（毫秒）。 */
  readonly cooldownMs: number
}

export const DEFAULT_FAILOVER_ATTEMPTS = 2
export const DEFAULT_FAILOVER_COOLDOWN_MINUTES = 10

/** 提供商 → 冷却到什么时候（毫秒时间戳）。 */
export type Cooldowns = ReadonlyMap<string, number>

/**
 * 「这家提供商现在用不了」的错误：连不上、超时、限流、服务端出错。
 *
 * 不算的：鉴权失败（换模型救不了，而且该让人知道）、请求本身有问题（4xx 里除 408/429 之外的），
 * 以及宿主自己不重试的错误——那些根本不会走到重试钩子里。
 */
export function isProviderOutage(error: ModelFailure): boolean {
  if (["provider.transport", "provider.timeout", "provider.quota", "provider.internal"].includes(error.type)) return true
  const status = error.status
  if (typeof status !== "number") return false
  return status === 408 || status === 429 || (status >= 500 && status <= 599)
}

/** 限流 / 额度用完：等也没用，第一次就换。 */
export function isQuota(error: ModelFailure): boolean {
  return error.type === "provider.quota" || error.status === 429
}

const sameModel = (a: ModelChoice, b: ModelChoice): boolean => a.providerID === b.providerID && a.id === b.id

const cooling = (cooldowns: Cooldowns, providerID: string, now: number): boolean => (cooldowns.get(providerID) ?? 0) > now

/**
 * 从候选里挑下一个：按列表顺序，跳过和失败模型同一家的、正在冷却的。
 *
 * 跳过同一家而不只是同一个模型：连不上、限流通常是整家提供商的事，换同一家的另一个模型多半一样。
 * 注意这只按提供商 id 区分：两个 id 不同、但走同一个中转地址的提供商，这里分不出来——
 * 换过去也会失败，再过门槛次数会接着往下换。候选列表里最好放一个走不同线路的。
 */
export function nextModel(
  candidates: readonly ModelChoice[],
  failing: ModelChoice,
  cooldowns: Cooldowns,
  now: number,
): ModelChoice | undefined {
  return candidates.find(
    (candidate) =>
      !sameModel(candidate, failing) &&
      candidate.providerID !== failing.providerID &&
      !cooling(cooldowns, candidate.providerID, now),
  )
}

/** 新会话该用哪个模型：列表里第一个不在冷却的；全在冷却就用第一个（总得有一个）。 */
export function preferredModel(candidates: readonly ModelChoice[], cooldowns: Cooldowns, now: number): ModelChoice | undefined {
  return candidates.find((candidate) => !cooling(cooldowns, candidate.providerID, now)) ?? candidates[0]
}

export type FailoverDecision =
  /** 不归我们管：不是提供商故障，或者还没到门槛。 */
  | { readonly kind: "none" }
  /** 换模型，并让失败的那家冷却到 `coolUntil`。 */
  | { readonly kind: "switch"; readonly to: ModelChoice; readonly cool: string; readonly coolUntil: number }
  /** 候选都用不了：交给宿主照常重试，同时让失败的那家进冷却，新会话别再选它。 */
  | { readonly kind: "exhausted"; readonly cool: string; readonly coolUntil: number }

/** `attempt` 在这里是「这个模型已经连续失败了几次」，不是宿主的尝试序号（换算在 host/failover.ts）。 */
export function decideFailover(
  input: { readonly model: ModelChoice; readonly error: ModelFailure; readonly attempt: number },
  candidates: readonly ModelChoice[],
  cooldowns: Cooldowns,
  policy: FailoverPolicy,
  now: number,
): FailoverDecision {
  if (!isProviderOutage(input.error)) return { kind: "none" }
  const threshold = isQuota(input.error) ? 1 : Math.max(1, policy.afterAttempts)
  if (input.attempt < threshold) return { kind: "none" }
  const coolUntil = now + policy.cooldownMs
  const to = nextModel(candidates, input.model, cooldowns, now)
  if (!to) return { kind: "exhausted", cool: input.model.providerID, coolUntil }
  return { kind: "switch", to, cool: input.model.providerID, coolUntil }
}

/** `"provider/model"` 的字符串或它们的数组 → 去重后的列表。认不出的条目丢掉。 */
export function parseModelList(value: unknown): ModelChoice[] {
  const entries = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]
  const out: ModelChoice[] = []
  for (const entry of entries) {
    if (typeof entry !== "string") continue
    const text = entry.trim()
    const at = text.indexOf("/")
    if (at <= 0 || at === text.length - 1) continue
    const choice = { providerID: text.slice(0, at), id: text.slice(at + 1) }
    if (!out.some((have) => sameModel(have, choice))) out.push(choice)
  }
  return out
}

export const formatModel = (model: ModelChoice): string => `${model.providerID}/${model.id}`
