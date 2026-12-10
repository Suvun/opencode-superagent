import { request } from "node:http"

import { afterEach, describe, expect, it } from "vitest"

import {
  startServer,
  type BoardData,
  type EffectView,
  type ServerOptions,
  type StartedServer,
  type TicketDetail,
} from "../src/host/server.js"

const BOARD: BoardData = {
  paused: false,
  tickets: [{ id: "T-1", title: "示例", state: "open", updatedAt: Date.now(), needsPerson: false }],
  queue: { pending: 2, dead: 1 },
  receipts: [
    { at: Date.now(), title: "PR 有新评论", source: "github", accepted: true, reason: "交给模型判断" },
  ],
}

const TICKET: TicketDetail = {
  id: "T-1",
  title: "示例工单",
  state: "open",
  request: "把重试逻辑改成幂等",
  workerSessionID: "ses_worker",
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_100_000,
  report: { status: "progress", message: "已经改到一半", at: 1_700_000_100_000 },
  inputs: [{ at: 1_700_000_050_000, from: "router", urgent: false, text: "别忘了加测试" }],
  effects: [
    {
      id: "report-T-1-1",
      kind: "notice",
      ticketID: "T-1",
      attempts: 0,
      nextAt: 1_700_000_100_000,
      createdAt: 1_700_000_100_000,
      lastError: null,
      text: "进度汇报",
      dead: false,
    },
  ],
}

const DEAD: EffectView = {
  id: "wake-x-1",
  kind: "wake",
  ticketID: "T-1",
  attempts: 5,
  nextAt: 1_700_000_200_000,
  createdAt: 1_700_000_090_000,
  lastError: "会话不存在",
  text: "一条没送到的消息",
  dead: true,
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
    ticket: async (id) => (id === TICKET.id ? TICKET : null),
    deadLetters: async () => [DEAD],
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

  // rebinding 之后攻击者页面与本服务同源，读接口不需要 CORS 头就能拿到响应，
  // 所以 Host 校验必须罩住所有路由，不只是写入口。
  const READ_PATHS = ["/", "/api/board", "/api/ticket/T-1", "/api/dead", "/ticket/T-1", "/dead", "/health"]

  it.each(READ_PATHS)("读接口 %s 在 Host 不是本机名时也 403，且不泄漏内容", async (path) => {
    let served = false
    const server = await boot({
      board: async () => ((served = true), BOARD),
      ticket: async () => ((served = true), TICKET),
      deadLetters: async () => ((served = true), [DEAD]),
    })
    const res = await rawGet(`${server.url}${path}`, { host: "evil.example.com" })
    expect(res.status).toBe(403)
    expect(res.text).toContain("untrusted host")
    expect(res.text).not.toContain(TICKET.request)
    expect(served).toBe(false)
  })

  it.each(READ_PATHS)("读接口 %s 用本机名访问照常 200", async (path) => {
    const server = await boot()
    const res = await rawGet(`${server.url}${path}`, { host: new URL(server.url).host })
    expect(res.status).toBe(200)
  })

  it("读接口的 Host 端口对不上也 403", async () => {
    const server = await boot()
    const res = await rawGet(`${server.url}/api/board`, { host: "127.0.0.1:1" })
    expect(res.status).toBe(403)
  })
})

function rawGet(url: string, headers: Record<string, string>): Promise<{ status: number; text: string }> {
  const target = new URL(url)
  return new Promise((resolve, reject) => {
    const req = request(
      { hostname: target.hostname, port: target.port, path: target.pathname, method: "GET", headers },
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
    req.end()
  })
}

describe("工单详情的路由", () => {
  it("/api/ticket/<id> 返回完整详情，含汇报全文与队列消息", async () => {
    const server = await boot()
    const res = await fetch(`${server.url}/api/ticket/T-1`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as TicketDetail
    expect(body.id).toBe("T-1")
    expect(body.report?.message).toBe("已经改到一半")
    expect(body.inputs[0]?.text).toBe("别忘了加测试")
    expect(body.effects[0]?.id).toBe("report-T-1-1")
  })

  it("工单不存在返回 404", async () => {
    const server = await boot()
    const res = await fetch(`${server.url}/api/ticket/nope`)
    expect(res.status).toBe(404)
    expect(await res.json()).toEqual({ error: "ticket not found" })
  })

  it("id 会先做 URL 解码再查", async () => {
    let seen = ""
    const server = await boot({
      ticket: async (id) => {
        seen = id
        return TICKET
      },
    })
    await fetch(`${server.url}/api/ticket/${encodeURIComponent("工单 1")}`)
    expect(seen).toBe("工单 1")
  })

  it("非法的百分号编码返回 400", async () => {
    const server = await boot()
    const res = await fetch(`${server.url}/api/ticket/%E0%A4%A`)
    expect(res.status).toBe(400)
  })

  it("/ticket/<id> 返回同一份内联页（前端按路径选视图）", async () => {
    const server = await boot()
    const res = await fetch(`${server.url}/ticket/T-1`)
    const html = await res.text()
    expect(res.status).toBe(200)
    expect(html).toContain('id="ticket-report"')
    expect(html).toContain('id="dead-view"')
  })
})

describe("死信页的路由", () => {
  it("/api/dead 返回死信列表，带失败原因与正文", async () => {
    const server = await boot()
    const res = await fetch(`${server.url}/api/dead`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { dead: EffectView[] }
    expect(body.dead).toHaveLength(1)
    expect(body.dead[0]?.lastError).toBe("会话不存在")
    expect(body.dead[0]?.text).toBe("一条没送到的消息")
  })

  it("/dead 返回同一份内联页", async () => {
    const server = await boot()
    const res = await fetch(`${server.url}/dead`)
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('id="dead-list"')
  })

  it("没有死信时返回空数组而不是报错", async () => {
    const server = await boot({ deadLetters: async () => [] })
    const res = await fetch(`${server.url}/api/dead`)
    expect(await res.json()).toEqual({ dead: [] })
  })
})
