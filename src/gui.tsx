/**
 * 侧栏面板：把工单总览嵌进桌面端会话的侧边区域，不再需要另开浏览器。
 *
 * 这一份是插件的 GUI 半边，由 `vite.config.ts` 打成 `dist/gui-experimental.cjs`，
 * 宿主通过包里的 `./gui-experimental` 导出加载。数据仍然走本地 HTTP（服务端插件起的那个），
 * 因为 GUI 运行在桌面窗口里，拿不到服务端插件的存储。
 */
import { Command, Panel, Plugin, TitlebarItem, type PanelTab } from "@opencode/plugin/gui"
import { createSignal, For, onCleanup, Show } from "solid-js"
import { createStore, reconcile } from "solid-js/store"

import { DEFAULT_PORT } from "./core/port.js"
import { routerEntry, routerLabel } from "./gui-router.js"
import { markWorkersViewed, type ViewClient } from "./gui-viewed.js"

/** 全局只有一个调度服务，端口和服务端取自同一个常量（`src/core/port.ts`）。 */
const BASE_URL = `http://127.0.0.1:${DEFAULT_PORT}`

interface BoardTicket {
  id: string
  title: string
  state: string
  updatedAt: number
  needsPerson: boolean
  /** 项目目录名。全局 Router 之前的工单没有。 */
  project?: string
}

interface BoardReceipt {
  at: number
  title: string
  source: string
  accepted: boolean
  reason: string
}

interface BoardData {
  /** 现在的 Router 会话 id。 */
  router?: string | null
  paused: boolean
  tickets: BoardTicket[]
  queue: { pending: number; dead: number }
  receipts: BoardReceipt[]
}

interface EffectView {
  id: string
  kind: string
  ticketID: string | null
  attempts: number
  nextAt: number
  createdAt: number
  lastError: string | null
  text: string
  dead: boolean
}

interface TicketDetail {
  id: string
  title: string
  state: string
  request: string
  workerSessionID: string
  createdAt: number
  updatedAt: number
  report: { status: string; message: string; at: number } | null
  inputs: { at: number; from: string; urgent: boolean; text: string }[]
  effects: EffectView[]
}

async function getJSON<T>(path: string, base: string): Promise<T> {
  // Node 的 fetch 类型里没有 cache 选项，缓存头由服务端 no-store 保证。
  const res = await fetch(base + path)
  if (!res.ok) throw new Error("HTTP " + res.status)
  return (await res.json()) as T
}

function relTime(ts: number): string {
  const diff = Date.now() - ts
  if (!Number.isFinite(diff) || diff < 0) return "刚刚"
  const minutes = Math.floor(diff / 60_000)
  if (minutes < 1) return "刚刚"
  if (minutes < 60) return minutes + " 分钟前"
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return hours + " 小时前"
  return Math.floor(hours / 24) + " 天前"
}

const stateColor: Record<string, string> = {
  open: "#58a6ff",
  attention: "#f0883e",
  done: "#3fb950",
  failed: "#f85149",
  stopped: "#8b949e",
  // 只会出现在旧数据里（投机执行已经移除）。
  dropped: "#6e7681",
}

const card = {
  border: "1px solid #21262d",
  "border-radius": "8px",
  background: "#161b22",
  padding: "10px 12px",
  "margin-bottom": "8px",
  "font-size": "12px",
}

const muted = { color: "#8b949e" }
const mono = { "font-family": "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" }

function StateBadge(props: { state: string }) {
  return (
    <span style={{ color: stateColor[props.state] ?? "#c9d1d9", "font-weight": 600 }}>
      {props.state}
    </span>
  )
}

