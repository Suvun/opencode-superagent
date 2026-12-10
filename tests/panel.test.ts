/**
 * 面板的内联脚本没有类型检查，也没法在 CI 里开浏览器。
 * 这里用一个最小假 DOM 把脚本真跑一遍：抓运行时错误、抓渲染缺字段。
 *
 * 它已经抓到过一个真 bug：死信页想链回工单，但 `EffectView` 里漏了 `ticketID`。
 */
import { readFileSync } from "node:fs"
import { createContext, runInContext } from "node:vm"

import { describe, expect, it } from "vitest"

interface FakeNode {
  tagName: string
  className: string
  textContent: string
  hidden: boolean
  title: string
  href: string
  colSpan: number
  children: FakeNode[]
  firstChild: FakeNode | null
  nodeType: number
  classList: { add(): void; remove(): void }
  appendChild(child: FakeNode): FakeNode
  removeChild(child: FakeNode): FakeNode
  innerHTML: string
}

function makeNode(tag = "div"): FakeNode {
  const node: FakeNode = {
    tagName: tag,
    className: "",
    textContent: "",
    hidden: false,
    title: "",
    href: "",
    colSpan: 1,
    children: [],
    firstChild: null,
    nodeType: 1,
    classList: { add() {}, remove() {} },
    appendChild(child) {
      node.children.push(child)
      node.firstChild = node.children[0] ?? null
      return child
    },
    removeChild(child) {
      node.children = node.children.filter((each) => each !== child)
      node.firstChild = node.children[0] ?? null
      return child
    },
    get innerHTML() {
      return html.get(node) ?? ""
    },
    set innerHTML(value: string) {
      html.set(node, value)
    },
  }
  return node
}

const html = new WeakMap<FakeNode, string>()

/** 把节点树里的文字摊平，方便断言「页面上有没有这句话」。 */
function text(node: FakeNode | undefined | null): string {
  if (!node) return ""
  const parts: string[] = []
  // 真实 DOM 里 textContent 和子节点可以并存（先赋值再 appendChild），这里也要一起摊平。
  if (node.textContent) parts.push(String(node.textContent))
  const inner = html.get(node)
  if (inner) parts.push(inner.replace(/<[^>]+>/g, " "))
  for (const child of node.children) parts.push(text(child))
  return parts.join(" ")
}

/** 从 server.ts 里取出内联脚本，保证测的就是真正发出去的那份。 */
function panelScript(): string {
  const source = readFileSync(new URL("../src/host/server.ts", import.meta.url), "utf8")
  const startMarker = "const PANEL_HTML = `"
  const start = source.indexOf(startMarker)
  const end = source.indexOf("</html>`")
  if (start < 0 || end < 0) throw new Error("没找到 PANEL_HTML，抽取脚本失败")
  const panel = source.slice(start + startMarker.length, end)
  const match = /<script>([\s\S]*?)<\/script>/.exec(panel)
  if (!match?.[1]) throw new Error("面板里没有内联脚本")
  return match[1]
}

const NOW = Date.now()

const BOARD = {
  paused: false,
  tickets: [
    { id: "T-1", title: "示例", state: "attention", updatedAt: NOW - 60_000, needsPerson: true },
  ],
  queue: { pending: 2, dead: 1 },
  receipts: [
    { at: NOW, title: "PR 有新评论", source: "github", accepted: true, reason: "交给模型判断" },
  ],
}

const EFFECT = {
  id: "e1",
  kind: "wake",
  ticketID: "T-1",
  attempts: 5,
  nextAt: NOW,
  createdAt: NOW - 30_000,
  lastError: "会话不存在",
  text: "一条没送到的消息",
  dead: true,
}

const TICKET = {
  id: "T-1",
  title: "示例工单",
  state: "attention",
  request: "把重试逻辑改成幂等",
  workerSessionID: "ses_w",
  createdAt: NOW - 120_000,
  updatedAt: NOW - 60_000,
  report: { status: "question", message: "需要你确认：要不要顺带加唯一约束？\n第二行内容" },
  inputs: [{ at: NOW - 90_000, from: "person", urgent: true, text: "顺便加个索引" }],
  effects: [EFFECT],
}

const ELEMENT_IDS = [
  "page-title",
  "back",
  "conn",
  "board-view",
  "ticket-view",
  "dead-view",
  "stats",
  "tickets",
  "receipts",
  "ticket-meta",
  "ticket-report",
  "ticket-inputs",
  "ticket-effects",
  "dead-list",
] as const

