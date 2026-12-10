/**
 * 本地 HTTP 服务：事件入口 + 只读面板。
 *
 * 只依赖 `node:http`，刻意不引第三方框架。默认只绑回环地址，避免面板和
 * `/trigger` 被局域网访问。
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"

export interface BoardTicket {
  readonly id: string
  readonly title: string
  readonly state: string
  readonly updatedAt: number
  readonly needsPerson: boolean
  /** 投机工单：没人要求，按规则提前在做。 */
  readonly speculative: boolean
}

export interface BoardReceipt {
  readonly at: number
  readonly title: string
  readonly source: string
  readonly accepted: boolean
  readonly reason: string
  /** 观察模式下 Router 想对这条事件投机：什么时候、为什么。没有就是 null。 */
  readonly wouldSpeculate: { readonly at: number; readonly reason: string } | null
}

export interface BoardData {
  readonly paused: boolean
  readonly tickets: readonly BoardTicket[]
  readonly queue: { readonly pending: number; readonly dead: number }
  readonly receipts: readonly BoardReceipt[]
}

/** 投给某个会话的一条排队消息（含死信），详情页用来解释「为什么没送到」。 */
export interface EffectView {
  readonly id: string
  readonly kind: string
  /** 这条消息属于哪个工单；没有归属时为 null。 */
  readonly ticketID: string | null
  readonly attempts: number
  readonly nextAt: number
  readonly createdAt: number
  readonly lastError: string | null
  readonly text: string
  /** 已经放弃投递（达到重试上限） */
  readonly dead: boolean
}

/** 工单详情。汇报正文是完整的，不受 `reportLimit` 截断影响。 */
export interface TicketDetail {
  readonly id: string
  readonly title: string
  readonly state: string
  readonly request: string
  readonly workerSessionID: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly report: { readonly status: string; readonly message: string; readonly at: number } | null
  readonly inputs: ReadonlyArray<{
    readonly at: number
    readonly from: string
    readonly urgent: boolean
    readonly text: string
  }>
  readonly effects: readonly EffectView[]
}

export interface ServerOptions {
  readonly port: number
  /** 默认 127.0.0.1，绝不默认 0.0.0.0 */
  readonly host?: string
  readonly board: () => Promise<BoardData>
  readonly onTrigger: (payload: unknown) => Promise<{ status: string; reason: string }>
  /** 单个工单的详情；不存在返回 null（路由据此回 404）。 */
  readonly ticket: (id: string) => Promise<TicketDetail | null>
  /** 所有已放弃投递的消息，新的在前。 */
  readonly deadLetters: () => Promise<readonly EffectView[]>
}

export interface StartedServer {
  readonly url: string
  close(): Promise<void>
}

/** 请求体上限：64KB。超过就回 413 并断连，不再往下读。 */
const BODY_LIMIT = 64 * 1024

type BodyResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly tooLarge: true }

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/** `/trigger` 只收真 JSON。这条不只是规范问题：`text/plain` 是浏览器的 CORS
 *  简单请求，不发预检，所以任意网页都能往本机回环 POST 一条事件。 */
function isJsonContentType(header: string | undefined): boolean {
  if (!header) return false
  return header.split(";")[0]!.trim().toLowerCase() === "application/json"
}

const LOOPBACK_NAMES = new Set(["127.0.0.1", "localhost", "::1"])

/**
 * Host 头校验，挡 DNS rebinding：攻击者把域名解析到 127.0.0.1，
 * 请求打进来时 Host 仍是攻击者域名，这里就会拒。
 *
 * 绑在回环上时只认回环名；显式绑到 0.0.0.0 / 局域网地址时，本来就是有意对外开放的，
 * 只校验端口。
 */
function isTrustedHost(header: string | undefined, boundHost: string, boundPort: number): boolean {
  if (!header) return false
  let parsed: URL
  try {
    parsed = new URL(`http://${header}`)
  } catch {
    return false
  }
  const port = parsed.port ? Number(parsed.port) : 80
  if (port !== boundPort) return false
  if (boundHost === "0.0.0.0" || boundHost === "::") return true
  if (!LOOPBACK_NAMES.has(boundHost)) return true
  return LOOPBACK_NAMES.has(parsed.hostname)
}