function EffectList(props: { effects: EffectView[]; empty: string }) {
  return (
    <Show when={props.effects.length > 0} fallback={<div style={muted}>{props.empty}</div>}>
      <For each={props.effects}>
        {(effect) => (
          <div style={card}>
            <div style={{ display: "flex", gap: "8px", "flex-wrap": "wrap" }}>
              <span style={muted}>{relTime(effect.createdAt)}</span>
              <span style={{ color: "#58a6ff" }}>{effect.kind}</span>
              <span style={muted}>第 {effect.attempts} 次</span>
              <Show when={effect.dead}>
                <span style={{ color: "#f85149", "font-weight": 600 }}>已放弃</span>
              </Show>
            </div>
            <Show when={effect.lastError}>
              <div style={{ color: "#f85149", "margin-top": "4px" }}>{effect.lastError}</div>
            </Show>
            <div style={{ "white-space": "pre-wrap", "word-break": "break-word", "margin-top": "4px" }}>
              {effect.text}
            </div>
          </div>
        )}
      </For>
    </Show>
  )
}

/**
 * 定时拉一份数据，给面板用。
 *
 * 不用 createResource：资源每次 refetch 都会重新进入 loading，宿主外层的 Suspense 随之退回
 * fallback——整个会话区域先变空再画回来，每隔两三秒闪一下（2026-12-10 真机上见到）。
 * 这里只在新数据到了之后替换，并按 id 合并（reconcile），没变的行连 DOM 都不动。
 */
function createPoll<T extends object>(fetcher: () => Promise<T>, intervalMs: number) {
  const [state, setState] = createStore<{ value?: T }>({})
  const [failed, setFailed] = createSignal(false)
  let alive = true
  const run = async (): Promise<void> => {
    try {
      const value = await fetcher()
      if (!alive) return
      setState("value", reconcile(value as never, { key: "id" }) as never)
      setFailed(false)
    } catch {
      if (alive) setFailed(true)
    }
  }
  void run()
  const timer = setInterval(() => void run(), intervalMs)
  onCleanup(() => {
    alive = false
    clearInterval(timer)
  })
  return { value: (): T | undefined => state.value as T | undefined, failed }
}

function TicketDetailView(props: { id: string; base: string; onBack: () => void }) {
  const poll = createPoll(() => getJSON<TicketDetail>("/api/ticket/" + encodeURIComponent(props.id), props.base), 3000)
  const detail = Object.assign(() => poll.value(), {
    get error() {
      return poll.failed()
    },
  })

  return (
    <div>
      <button type="button" onClick={props.onBack} style={{ ...card, cursor: "pointer", width: "100%" }}>
        ← 返回总览
      </button>
      <Show when={detail()} fallback={<div style={muted}>{detail.error ? "读不到这个工单" : "加载中…"}</div>}>
        {(data: () => TicketDetail) => (
          <div>
            <div style={card}>
              <div style={{ "font-weight": 600, "margin-bottom": "4px" }}>{data().title}</div>
              <div style={{ display: "flex", gap: "8px", "flex-wrap": "wrap" }}>
                <span style={{ ...mono, ...muted }}>{data().id}</span>
                <StateBadge state={data().state} />
                <span style={muted}>{relTime(data().updatedAt)}</span>
              </div>
              <div style={{ ...muted, "margin-top": "6px" }}>请求</div>
              <div style={{ "white-space": "pre-wrap", "word-break": "break-word" }}>{data().request}</div>
              <div style={{ ...muted, "margin-top": "6px" }}>worker 会话</div>
              <div style={{ ...mono, ...muted }}>{data().workerSessionID}</div>
            </div>

            <div style={{ ...muted, margin: "12px 0 6px" }}>汇报全文</div>
            <Show
              when={data().report}
              fallback={<div style={{ ...card, ...muted }}>还没有汇报</div>}
            >
              {(report: () => NonNullable<TicketDetail["report"]>) => (
                <div style={{ ...card, "white-space": "pre-wrap", "word-break": "break-word" }}>
                  <div style={{ ...muted, "margin-bottom": "6px" }}>
                    {report().status} · {relTime(report().at)}
                  </div>
                  {report().message}
                </div>
              )}
            </Show>

            <div style={{ ...muted, margin: "12px 0 6px" }}>投给 worker 的输入</div>
            <Show
              when={data().inputs.length > 0}
              fallback={<div style={{ ...card, ...muted }}>没有插过话</div>}
            >
              <For each={data().inputs}>
                {(input) => (
                  <div style={card}>
                    <div style={{ display: "flex", gap: "8px" }}>
                      <span style={muted}>{relTime(input.at)}</span>
                      <span style={{ color: "#58a6ff" }}>{input.from === "person" ? "人" : "Router"}</span>
                      <Show when={input.urgent}>
                        <span style={{ color: "#f0883e" }}>插话</span>
                      </Show>
                    </div>
                    <div style={{ "white-space": "pre-wrap", "word-break": "break-word", "margin-top": "4px" }}>
                      {input.text}
                    </div>
                  </div>
                )}
              </For>
            </Show>

            <div style={{ ...muted, margin: "12px 0 6px" }}>队列消息</div>
            <EffectList effects={data().effects} empty="没有排队消息" />
          </div>
        )}
      </Show>
    </div>
  )
}

