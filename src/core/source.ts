/**
 * 事件源领域模型。纯逻辑，没有 I/O，也没有宿主 API。
 *
 * 对应文章第 3 节的最小版本：环境事件（Trigger）进来，先由程序层筛掉明显噪音，
 * 剩下的交给模型判断该不该变成工单。Thread 只用来做去重与归属，暂不做订阅直通。
 */

export type TriggerSource = "http" | "github" | "im" | "manual"

export interface Trigger {
  /** 来源自己的事件 id，用来去重。同一条事件重复投递只算一次。 */
  readonly id: string
  readonly source: TriggerSource
  /** 同一个 PR / 同一个群话题 / 同一封邮件串，是一条会话流。 */
  readonly threadKey: string
  readonly title: string
  readonly body: string
  /** 谁发的，用于准入判断与汇报里署名 */
  readonly from?: string
  readonly at: number
  /** 来源自己给的前置判断：这条是明确的请求，还是已知的噪音。 */
  readonly hint?: "request" | "noise"
}

export type Triage = { readonly accept: true; readonly reason: string } | { readonly accept: false; readonly reason: string }

/** 去重键：同一来源的同一条事件。 */
export function triggerKey(trigger: Pick<Trigger, "source" | "id">): string {
  // 这个键会直接当成持久化的键名和 effect id 用，所以必须是路径安全的可打印串。
  // 用 NUL 当分隔符时，落到文件后端会被 Node 拒绝（路径不能含 NUL）。
  // encodeURIComponent 会把 id 里出现的 "|" 转义成 %7C，分隔符不会和内容撞。
  return `${encodeURIComponent(trigger.source)}|${encodeURIComponent(trigger.id)}`
}

/**
 * 程序层的 fast path：只挡明显不该进模型的，拿不准的一律放行交给模型。
 * 反过来做（只在明确是请求时才放行）会漏掉真正的活。
 */
export function triage(trigger: Trigger): Triage {
  const body = trigger.body.trim()
  if (!body) return { accept: false, reason: "空内容" }
  if (trigger.hint === "noise") return { accept: false, reason: "来源标记为噪音" }
  if (body.length < 8) return { accept: false, reason: "内容过短，不构成请求" }
  return { accept: true, reason: trigger.hint === "request" ? "来源标记为请求" : "交给模型判断" }
}

/** 投给 Router 的正文。Router 看不到来源界面，所以要把出处写清楚。 */
export function formatTrigger(trigger: Trigger): string {
  const from = trigger.from ? `（来自 ${trigger.from}）` : ""
  return [
    `[外部事件｜${trigger.source}｜${trigger.threadKey}] ${trigger.title}${from}`,
    trigger.body,
    "",
    "这不一定是一个任务。值得做就用 superagent_delegate 派单，不值得就用一句话说明为什么跳过，不要勉强派。",
  ].join("\n")
}

/** 32 位 FNV-1a，只用于在缺少 id 时给事件一个稳定的去重键。 */
function fingerprint(text: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(36)
}

const SOURCES: ReadonlyArray<TriggerSource> = ["http", "github", "im", "manual"]

/** 事件正文上限。HTTP 层允许 64KB，但正文要进模型上下文，必须在这里收紧。 */
export const MAX_BODY_CHARS = 4_096

/** 其余字段的长度上限：它们会进存储键、回执和提示词。 */
const MAX_FIELD_CHARS = 200

const clamp = (text: string, max: number = MAX_FIELD_CHARS): string =>
  text.length > max ? text.slice(0, max) : text

export type ParsedTrigger = { readonly ok: true; readonly trigger: Trigger } | { readonly ok: false; readonly error: string }

/**
 * 把外部投进来的 JSON 收成 Trigger。这是唯一的入口，所以校验都在这里，
 * 调用方不用再判断字段类型。
 */
export function parseTrigger(payload: unknown, now: number): ParsedTrigger {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return { ok: false, error: "需要一个 JSON 对象" }
  }
  const raw = payload as Record<string, unknown>

  const body = typeof raw.body === "string" ? raw.body.trim() : ""
  if (!body) return { ok: false, error: "缺少 body" }
  // 超长不当成可截断的正文：截一半的请求会让人以为收到了完整内容。
  if (body.length > MAX_BODY_CHARS) {
    return { ok: false, error: `body 超过 ${MAX_BODY_CHARS} 字符` }
  }

  const source = SOURCES.includes(raw.source as TriggerSource) ? (raw.source as TriggerSource) : "http"
  const id = clamp(
    typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : `${source}:${fingerprint(body)}`,
  )
  const threadKey = clamp(
    typeof raw.thread === "string" && raw.thread.trim() ? raw.thread.trim() : id,
  )
  const title = clamp(
    typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : body.split("\n")[0]!,
    60,
  )
  const from =
    typeof raw.from === "string" && raw.from.trim() ? clamp(raw.from.trim()) : undefined
  const hint = raw.hint === "request" || raw.hint === "noise" ? raw.hint : undefined

  return {
    ok: true,
    trigger: { id, source, threadKey, title, body, at: now, ...(from ? { from } : {}), ...(hint ? { hint } : {}) },
  }
}
