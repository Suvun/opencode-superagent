import { request } from "node:http"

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

/** 需要自己控制 Host / content-type 时，fetch 不让改，只能走底层 request。 */
function rawPost(
  url: string,
  headers: Record<string, string>,
  body: string,
): Promise<{ status: number; text: string }> {
  const target = new URL(url)
  return new Promise((resolve, reject) => {
    const req = request(
      { hostname: target.hostname, port: target.port, path: target.pathname, method: "POST", headers },
      (res) => {
        let text = ""
        res.setEncoding("utf8")
        res.on("data", (chunk) => {
          text += chunk
        })
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text }))
      },
    )
    req.on("error", reject)
    req.end(body)
  })
}

describe("跨站请求的防线", () => {
  it("text/plain 的简单请求被 415 挡住（浏览器的 CORS 简单请求过不去）", async () => {
    const server = await boot()
    const res = await rawPost(
      `${server.url}/trigger`,
      { "content-type": "text/plain", host: new URL(server.url).host },
      JSON.stringify({ body: "一条够长的事件正文" }),
    )
    expect(res.status).toBe(415)
    expect(res.text).toContain("expected application/json")
  })

  it("没有 content-type 也拒", async () => {
    const server = await boot()
    const res = await rawPost(`${server.url}/trigger`, { host: new URL(server.url).host }, "{}")
    expect(res.status).toBe(415)
  })

  it("带 charset 的 application/json 照收", async () => {
    const server = await boot()
    const res = await rawPost(
      `${server.url}/trigger`,
      { "content-type": "application/json; charset=utf-8", host: new URL(server.url).host },
      JSON.stringify({ body: "一条够长的事件正文" }),
    )
    expect(res.status).toBe(200)
  })

  it("Host 不是本机名时 403（挡 DNS rebinding）", async () => {
    const server = await boot()
    const res = await rawPost(
      `${server.url}/trigger`,
      { "content-type": "application/json", host: "evil.example.com" },
      JSON.stringify({ body: "一条够长的事件正文" }),
    )
    expect(res.status).toBe(403)
    expect(res.text).toContain("untrusted host")
  })

  it("Host 端口对不上也 403", async () => {
    const server = await boot()
    const res = await rawPost(
      `${server.url}/trigger`,
      { "content-type": "application/json", host: "127.0.0.1:1" },
      JSON.stringify({ body: "一条够长的事件正文" }),
    )
    expect(res.status).toBe(403)
  })

  it("localhost 这种等价写法放行", async () => {
    const server = await boot()
    const port = new URL(server.url).port
    const res = await rawPost(
      `${server.url}/trigger`,
      { "content-type": "application/json", host: `localhost:${port}` },
      JSON.stringify({ body: "一条够长的事件正文" }),
    )
    expect(res.status).toBe(200)
  })
})