function Board() {
  const base = () => BASE_URL
  const [selected, setSelected] = createSignal<string | null>(null)
  const boardPoll = createPoll(() => getJSON<BoardData>("/api/board", base()), 2500)
  const deadPoll = createPoll(() => getJSON<{ dead: EffectView[] }>("/api/dead", base()), 2500)
  // 保持原来 resource 的读法：board() 取值，board.error 表示读失败。
  const board = Object.assign(() => boardPoll.value(), {
    get error() {
      return boardPoll.failed()
    },
  })
  const dead = Object.assign(() => deadPoll.value(), {
    get error() {
      return deadPoll.failed()
    },
  })
  const [showDead, setShowDead] = createSignal(false)

  return (
    <Show
      when={!selected()}
      fallback={<TicketDetailView id={selected()!} base={base()} onBack={() => setSelected(null)} />}
    >
      <div>
        <Show when={board()} fallback={<div style={muted}>{board.error ? "读不到面板数据（服务没起？）" : "加载中…"}</div>}>
          {(data: () => BoardData) => (
            <div>
              <div style={{ display: "flex", gap: "6px", "flex-wrap": "wrap", "margin-bottom": "10px" }}>
                <span style={card}>
                  {data().paused ? "已暂停" : "运行中"}
                </span>
                <span style={card}>待投递 {data().queue.pending}</span>
                <span style={{ ...card, cursor: "pointer" }} onClick={() => setShowDead(!showDead())}>
                  死信 {data().queue.dead}
                </span>
                <span style={card}>工单 {data().tickets.length}</span>
              </div>

              <Show when={showDead()}>
                <div style={{ ...muted, margin: "12px 0 6px" }}>死信</div>
                <EffectList effects={dead()?.dead ?? []} empty="没有死信" />
              </Show>

              <div style={{ ...muted, margin: "12px 0 6px" }}>工单</div>
              <Show when={data().tickets.length > 0} fallback={<div style={{ ...card, ...muted }}>暂无工单</div>}>
                <For each={data().tickets}>
                  {(ticket) => (
                    <div
                      style={{ ...card, cursor: "pointer", "font-weight": ticket.needsPerson ? 600 : 400 }}
                      onClick={() => setSelected(ticket.id)}
                    >
                      <div style={{ display: "flex", gap: "8px", "flex-wrap": "wrap", "align-items": "baseline" }}>
                        <span style={{ ...mono, ...muted }}>{ticket.id}</span>
                        <span>{ticket.title}</span>
                        <Show when={ticket.project}>
                          <span style={{ ...muted, "font-size": "11px" }}>{ticket.project}</span>
                        </Show>
                        <Show when={ticket.needsPerson}>
                          <span style={{ color: "#f0883e", "font-size": "11px" }}>需要人</span>
                        </Show>
                      </div>
                      <div style={{ display: "flex", gap: "8px", "margin-top": "2px" }}>
                        <StateBadge state={ticket.state} />
                        <span style={muted}>{relTime(ticket.updatedAt)}</span>
                      </div>
                    </div>
                  )}
                </For>
              </Show>

              <div style={{ ...muted, margin: "12px 0 6px" }}>最近事件</div>
              <Show when={data().receipts.length > 0} fallback={<div style={{ ...card, ...muted }}>暂无事件</div>}>
                <For each={data().receipts}>
                  {(receipt) => (
                    <div style={card}>
                      <div style={{ display: "flex", gap: "6px", "flex-wrap": "wrap", "align-items": "baseline" }}>
                        <span style={muted}>{relTime(receipt.at)}</span>
                        <span style={{ color: receipt.accepted ? "#3fb950" : "#f85149" }}>
                          {receipt.accepted ? "接受" : "拒绝"}
                        </span>
                        <span style={{ color: "#58a6ff" }}>{receipt.source}</span>
                        <span>{receipt.title}</span>
                      </div>
                      <div style={{ ...muted, "margin-top": "2px" }}>{receipt.reason}</div>
                    </div>
                  )}
                </For>
              </Show>
            </div>
          )}
        </Show>
      </div>
    </Show>
  )
}