/** JSON 对象（不含数组和 null）。 */
function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** 读请求体，超过上限时立刻暂停读取并返回失败，不把剩余数据读进内存。 */
function readBody(req: IncomingMessage, limit: number): Promise<BodyResult> {
  const declared = req.headers["content-length"]
  if (declared !== undefined) {
    const declaredSize = Number(declared)
    if (Number.isFinite(declaredSize) && declaredSize > limit) {
      req.pause()
      return Promise.resolve({ ok: false, tooLarge: true })
    }
  }

  return new Promise<BodyResult>((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let settled = false

    const cleanup = () => {
      req.removeListener("data", onData)
      req.removeListener("end", onEnd)
      req.removeListener("error", onError)
    }

    const settle = (result: BodyResult) => {
      if (settled) return
      settled = true
      // 超限后不再消费数据流，交给调用方回 413 并断开。
      if (!result.ok) req.pause()
      cleanup()
      resolve(result)
    }

    const fail = (error: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }

    const onData = (chunk: Buffer) => {
      size += chunk.byteLength
      if (size > limit) {
        settle({ ok: false, tooLarge: true })
        return
      }
      chunks.push(chunk)
    }

    const onEnd = () => {
      settle({ ok: true, text: Buffer.concat(chunks).toString("utf8") })
    }

    const onError = (error: unknown) => {
      fail(error)
    }

    req.on("data", onData)
    req.on("end", onEnd)
    req.on("error", onError)
  })
}

function sendJson(
  res: ServerResponse,
  status: number,
  value: unknown,
  extraHeaders?: Record<string, string>,
  onFlushed?: () => void,
): void {
  // JSON.stringify(undefined) 会返回 undefined，兜底成 null，保证有合法 JSON body。
  const body = JSON.stringify(value) ?? "null"
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(body)),
    "cache-control": "no-store",
    ...extraHeaders,
  })
  res.end(body, onFlushed)
}

function sendHtml(res: ServerResponse, html: string): void {
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "content-length": String(Buffer.byteLength(html)),
    "cache-control": "no-store",
  })
  res.end(html)
}

interface Bound {
  readonly host: string
  /** 实际监听的端口。传 0 时由系统分配，只有监听后才知道。 */
  readonly port: number
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: ServerOptions,
  bound: Bound,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost")
  const method = req.method ?? "GET"

  // Host 校验放在所有路由之前，不只是 /trigger。DNS rebinding 之后攻击者的页面和本服务同源，
  // 读接口不需要任何 CORS 头就能拿到响应——工单的请求原文、汇报全文、插话记录都在里面。
  // 不读 body，回完就断连。
  if (!isTrustedHost(req.headers.host, bound.host, bound.port)) {
    sendJson(res, 403, { error: "untrusted host" }, { connection: "close" }, () => {
      res.destroy()
    })
    return
  }

  if (method === "GET" && url.pathname === "/") {
    sendHtml(res, PANEL_HTML)
    return
  }

  if (method === "GET" && url.pathname === "/api/board") {
    try {
      sendJson(res, 200, await options.board())
    } catch (error) {
      // 面板刷新失败不能把服务带崩。
      sendJson(res, 500, { error: describeError(error) })
    }
    return
  }

  if (method === "GET" && url.pathname === "/health") {
    sendJson(res, 200, { ok: true })
    return
  }

  // 详情页与死信页和首页共用同一份内联页，由前端按 pathname 选视图。
  if (method === "GET" && (url.pathname === "/dead" || /^\/ticket\/[^/]+$/.test(url.pathname))) {
    sendHtml(res, PANEL_HTML)
    return
  }

  if (method === "GET" && url.pathname === "/api/dead") {
    try {
      sendJson(res, 200, { dead: await options.deadLetters() })
    } catch (error) {
      sendJson(res, 500, { error: describeError(error) })
    }
    return
  }

  const detailMatch = /^\/api\/ticket\/([^/]+)$/.exec(url.pathname)
  if (method === "GET" && detailMatch) {
    let ticketID: string
    try {
      ticketID = decodeURIComponent(detailMatch[1]!)
    } catch {
      sendJson(res, 400, { error: "invalid ticket id" })
      return
    }
    try {
      const detail = await options.ticket(ticketID)
      if (!detail) {
        sendJson(res, 404, { error: "ticket not found" })
        return
      }
      sendJson(res, 200, detail)
    } catch (error) {
      sendJson(res, 500, { error: describeError(error) })
    }
    return
  }

