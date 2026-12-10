/**
 * 侧栏面板：把工单总览嵌进桌面端会话的侧边区域，不再需要另开浏览器。
 *
 * 这一份是插件的 GUI 半边，由 `vite.config.ts` 打成 `dist/gui-experimental.cjs`，
 * 宿主通过包里的 `./gui-experimental` 导出加载。数据仍然走本地 HTTP（服务端插件起的那个），
 * 因为 GUI 运行在桌面窗口里，拿不到服务端插件的存储。
 */
import { Panel, Plugin, type PanelTab } from "@opencode/plugin/gui"
import { createResource, createSignal, For, onCleanup, onMount, Show } from "solid-js"

import { portForDirectory } from "./core/port.js"

/** 服务端给每个工作区派生的端口，和 `src/core/port.ts` 是同一份实现。 */
function baseURL(directory: string | undefined): string {
  if (!directory) return "http://127.0.0.1:7419"
  return `http://127.0.0.1:${portForDirectory(directory)}`
}

interface BoardTicket {
  id: string
  title: string
  state: string
  updatedAt: number
  needsPerson: boolean
  speculative?: boolean
}

interface BoardReceipt {
  at: number
  title: string
  source: string
  accepted: boolean
  reason: string
  wouldSpeculate?: { at: number; reason: string } | null
}

interface BoardData {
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

function TicketDetailView(props: { id: string; base: string; onBack: () => void }) {
  const [detail, { refetch }] = createResource(
    () => props.id,
    (id) => getJSON<TicketDetail>("/api/ticket/" + encodeURIComponent(id), props.base),
  )

  onMount(() => {
    const timer = setInterval(() => void refetch(), 3000)
    onCleanup(() => clearInterval(timer))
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

function Board(props: { directory?: string }) {
  const base = () => baseURL(props.directory)
  const [selected, setSelected] = createSignal<string | null>(null)
  const [board, { refetch }] = createResource(() => getJSON<BoardData>("/api/board", base()))
  const [dead, { refetch: refetchDead }] = createResource(() =>
    getJSON<{ dead: EffectView[] }>("/api/dead", base()),
  )
  const [showDead, setShowDead] = createSignal(false)

  onMount(() => {
    const timer = setInterval(() => {
      void refetch()
      void refetchDead()
    }, 2500)
    onCleanup(() => clearInterval(timer))
  })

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
                        <Show when={ticket.needsPerson}>
                          <span style={{ color: "#f0883e", "font-size": "11px" }}>需要人</span>
                        </Show>
                        <Show when={ticket.speculative}>
                          <span style={{ ...muted, "font-size": "11px" }}>投机</span>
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
                      <Show when={receipt.wouldSpeculate}>
                        <div style={{ color: "#58a6ff", "margin-top": "2px" }}>本会提前做：{receipt.wouldSpeculate?.reason}</div>
                      </Show>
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
  setup(ctx) {
    ctx.add(Panel, {
      id: "board",
      region: "side",
      list: () => [tab],
      render: (props) => <Board directory={props.session.directory} />,
    })
  },
})
