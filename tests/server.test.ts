import { afterEach, describe, expect, it } from "vitest"

import {
  startServer,
  type BoardData,
  type ServerOptions,
  type StartedServer,
} from "../src/host/server.js"

const BOARD: BoardData = {
  paused: false,
  tickets: [{ id: "T-1", title: "示例", state: "open", updatedAt: Date.now(), needsPerson: false }],
  queue: { pending: 2, dead: 1 },
  receipts: [
    { at: Date.now(), title: "PR 有新评论", source: "github", accepted: true, reason: "交给模型判断" },
  ],
}

const started: StartedServer[] = []

afterEach(async () => {
  // 每个用例自己关也行，这里兜底，避免端口泄漏影响后续测试。
  while (started.length > 0) await started.pop()!.close().catch(() => {})
})

async function boot(overrides: Partial<ServerOptions> = {}): Promise<StartedServer> {
  const server = await startServer({
    port: 0,
    board: async () => BOARD,
    onTrigger: async () => ({ status: "accepted", reason: "ok" }),
    ...overrides,
  })
  started.push(server)
  return server
}

const post = (url: string, body: string) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body })

describe("HTTP 服务", () => {
  it("起在 127.0.0.1 上，并给出可用 URL", async () => {
    const server = await boot()
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    const res = await fetch(`${server.url}/health`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
  })

  it("/api/board 返回 board() 的结果与正确的 content-type", async () => {
    const server = await boot()
    const res = await fetch(`${server.url}/api/board`)
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toContain("application/json")
    expect(res.headers.get("content-type")).toContain("utf-8")
    const body = (await res.json()) as BoardData
    expect(body.tickets[0]?.id).toBe("T-1")
    expect(body.queue).toEqual({ pending: 2, dead: 1 })
  })

  it("面板是一张自带样式的单页，且不需要外部资源", async () => {
    const server = await boot()
    const res = await fetch(`${server.url}/`)
    const html = await res.text()
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toContain("text/html")
    expect(html).toContain("<style")
    expect(html).not.toMatch(/<script\s+src=/i)
    expect(html).not.toMatch(/<link[^>]+href=["']https?:/i)
  })

  it("所有响应都带 no-store", async () => {
    const server = await boot()
    for (const path of ["/", "/api/board", "/health"]) {
      const res = await fetch(`${server.url}${path}`)
      expect(res.headers.get("cache-control")).toBe("no-store")
    }
  })

  it("POST /trigger 把 payload 原样交给 onTrigger", async () => {
    let seen: unknown
    const server = await boot({
      onTrigger: async (payload) => {
        seen = payload
        return { status: "accepted", reason: "来源标记为请求" }
      },
    })
    const res = await post(`${server.url}/trigger`, JSON.stringify({ id: "e1", body: "一条够长的事件正文" }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ status: "accepted", reason: "来源标记为请求" })
    expect(seen).toEqual({ id: "e1", body: "一条够长的事件正文" })
  })

  it("非法 JSON 返回 400 且不调用 onTrigger", async () => {
    let called = false
    const server = await boot({
      onTrigger: async () => {
        called = true
        return { status: "accepted", reason: "x" }
      },
    })
    const res = await post(`${server.url}/trigger`, "not json")
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: "invalid json" })
    expect(called).toBe(false)
  })

  it("超过 64KB 的 body 返回 413，服务仍然活着", async () => {
    const server = await boot()
    const res = await post(server.url + "/trigger", JSON.stringify({ body: "x".repeat(100_000) }))
    expect(res.status).toBe(413)
    const health = await fetch(`${server.url}/health`)
    expect(health.status).toBe(200)
  })

  it("onTrigger 抛错返回 500，不崩进程", async () => {
    const server = await boot({
      onTrigger: async () => {
        throw new Error("存储写不进去")
      },
    })
    const res = await post(`${server.url}/trigger`, JSON.stringify({ body: "一条够长的事件正文" }))
    expect(res.status).toBe(500)
    expect(((await res.json()) as { error: string }).error).toContain("存储写不进去")
    expect((await fetch(`${server.url}/health`)).status).toBe(200)
  })

  it("board() 抛错返回 500，不崩进程", async () => {
    const server = await boot({
      board: async () => {
        throw new Error("读存储失败")
      },
    })
    const res = await fetch(`${server.url}/api/board`)
    expect(res.status).toBe(500)
    expect((await fetch(`${server.url}/health`)).status).toBe(200)
  })

  it("未知路径返回 404", async () => {
    const server = await boot()
    const res = await fetch(`${server.url}/nope`)
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: "not found" })
  })

  it("端口被占用时 reject，错误信息里带端口号", async () => {
    const first = await boot()
    const port = Number(new URL(first.url).port)
    await expect(
      startServer({
        port,
        board: async () => BOARD,
        onTrigger: async () => ({ status: "accepted", reason: "x" }),
      }),
    ).rejects.toThrow(String(port))
  })

  it("close() 可重复调用，且之后连不上", async () => {
    const server = await boot()
    const url = server.url
    await server.close()
    await expect(server.close()).resolves.toBeUndefined()
    await expect(fetch(`${url}/health`)).rejects.toThrow()
  })
})