  if (method === "POST" && url.pathname === "/trigger") {
    if (!isJsonContentType(req.headers["content-type"])) {
      // 不读 body，直接拒并断连：浏览器简单请求在这里就过不去。
      sendJson(res, 415, { error: "expected application/json" }, { connection: "close" }, () => {
        res.destroy()
      })
      return
    }

    const body = await readBody(req, BODY_LIMIT)
    if (!body.ok) {
      // 413 发完立即断开，不继续读剩余请求体。
      sendJson(res, 413, { error: "payload too large" }, { connection: "close" }, () => {
        res.destroy()
      })
      return
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(body.text)
    } catch {
      sendJson(res, 400, { error: "invalid json" })
      return
    }

    if (!isJsonObject(parsed)) {
      sendJson(res, 400, { error: "invalid json" })
      return
    }

    try {
      const result = await options.onTrigger(parsed)
      sendJson(res, 200, result)
    } catch (error) {
      // onTrigger 抛错只反映成 500，进程继续服务。
      sendJson(res, 500, { error: describeError(error) })
    }
    return
  }

  sendJson(res, 404, { error: "not found" })
}

export function startServer(options: ServerOptions): Promise<StartedServer> {
  const host = options.host ?? "127.0.0.1"
  const port = options.port

  // 端口传 0 时由系统分配，请求进来时 onListening 已经把它填好了。
  const bound: { host: string; port: number } = { host, port: options.port }

  const server = createServer((req, res) => {
    handleRequest(req, res, options, bound).catch((error: unknown) => {
      // 兜底：例如客户端中途断开导致读 body 失败。能回就回 500，不能回就断开。
      if (res.headersSent || res.destroyed || res.writableEnded) {
        res.destroy()
        return
      }
      sendJson(res, 500, { error: describeError(error) })
    })
  })

  return new Promise<StartedServer>((resolve, reject) => {
    const onError = (error: Error) => {
      server.removeListener("listening", onListening)
      const code = (error as NodeJS.ErrnoException).code
      if (code === "EADDRINUSE") {
        reject(new Error(`端口 ${port} 已被占用，请换一个端口重试`))
        return
      }
      reject(new Error(`无法监听 ${host}:${port}：${error.message}`))
    }

    const onListening = () => {
      server.removeListener("error", onError)

      const address = server.address()
      const actualPort =
        typeof address === "object" && address !== null ? address.port : port
      bound.port = actualPort
      // IPv6 字面量放进 URL 需要方括号。
      const displayHost = host.includes(":") ? `[${host}]` : host

      let closed = false
      const close = (): Promise<void> => {
        if (closed) return Promise.resolve()
        closed = true

        return new Promise<void>((done, fail) => {
          server.close((error) => {
            if (error) fail(error)
            else done()
          })
          // 关闭所有连接，包括 keep-alive 空闲连接和正在处理的请求。
          server.closeIdleConnections?.()
          server.closeAllConnections?.()
        })
      }

      // 启动后的底层错误不再有调用方接收，吞掉避免整个进程被 'error' 事件带崩。
      server.on("error", () => {})

      resolve({ url: `http://${displayHost}:${actualPort}`, close })
    }

    server.once("error", onError)
    server.once("listening", onListening)
    server.listen(port, host)
  })
}

/**
 * 单页面板：内联 CSS/JS，无外部资源。所有动态内容都用 esc() 转义后再拼进 HTML。
 * 注意：这里刻意用字符串拼接而不是模板字符串，避免与外层 TypeScript 模板冲突。
 */
