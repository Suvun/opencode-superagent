/**
 * 会话引用在宿主这一侧：按 id 查出会话在哪、叫什么，以及分页读它的内容。
 * 规则和文字在 `core/references.ts`。
 */
import {
  findSessionRefs,
  type SessionPage,
  type SessionReference,
} from "../core/references.js"
import { summarizeMessage } from "./activity.js"
import type { Ctx } from "./sessions.js"

/** 查一个会话。不存在（或宿主报错）返回 undefined：引用写错了不该让整次派单失败。 */
export async function resolveSessionRef(ctx: Ctx, id: string): Promise<SessionReference | undefined> {
  try {
    const session = (await ctx.session.get({ sessionID: id as never })) as {
      title?: unknown
      location?: { directory?: unknown }
    }
    const directory = session.location?.directory
    return {
      id,
      title: typeof session.title === "string" ? session.title : "",
      ...(typeof directory === "string" && directory ? { directory } : {}),
    }
  } catch {
    return undefined
  }
}

/** 认出一段话里的引用并逐个查出来。查不到的 id 单独列出，调用方要告诉模型。 */
export async function resolveSessionRefs(
  ctx: Ctx,
  text: string,
): Promise<{ resolved: SessionReference[]; missing: string[] }> {
  const resolved: SessionReference[] = []
  const missing: string[] = []
  for (const id of findSessionRefs(text)) {
    const ref = await resolveSessionRef(ctx, id)
    if (ref) resolved.push(ref)
    else missing.push(id)
  }
  return { resolved, missing }
}

export const DEFAULT_PAGE = 12
export const MAX_PAGE = 40
export const DEFAULT_CHARS = 1_500
export const MAX_CHARS = 8_000

/** 一个会话有多少条消息。 */
export async function countMessages(ctx: Ctx, id: string): Promise<number> {
  const messages = await ctx.session.context({ sessionID: id as never })
  return Array.isArray(messages) ? messages.length : 0
}

/**
 * 读一页。每条消息压成一行并截到 `chars` 字：一段聊天记录里真正有用的是谁说了什么，
 * 工具调用的原始输出、推理过程都不带（`summarizeMessage` 已经是这么处理的）。
 */
export async function readSessionPage(
  ctx: Ctx,
  id: string,
  options: { offset?: number; limit?: number; chars?: number } = {},
): Promise<SessionPage> {
  const raw = await ctx.session.context({ sessionID: id as never })
  const messages: unknown[] = Array.isArray(raw) ? raw : []
  const offset = Math.min(Math.max(0, Math.floor(options.offset ?? 0)), messages.length)
  const limit = Math.min(MAX_PAGE, Math.max(1, Math.floor(options.limit ?? DEFAULT_PAGE)))
  const chars = Math.min(MAX_CHARS, Math.max(100, Math.floor(options.chars ?? DEFAULT_CHARS)))
  return {
    total: messages.length,
    offset,
    lines: messages.slice(offset, offset + limit).map((message) => {
      const line = summarizeMessage(message, chars)
      return { role: line.role, text: line.text, truncated: line.truncated }
    }),
  }
}
