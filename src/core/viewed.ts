/**
 * Router 派出去的 worker 会话不该在桌面端留「未读」蓝点。
 *
 * 宿主判断未读的方式：会话最近一次变空闲的时间（`time.idle`）晚于最近一次被看过的时间（`time.viewed`）。
 * 用户只和 Router 说话，worker 的结果由 Router 转述，worker 会话本身没人需要去点开，蓝点只是噪音。
 *
 * 服务端插件没有「标为已读」的接口（插件的 session 接口里没有 `view`），桌面端插件的 `ctx.client` 有。
 * 所以分两半：服务端建 worker 时在会话 metadata 里打标记，桌面端看到带标记的会话变空闲就标已读。
 * 这里是两边共用的那一点约定，不碰宿主。
 */

/** 写在会话 metadata 里的键。 */
export const WORKER_METADATA_KEY = "superagent"

export interface WorkerTag {
  readonly role: "worker"
  readonly ticket: string
}

/** 建 worker 会话时放进 `metadata` 的内容。 */
export function workerMetadata(ticketID: string): { readonly [WORKER_METADATA_KEY]: WorkerTag } {
  return { [WORKER_METADATA_KEY]: { role: "worker", ticket: ticketID } }
}

export function isWorkerSession(metadata: unknown): boolean {
  if (typeof metadata !== "object" || metadata === null) return false
  const tag = (metadata as Record<string, unknown>)[WORKER_METADATA_KEY]
  return typeof tag === "object" && tag !== null && (tag as { role?: unknown }).role === "worker"
}

/**
 * 这个会话要不要标已读；要的话返回该交给宿主的空闲水位（`time.idle`）。
 * 宿主只把「不晚于这个水位」的空闲算作看过，之后再变空闲又会是未读，所以每次空闲都要标一次。
 */
export function unreadWorkerIdle(session: {
  readonly metadata?: unknown
  readonly time?: { readonly idle?: number; readonly viewed?: number }
}): number | undefined {
  if (!isWorkerSession(session.metadata)) return undefined
  const idle = session.time?.idle
  if (typeof idle !== "number") return undefined
  const viewed = session.time?.viewed
  return typeof viewed === "number" && viewed >= idle ? undefined : idle
}
