import { describe, expect, it } from "vitest"

import { isWorkerSession, unreadWorkerIdle, workerMetadata } from "../src/core/viewed.js"
import { markWorkersViewed, type ViewClient } from "../src/gui-viewed.js"

describe("认出 worker 会话、判断要不要标已读", () => {
  const worker = workerMetadata("T-1")

  it("标记的形状", () => {
    expect(worker).toEqual({ superagent: { role: "worker", ticket: "T-1" } })
    expect(isWorkerSession(worker)).toBe(true)
    expect(isWorkerSession({ superagent: { role: "router" } })).toBe(false)
    expect(isWorkerSession(undefined)).toBe(false)
    expect(isWorkerSession({ other: 1 })).toBe(false)
  })

  it("空闲晚于看过：返回空闲水位", () => {
    expect(unreadWorkerIdle({ metadata: worker, time: { idle: 200, viewed: 100 } })).toBe(200)
    expect(unreadWorkerIdle({ metadata: worker, time: { idle: 200 } })).toBe(200)
  })

  it("已经看过、还没空闲过、不是 worker：不标", () => {
    expect(unreadWorkerIdle({ metadata: worker, time: { idle: 200, viewed: 200 } })).toBeUndefined()
    expect(unreadWorkerIdle({ metadata: worker, time: {} })).toBeUndefined()
    expect(unreadWorkerIdle({ metadata: {}, time: { idle: 200 } })).toBeUndefined()
  })
})

/** 一个假的桌面端 client：会话表 + 可以手动推的空闲事件流。 */
function fakeClient(sessions: Record<string, { metadata?: unknown; time: { idle?: number; viewed?: number } }>) {
  const views: Array<{ sessionID: string; idle: number }> = []
  let push: ((event: { type: string; data: { sessionID: string } }) => void) | undefined
  let subscribed!: () => void
  const ready = new Promise<void>((resolve) => (subscribed = resolve))
  const client: ViewClient = {
    session: {
      async get({ sessionID }) {
        const session = sessions[sessionID]
        if (!session) throw new Error("not found")
        return session
      },
      async view({ sessionID, idle }) {
        views.push({ sessionID, idle })
        sessions[sessionID]!.time.viewed = idle
      },
      async list() {
        return { data: Object.entries(sessions).map(([id, s]) => ({ id, ...s })) }
      },
    },
    event: {
      subscribe({ signal }) {
        const queue: Array<{ type: string; data: { sessionID: string } }> = []
        let wake: (() => void) | undefined
        push = (event) => {
          queue.push(event)
          wake?.()
        }
        subscribed()
        return {
          async *[Symbol.asyncIterator]() {
            while (!signal.aborted) {
              if (queue.length === 0) await new Promise<void>((resolve) => ((wake = resolve), signal.addEventListener("abort", () => resolve())))
              while (queue.length > 0) yield queue.shift()!
            }
          },
        }
      },
    },
  }
  return { client, views, ready, idle: (sessionID: string) => push?.({ type: "session.execution.succeeded", data: { sessionID } }) }
}

describe("桌面端：worker 变空闲就标已读", () => {
  it("启动时清掉已有的蓝点，只清 worker 的", async () => {
    const host = fakeClient({
      w1: { metadata: workerMetadata("T-1"), time: { idle: 10 } },
      w2: { metadata: workerMetadata("T-2"), time: { idle: 20, viewed: 20 } },
      mine: { time: { idle: 30 } },
    })
    const controller = new AbortController()
    const running = markWorkersViewed(() => host.client, controller.signal)
    await host.ready
    expect(host.views).toEqual([{ sessionID: "w1", idle: 10 }])
    controller.abort()
    await running
  })

  it("之后每次 worker 空闲都标一次；用户自己的会话不碰", async () => {
    const sessions = {
      w1: { metadata: workerMetadata("T-1"), time: { idle: 10, viewed: 10 } as { idle?: number; viewed?: number } },
      mine: { time: { idle: 5 } as { idle?: number; viewed?: number } },
    }
    const host = fakeClient(sessions)
    const controller = new AbortController()
    const running = markWorkersViewed(() => host.client, controller.signal)
    await host.ready

    sessions.w1.time.idle = 50
    host.idle("w1")
    host.idle("mine")
    await new Promise((resolve) => setTimeout(resolve, 700))
    expect(host.views).toEqual([{ sessionID: "w1", idle: 50 }])

    controller.abort()
    await running
  })
})