/** 常驻标签：钉在侧栏最前，不参与关闭和拖动。 */
const tab: PanelTab = {
  id: "board",
  title: "Superagent",
  pinned: true,
  closable: false,
}

export default Plugin.define({
  main(ctx) {
    const controller = new AbortController()
    void markWorkersViewed(() => ctx.client as unknown as ViewClient, controller.signal)
    return () => controller.abort()
  },
  setup(ctx) {
    // Router 住在家目录，桌面端按项目列会话：不给个入口，在别的项目里就找不到它。
    const entry = routerEntry({
      board: () => getJSON<BoardData>("/api/board", BASE_URL),
      openTab: (id) => {
        const server = ctx.sessions.current()?.server.id ?? ctx.servers.list()[0]
        if (server) ctx.tabs.open({ server, id }, { focus: true })
      },
      prompt: (sessionID, text) => ctx.client.session.prompt({ sessionID: sessionID as never, text }),
      toast: (title, description, error) =>
        void ctx.toast.show({ title, ...(description ? { description } : {}), ...(error ? { variant: "error" as const } : {}) }),
    })

    // 标题栏按钮：一直在，有要人看的单就带上数。
    const [attention, setAttention] = createSignal(0)
    const poll = async (): Promise<void> => {
      try {
        const board = await getJSON<BoardData>("/api/board", BASE_URL)
        setAttention(board.tickets.filter((t) => t.needsPerson).length)
      } catch {
        // 后台没起来：按钮照样在，点了会提示。
      }
    }
    void poll()
    const timer = setInterval(() => void poll(), 5_000)
    onCleanup(() => clearInterval(timer))

    ctx.add(TitlebarItem, () => ({
      id: "router",
      label: routerLabel(attention()),
      title: "打开 Super Router（全局调度）",
      icon: "comment" as const,
      run: () => void entry.open(),
    }))

    // 命令面板、快捷键和输入框里的 /router：`/router 在 my_note 里整理笔记` 直接交给 Router。
    ctx.add(Command, {
      id: "router",
      title: "打开 Super Router",
      description: "全局调度：派单、看进度都在这里。/router 后面跟话就直接交给它",
      keywords: "superagent router 派单 调度",
      bind: "mod+alt+r",
      slash: { name: "router", arguments: true },
      run: (input) => entry.send(input),
    })

    ctx.add(Panel, {
      id: "board",
      region: "side",
      list: () => [tab],
      // 看板是全局的：哪个项目里打开面板，看到的都是同一份。
      render: () => <Board />,
    })
  },
})
