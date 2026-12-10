/**
 * 桌面端主进程里跑的一小段：Router 派出的 worker 会话变空闲时自动标已读（见 core/viewed.ts）。
 * 单独成文件、不碰 GUI 运行时，好测。
 */
import { unreadWorkerIdle } from "./core/viewed.js"

/** 最小的客户端形状：只用到这三个方法。真实类型是 `@opencode/client` 的 OpenCodeClient。 */
/**
 * worker 一轮跑完的事件。宿主的事件总线上没有 `session.idle`（2026-12-10 真机探针，见 docs/api-notes.md），
 * 执行结束（成功、失败、被打断）就是会话变空闲的时候。
 */
export const EXECUTION_END_EVENTS = [
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
] as const

export interface ViewClient {
  readonly session: {
    get(input: { sessionID: string }): Promise<{ metadata?: unknown; time?: { idle?: number; viewed?: number } }>
    view(input: { sessionID: string; idle: number }): Promise<void>
    list(input?: { limit?: number; archived?: boolean }): Promise<{ data: Array<{ id: string; metadata?: unknown; time?: { idle?: number; viewed?: number } }> }>
  }
  readonly event: {
    subscribe(options: { types: readonly string[]; signal: AbortSignal }): AsyncIterable<{ type: string; data?: { sessionID?: string } }>
  }
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    // 已经停了就别等：addEventListener 不会为已经发生过的 abort 再触发一次。
    if (signal.aborted) return resolve()
    const timer = setTimeout(resolve, ms)
    signal.addEventListener("abort", () => {
      clearTimeout(timer)
      resolve()
    })
  })

/**
 * Router 派出的 worker 会话变空闲时自动标已读，不在会话列表里留蓝点（见 core/viewed.ts）。
 * 跑在桌面端主进程里：服务端插件没有「标已读」接口，桌面端的 `ctx.client` 有。
 *
 * 宿主重启后要换新的 client（文档要求每次用时现取），连不上时隔几秒重订阅。
 */
export async function markWorkersViewed(client: () => ViewClient, signal: AbortSignal): Promise<void> {
  const mark = async (sessionID: string) => {
    try {
      const session = await client().session.get({ sessionID })
      const idle = unreadWorkerIdle(session)
      if (idle !== undefined) await client().session.view({ sessionID, idle })
    } catch {
      // 会话没了、宿主暂时连不上：下次空闲再标。
    }
  }

  // 启动时扫一遍：以前留下的蓝点也清掉。
  try {
    const page = await client().session.list({ limit: 200, archived: false })
    for (const session of page.data) {
      const idle = unreadWorkerIdle(session)
      if (idle !== undefined) await client().session.view({ sessionID: session.id, idle }).catch(() => {})
    }
  } catch {
    // 列不出来就只管之后的。
  }

  while (!signal.aborted) {
    try {
      for await (const event of client().event.subscribe({ types: EXECUTION_END_EVENTS, signal })) {
        const sessionID = (EXECUTION_END_EVENTS as readonly string[]).includes(event.type) ? event.data?.sessionID : undefined
        // 执行结束的事件先到，`time.idle` 写进会话信息稍后一点：等一下再读，过几秒再补一次。
        // 第二次多半什么都不做（已经标过了，或者还没变空闲）。
        if (sessionID) {
          void sleep(500, signal).then(() => mark(sessionID))
          void sleep(3_000, signal).then(() => (signal.aborted ? undefined : mark(sessionID)))
        }
      }
    } catch {
      // 断了：下面等一会儿重订阅。
    }
    await sleep(5_000, signal)
  }
}