/** 在假 DOM 里按给定路径跑一遍面板脚本，返回可断言的节点与请求记录。 */
async function renderAt(pathname: string, board: unknown = BOARD): Promise<{
  node(id: string): FakeNode
  calls: string[]
}> {
  const nodes = new Map<string, FakeNode>()
  const calls: string[] = []
  // 页面里的元素是静态 HTML 就存在的，先建好，断言时就不用区分「没被碰过」和「不存在」。
  for (const id of ELEMENT_IDS) nodes.set(id, makeNode())

  const document = {
    getElementById: (id: string) => {
      if (!(ELEMENT_IDS as readonly string[]).includes(id)) {
        throw new Error(`脚本取用了不存在的元素 #${id}`)
      }
      if (!nodes.has(id)) nodes.set(id, makeNode())
      return nodes.get(id)!
    },
    createElement: (tag: string) => makeNode(tag),
  }

  const fetchStub = (url: string) => {
    calls.push(url)
    const body = url.includes("/api/ticket/") ? TICKET : url.includes("/api/dead") ? { dead: [EFFECT] } : board
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) })
  }

  const context = createContext({
    document,
    fetch: fetchStub,
    location: { pathname },
    setInterval: () => 0,
    Date,
    Math,
    String,
    Array,
    isFinite,
    encodeURIComponent,
    decodeURIComponent,
    console,
  })

  runInContext(panelScript(), context)
  // refresh() 是异步的，等一轮微任务 + 定时器。
  await new Promise((resolve) => setTimeout(resolve, 30))

  return {
    node: (id: string) => {
      const node = nodes.get(id)
      if (!node) throw new Error(`脚本没有渲染 #${id}`)
      return node
    },
    calls,
  }
}

describe("面板脚本", () => {
  it("首页渲染工单、状态、事件，工单 ID 链到详情页", async () => {
    const view = await renderAt("/")
    expect(view.calls).toContain("/api/board")
    expect(view.node("board-view").hidden).toBe(false)

    const stats = text(view.node("stats"))
    expect(stats).toContain("运行中")
    expect(stats).toContain("2")
    expect(view.node("stats").innerHTML).toContain('href="/dead"')

    const rows = view.node("tickets").children
    expect(rows).toHaveLength(1)
    expect(rows[0]?.className).toBe("needs-person")
    expect(rows[0]?.children[0]?.children[0]?.href).toBe("/ticket/T-1")
    expect(text(rows[0])).toContain("需要人")

    expect(view.node("receipts").children).toHaveLength(1)
    expect(text(view.node("receipts"))).toContain("PR 有新评论")
  })

  it("投机工单、dropped 状态和「本会提前做」都显示出来", async () => {
    const view = await renderAt("/", {
      ...BOARD,
      tickets: [{ id: "T-2", title: "登录 500", state: "dropped", updatedAt: NOW, needsPerson: false, speculative: true }],
      receipts: [{ ...BOARD.receipts[0], wouldSpeculate: { at: NOW, reason: "命中规则 1" } }],
    })
    const row = view.node("tickets").children[0]
    expect(text(row)).toContain("投机")
    expect(text(row)).toContain("dropped")
    expect(row?.children[2]?.children[0]?.className).toBe("state state-dropped")
    expect(text(view.node("receipts"))).toContain("本会提前做：命中规则 1")
  })

  it("详情页渲染元信息、汇报全文、插话与队列消息", async () => {
    const view = await renderAt("/ticket/T-1")
    expect(view.calls).toContain("/api/ticket/T-1")
    expect(view.node("board-view").hidden).toBe(true)
    expect(view.node("back").hidden).toBe(false)

    const meta = text(view.node("ticket-meta"))
    for (const expected of ["示例工单", "attention", "ses_w", "把重试逻辑改成幂等"]) {
      expect(meta).toContain(expected)
    }

    expect(view.node("ticket-report").textContent).toContain("要不要顺带加唯一约束")
    expect(view.node("ticket-report").textContent).toContain("第二行内容")

    const inputs = text(view.node("ticket-inputs"))
    expect(inputs).toContain("顺便加个索引")
    expect(inputs).toContain("人")

    const effects = text(view.node("ticket-effects"))
    expect(effects).toContain("会话不存在")
    expect(effects).toContain("已放弃")
  })

  it("死信页渲染失败原因、正文，并链回对应工单", async () => {
    const view = await renderAt("/dead")
    expect(view.calls).toContain("/api/dead")
    expect(view.node("back").hidden).toBe(false)

    const dead = text(view.node("dead-list"))
    expect(dead).toContain("一条没送到的消息")
    expect(dead).toContain("会话不存在")

    const head = view.node("dead-list").children[0]?.children[0]
    const link = head?.children.find((child) => child.tagName === "a")
    expect(link?.href).toBe("/ticket/T-1")
  })
})