const PANEL_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<title>Superagent 面板</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 24px;
    background: #0d1117;
    color: #c9d1d9;
    font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  }
  header { display: flex; align-items: center; gap: 16px; flex-wrap: wrap; margin-bottom: 20px; }
  h1 { margin: 0; font-size: 20px; font-weight: 600; }
  h2 { margin: 24px 0 12px; font-size: 13px; font-weight: 600; color: #8b949e; text-transform: uppercase; letter-spacing: .04em; }
  .conn { padding: 4px 10px; border-radius: 999px; background: #3d1d1d; color: #f85149; border: 1px solid #6e2a2a; font-size: 12px; }
  .stats { display: flex; gap: 12px; flex-wrap: wrap; }
  .stat { min-width: 128px; padding: 12px 14px; border: 1px solid #21262d; border-radius: 8px; background: #161b22; }
  .stat .label { display: block; font-size: 12px; color: #8b949e; }
  .stat .value { display: block; margin-top: 2px; font-size: 20px; font-weight: 600; }
  .value.running { color: #3fb950; }
  .value.paused { color: #f0883e; }
  table { width: 100%; border-collapse: collapse; background: #161b22; border: 1px solid #21262d; border-radius: 8px; overflow: hidden; }
  th, td { padding: 8px 12px; text-align: left; border-bottom: 1px solid #21262d; vertical-align: top; }
  th { font-size: 12px; color: #8b949e; font-weight: 600; background: #1c2128; }
  tbody tr:last-child td { border-bottom: none; }
  .id { font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace; font-size: 12px; color: #8b949e; white-space: nowrap; }
  .state { font-size: 12px; font-weight: 600; }
  .state-open { color: #58a6ff; }
  .state-attention { color: #f0883e; }
  .state-done { color: #3fb950; }
  .state-failed { color: #f85149; }
  .state-stopped { color: #8b949e; }
  .state-dropped { color: #6e7681; }
  .state-unknown { color: #c9d1d9; }
  .needs-person td { font-weight: 600; }
  .needs { display: inline-block; margin-left: 6px; padding: 0 6px; border-radius: 999px; background: #3d2b12; color: #f0883e; font-size: 11px; font-weight: 600; }
  .empty { color: #8b949e; text-align: center; padding: 16px; }
  .receipts { list-style: none; margin: 0; padding: 0; border: 1px solid #21262d; border-radius: 8px; background: #161b22; }
  .receipts li { display: flex; gap: 10px; flex-wrap: wrap; padding: 8px 12px; border-bottom: 1px solid #21262d; align-items: baseline; }
  .receipts li:last-child { border-bottom: none; }
  .receipts .time { color: #8b949e; font-size: 12px; min-width: 72px; }
  .receipts .source { color: #58a6ff; font-size: 12px; }
  .receipts .title { font-weight: 600; }
  .receipts .reason { color: #8b949e; flex: 1 1 240px; }
  .accepted { color: #3fb950; font-size: 12px; font-weight: 600; }
  .rejected { color: #f85149; font-size: 12px; font-weight: 600; }
  a { color: #58a6ff; text-decoration: none; }
  a:hover { text-decoration: underline; }
  .back { font-size: 12px; }
  .hint { color: #8b949e; font-size: 12px; margin: 0 0 12px; }
  .hint code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; color: #c9d1d9; }
  .id-link { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; }
  table.meta { margin-bottom: 8px; }
  table.meta th { width: 110px; white-space: nowrap; background: #161b22; }
  .pre { margin: 0; padding: 12px 14px; background: #161b22; border: 1px solid #21262d; border-radius: 8px;
         font: 12px/1.6 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
         white-space: pre-wrap; word-break: break-word; max-height: 420px; overflow: auto; }
  .pre.empty { color: #8b949e; font-family: inherit; }
  .stack { display: block; }
  .row-head { display: flex; gap: 10px; align-items: baseline; flex-wrap: wrap; }
  .body { margin-top: 4px; white-space: pre-wrap; word-break: break-word; color: #c9d1d9; }
  .err { margin-top: 4px; color: #f85149; font-size: 12px; white-space: pre-wrap; word-break: break-word; }
  .dead { color: #f85149; font-size: 11px; font-weight: 600; }
  [hidden] { display: none !important; }
</style>
</head>
<body>
<header>
  <h1 id="page-title">Superagent 面板</h1>
  <a id="back" class="back" href="/" hidden>← 返回面板</a>
  <span id="conn" class="conn" hidden>连接断开，正在重试…</span>
</header>
<main>
  <div id="board-view">
    <section id="stats" class="stats"></section>

    <h2>工单</h2>
    <table>
      <thead>
        <tr><th>ID</th><th>标题</th><th>状态</th><th>更新时间</th></tr>
      </thead>
      <tbody id="tickets">
        <tr><td colspan="4" class="empty">加载中…</td></tr>
      </tbody>
    </table>

    <h2>最近事件</h2>
    <ul id="receipts" class="receipts">
      <li class="empty">加载中…</li>
    </ul>
  </div>

  <div id="ticket-view" hidden>
    <table class="meta">
      <tbody id="ticket-meta"><tr><td class="empty">加载中…</td></tr></tbody>
    </table>
    <h2>汇报全文</h2>
    <pre id="ticket-report" class="pre empty">加载中…</pre>
    <h2>投给 worker 的输入</h2>
    <ul id="ticket-inputs" class="receipts"><li class="empty">加载中…</li></ul>
    <h2>队列消息</h2>
    <ul id="ticket-effects" class="receipts"><li class="empty">加载中…</li></ul>
  </div>

  <div id="dead-view" hidden>
    <p class="hint">这些消息重试到上限后被放弃，不会自动重发。修复原因后由 Router 用 <code>superagent_retry_dead</code> 重新投递。</p>
    <ul id="dead-list" class="receipts"><li class="empty">加载中…</li></ul>
  </div>
</main>
<script>
(function () {
  'use strict'

  var path = location.pathname
  var mode = path.indexOf('/ticket/') === 0 ? 'ticket' : (path === '/dead' ? 'dead' : 'board')
  var ticketID = mode === 'ticket' ? decodeURIComponent(path.slice('/ticket/'.length)) : null

  var connBanner = document.getElementById('conn')
  var backLink = document.getElementById('back')

  // 所有要拼进 HTML 的字符串都先过这里，含 & < > " ' 五个字符。
  function esc(value) {
    return String(value === null || value === undefined ? '' : value).replace(/[&<>"']/g, function (ch) {
      if (ch === '&') return '&amp;'
      if (ch === '<') return '&lt;'
      if (ch === '>') return '&gt;'
      if (ch === '"') return '&quot;'
      return '&#39;'
    })
  }

  // 需要拼结构时用这个：只设 textContent，天然不用转义。
  function el(tag, className, text) {
    var node = document.createElement(tag)
    if (className) node.className = className
    if (text !== undefined && text !== null) node.textContent = String(text)
    return node
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild)
  }

  function emptyRow(list, text) {
    clear(list)
    list.appendChild(el('li', 'empty', text))
  }

  function relTime(ts) {
    if (typeof ts !== 'number' || !isFinite(ts)) return '—'
    var diff = Date.now() - ts
    if (diff < 0) return '刚刚'
    var minutes = Math.floor(diff / 60000)
    if (minutes < 1) return '刚刚'
    if (minutes < 60) return minutes + ' 分钟前'
    var hours = Math.floor(minutes / 60)
    if (hours < 24) return hours + ' 小时前'
    return Math.floor(hours / 24) + ' 天前'
  }

  function absTime(ts) {
    if (typeof ts !== 'number' || !isFinite(ts)) return ''
    return new Date(ts).toISOString()
  }

  function stateClass(state) {
    if (state === 'open') return 'state-open'
    if (state === 'attention') return 'state-attention'
    if (state === 'done') return 'state-done'
    if (state === 'failed') return 'state-failed'
    if (state === 'stopped') return 'state-stopped'
    if (state === 'dropped') return 'state-dropped'
    return 'state-unknown'
  }

  function renderStats(data) {
    var tickets = Array.isArray(data.tickets) ? data.tickets.length : 0
    var queue = data.queue && typeof data.queue === 'object' ? data.queue : {}
    document.getElementById('stats').innerHTML =
      '<div class="stat"><span class="label">状态</span><span class="value ' + (data.paused ? 'paused' : 'running') + '">' + (data.paused ? '已暂停' : '运行中') + '</span></div>' +
      '<div class="stat"><span class="label">队列待投递</span><span class="value">' + esc(queue.pending) + '</span></div>' +
      '<div class="stat"><span class="label">死信</span><span class="value"><a href="/dead">' + esc(queue.dead) + '</a></span></div>' +
      '<div class="stat"><span class="label">工单</span><span class="value">' + esc(tickets) + '</span></div>'
  }

  function renderTickets(tickets) {
    var body = document.getElementById('tickets')
    clear(body)
    if (!tickets.length) {
      var none = el('tr')
      var cell = el('td', 'empty', '暂无工单')
      cell.colSpan = 4
      none.appendChild(cell)
      body.appendChild(none)
      return
    }
    tickets.forEach(function (t) {
      var row = el('tr', t.needsPerson ? 'needs-person' : '')
      var idCell = el('td', 'id')
      var link = el('a', 'id-link', t.id)
      link.href = '/ticket/' + encodeURIComponent(t.id)
      idCell.appendChild(link)
      row.appendChild(idCell)

      var titleCell = el('td', '', t.title)
      if (t.needsPerson) titleCell.appendChild(el('span', 'needs', '需要人'))
      if (t.speculative) titleCell.appendChild(el('span', 'reason', ' 投机'))
      row.appendChild(titleCell)

      var stateCell = el('td')
      stateCell.appendChild(el('span', 'state ' + stateClass(t.state), t.state))
      row.appendChild(stateCell)

      var timeCell = el('td', '', relTime(t.updatedAt))
      timeCell.title = absTime(t.updatedAt)
      row.appendChild(timeCell)

      body.appendChild(row)
    })
  }

  function renderReceipts(receipts) {
    var list = document.getElementById('receipts')
    clear(list)
    if (!receipts.length) {
      list.appendChild(el('li', 'empty', '暂无事件'))
      return
    }
    receipts.forEach(function (r) {
      var item = el('li')
      item.appendChild(el('span', 'time', relTime(r.at)))
      item.appendChild(el('span', r.accepted ? 'accepted' : 'rejected', r.accepted ? '接受' : '拒绝'))
      item.appendChild(el('span', 'source', r.source))
      item.appendChild(el('span', 'title', r.title))
      item.appendChild(el('span', 'reason', r.reason))
      if (r.wouldSpeculate && typeof r.wouldSpeculate === 'object') {
        item.appendChild(el('span', 'source', '本会提前做：' + r.wouldSpeculate.reason))
      }
      list.appendChild(item)
    })
  }

  function renderBoard(data) {
    renderStats(data)
    renderTickets(Array.isArray(data.tickets) ? data.tickets : [])
    renderReceipts(Array.isArray(data.receipts) ? data.receipts : [])
  }

  function metaRow(label, value, title) {
    var row = el('tr')
    row.appendChild(el('th', '', label))
    var cell = el('td')
    if (value && value.nodeType) cell.appendChild(value)
    else cell.textContent = value === undefined || value === null ? '' : String(value)
    if (title) cell.title = title
    row.appendChild(cell)
    return row
  }

  function stateNode(state) {
    return el('span', 'state ' + stateClass(state), state)
  }

  function idNode(text) {
    return el('span', 'id', text)
  }

  function renderTicket(d) {
    document.getElementById('page-title').textContent = d.title || d.id
    backLink.hidden = false

    var meta = document.getElementById('ticket-meta')
    clear(meta)
    meta.appendChild(metaRow('工单', idNode(d.id)))
    meta.appendChild(metaRow('标题', d.title))
    meta.appendChild(metaRow('状态', stateNode(d.state)))
    meta.appendChild(metaRow('worker 会话', idNode(d.workerSessionID)))
    meta.appendChild(metaRow('创建', relTime(d.createdAt), absTime(d.createdAt)))
    meta.appendChild(metaRow('更新', relTime(d.updatedAt), absTime(d.updatedAt)))
    meta.appendChild(metaRow('请求', d.request))

    var report = document.getElementById('ticket-report')
    if (d.report) {
      report.classList.remove('empty')
      // 正文可能很长、包含任意字符，直接给 textContent。
      report.textContent = '[' + d.report.status + ' · ' + relTime(d.report.at) + ']\n\n' + d.report.message
    } else {
      report.classList.add('empty')
      report.textContent = '还没有汇报'
    }

    var inputs = document.getElementById('ticket-inputs')
    var list = Array.isArray(d.inputs) ? d.inputs : []
    if (!list.length) {
      emptyRow(inputs, '没有插过话')
    } else {
      clear(inputs)
      list.forEach(function (i) {
        var item = el('li', 'stack')
        var head = el('span', 'row-head')
        head.appendChild(el('span', 'time', relTime(i.at)))
        head.appendChild(el('span', i.from === 'person' ? 'source' : 'reason', i.from === 'person' ? '人' : 'Router'))
        if (i.urgent) head.appendChild(el('span', 'needs', '插话'))
        item.appendChild(head)
        item.appendChild(el('div', 'body', i.text))
        inputs.appendChild(item)
      })
    }

    renderEffects(document.getElementById('ticket-effects'), d.effects, '没有排队消息')
  }

  function renderEffects(node, effects, emptyText) {
    var list = Array.isArray(effects) ? effects : []
    if (!list.length) {
      emptyRow(node, emptyText)
      return
    }
    clear(node)
    list.forEach(function (e) {
      var item = el('li', 'stack')
      var head = el('span', 'row-head')
      head.appendChild(el('span', 'time', relTime(e.createdAt)))
      head.appendChild(el('span', 'source', e.kind))
      head.appendChild(el('span', 'reason', '第 ' + e.attempts + ' 次'))
      if (e.dead) head.appendChild(el('span', 'dead', '已放弃'))
      item.appendChild(head)
      if (e.lastError) item.appendChild(el('div', 'err', e.lastError))
      item.appendChild(el('div', 'body', e.text))
      node.appendChild(item)
    })
  }

  function renderDead(dead) {
    document.getElementById('page-title').textContent = '死信'
    backLink.hidden = false
    var list = document.getElementById('dead-list')
    if (!Array.isArray(dead) || !dead.length) {
      emptyRow(list, '没有死信')
      return
    }
    clear(list)
    dead.forEach(function (e) {
      var item = el('li', 'stack')
      var head = el('span', 'row-head')
      head.appendChild(el('span', 'time', relTime(e.createdAt)))
      head.appendChild(el('span', 'source', e.kind))
      head.appendChild(el('span', 'reason', '第 ' + e.attempts + ' 次'))
      if (e.ticketID) {
        var link = el('a', 'id-link', e.ticketID)
        link.href = '/ticket/' + encodeURIComponent(e.ticketID)
        head.appendChild(link)
      }
      head.appendChild(el('span', 'dead', '已放弃'))
      item.appendChild(head)
      if (e.lastError) item.appendChild(el('div', 'err', e.lastError))
      item.appendChild(el('div', 'body', e.text))
      list.appendChild(item)
    })
  }

  function setConnected(ok) {
    connBanner.hidden = ok
  }

  function getJSON(url) {
    return fetch(url, { cache: 'no-store', headers: { accept: 'application/json' } }).then(function (res) {
      if (res.status === 404) throw new Error('not found')
      if (!res.ok) throw new Error('HTTP ' + res.status)
      return res.json()
    })
  }

  function refresh() {
    var url = mode === 'ticket'
      ? '/api/ticket/' + encodeURIComponent(ticketID)
      : (mode === 'dead' ? '/api/dead' : '/api/board')

    getJSON(url)
      .then(function (data) {
        if (mode === 'ticket') renderTicket(data)
        else if (mode === 'dead') renderDead(data.dead)
        else renderBoard(data)
        setConnected(true)
      })
      .catch(function (error) {
        // 刷新失败不清空已有内容，只显示提示，下一轮继续重试。
        setConnected(false)
        if (error && error.message === 'not found' && mode === 'ticket') {
          document.getElementById('page-title').textContent = '找不到这个工单'
          emptyRow(document.getElementById('ticket-inputs'), '工单不存在：' + ticketID)
        }
      })
  }

  // 只显示当前路径对应的视图。
  if (mode === 'ticket') {
    document.getElementById('board-view').hidden = true
    document.getElementById('ticket-view').hidden = false
  } else if (mode === 'dead') {
    document.getElementById('board-view').hidden = true
    document.getElementById('dead-view').hidden = false
  }

  refresh()
  setInterval(refresh, mode === 'board' ? 2000 : 3000)
})()
</script>
</body>
</html>`