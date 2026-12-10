# OpenCode V2 API notes (verified)

Everything here was checked against a running host, not read off the docs.
Host: OpenCode v2.5.0, `@opencode/plugin` 2.5.0, macOS.

## How to probe

```sh
# local plugin dir: opencode.json  { "plugins": ["./"] }
/Applications/OpenCode.app/Contents/Resources/opencode-cli \
  run "ok" --standalone -m anthropic/claude-haiku-4-5
```

Use a model that hangs (e.g. an unreachable LAN provider) when you want the
process to stay alive long enough to write a probe file; a bogus model drains
and shuts down in a few seconds.

## Session API

`ctx.session.create(input?)` → `Session.Info`

```ts
SessionCreateInput = {
  id?, parentID?, title?, agent?, model?, location?, metadata?, permissions?
}
Session.Info = { id, projectID, cost, tokens, time, title, location }
```

- `id` is `ses_...`. There is **no** `directory` field; location is an object.
- `parentID` links a child session. **Not used for workers** — a child inherits
  the parent's permissions and counts as a subagent; see "Child sessions inherit
  the creator's permissions" below. Workers are top-level sessions.
- `permissions` takes a `Ruleset`: `[{ action, resource, effect: "allow"|"deny"|"ask" }]`.

`ctx.session.move({ sessionID, directory, delivery? })` → void. Verified.

`ctx.session.prompt({ sessionID, text, delivery?, resume?, files?, agents?, skills?, metadata? })`
→ `SessionInbox.User`. `delivery` is `"steer" | "queue"`.

`ctx.session.synthetic({ sessionID, text, description?, delivery?, resume? })`
→ `SessionInbox.Synthetic`. Default delivery observed: `"steer"`.
This is the "inject without starting a turn" primitive.

`ctx.session.interrupt({ sessionID })`, `remove({ sessionID })`,
`instructions.entry.put({ sessionID, key, value })` — all verified.

## Fixed session ids

`session.create({ id: "ses_..." })` **honours the id you pass**; it does not
require a generated one. `session.get({ sessionID })` finds it by that id. (Creating a second session
with an id already in use is untested — avoid relying on it.) This makes
"derive the id from the workspace, look it up, create if missing" viable
without any separate registry of session ids.

`session.list({ directory, limit })` returns sessions for a project; the
Router session is identified by its derived id, not by title.

## Tools

```ts
await ctx.tool.transform((editor) => {
  editor.namespace({ name: "superagent", description: "..." })
  editor.add({
    name: "delegate",
    description: "...",
    input: { type: "object", properties: { ... }, required: [...], additionalProperties: false },
    options: { namespace: "superagent" },   // ← required for the prefix
    execute: async (input, context) => ({ content: "..." }),
  })
})
```

- **`editor.namespace(...)` alone does not prefix anything.** Without
  `options: { namespace: "superagent" }` the tool keeps its bare name
  (`delegate`, `report`), which risks collisions. With it the effective id is
  `superagent_delegate`.
- `input` accepts a plain JSON Schema, an Effect `Schema`, or a Standard Schema.
- `execute(input, context)` returns `{ content: string | Content[] }`.
  `context` carries `sessionID`, `agent`, `messageID`, `id`, `signal`, `progress`.
- Tools are visible in `ctx.tool.list()` only after the transform has been
  applied; reading immediately in `setup` can come back empty.

## Agents

`ctx.agent.list()` → **`{ location, data }`**, not a bare array.

`editor.update(id, fn)` creates the agent when the id is absent:

```ts
editor.update("super-router", (agent) => {
  agent.description = "..."
  agent.mode = "primary"          // "primary" | "subagent" | "all"
  agent.system = "..."
  agent.permissions = [{ action: "shell", resource: "*", effect: "deny" }]
})
```

Verified: the agent appears in `agent.list().data`.

## Permission actions (V2)

Built-in: `edit`, `shell`, `read`, `external_directory`, `execute`, `skill`,
`subagent`, plus `opencode_*` for MCP resources. V1 names (`bash`, `task`) are
gone.

## Interrupting a running session

`session.interrupt({ sessionID, resume? })` → `{ interrupted: boolean }`.

Verified: on an **idle** session and on a **non-existent** session it resolves
`{ interrupted: false }` instead of throwing. So it is safe to call
unconditionally, but `false` means "nothing was running" — do not report a stop
as if work had been interrupted.

**`session.active()` and `session.background()` are NOT exposed to plugins.**
They exist on `SessionApi`, but the plugin's `SessionDomain` is a `Pick` that
omits them, so a plugin cannot ask "what is running right now".

To know whether a session is running, subscribe to the event stream instead:

- `session.status` — `status.type` is `"idle" | "busy" | "retry"`
- `session.idle` — fires when a session goes idle

`ctx.event.subscribe({ types: ["session.status"] })`, or the
`session.hook("experimental.idle")` hook, which receives
`{ sessionID, background }`.

`resume` semantics are untested.

`session.get` 对「不存在」的报错文本没有公开契约。`src/host/recover.ts` 用正则
`not.?found|no such|missing|does not exist` 判断，判不出就跳过本轮而不是标失败——
宁可这一轮不恢复，也不要把健康工单永久标成 failed（failed 之后没有逻辑会再救它）。

## Child sessions inherit the creator's permissions

Verified: `session.create({ parentID })` makes the child **inherit the parent's
session ruleset**. A worker created under the Router therefore inherits
`shell/edit/execute/subagent: deny` and can do nothing.

Passing `permissions` explicitly on the child **overrides** the inherited rules:

| case | `assert(shell)` on the child |
| --- | --- |
| child of a deny-all parent, no `permissions` | `Permission denied: shell` |
| child of the same parent, `permissions: [{ shell, "*", allow }]` | resolves |
| no `parentID`, `agent: "build"` | resolves |

`parentID` also has two side effects that made it unusable here:

- the child counts as a **subagent**, so it hits the host's nesting depth limit
  (1) and cannot spawn its own subagents;
- the host pushes its **own** "subagent completed" synthetic message into the
  parent, duplicating our `report`.

So workers are created **without** `parentID`. The cost is that they appear as
top-level sessions in the session list.

## Permissions

`ctx.permission.assert({ sessionID, action, resources })` evaluates a session's
ruleset without needing a model turn. A `deny` rule rejects immediately with
`Tool.Error: Permission denied: <action>` — it does **not** prompt.

Verified on the Router session created by this plugin:

| action | result |
| --- | --- |
| `shell` | `Permission denied: shell` |
| `edit` | `Permission denied: edit` |
| `execute` | `Permission denied: execute` |
| `subagent` | 架构上同样需要，未单独断言（`subagent` 是 V2 里把 `task` 改名后的动作） |

Control: a session created with `{ action: "probe_ok", effect: "allow" }`
resolves `assert` normally, so the check discriminates rather than always
rejecting.

`session.switchModel({ sessionID, model: { providerID, id } })` resolves.

## Intercepting a tool call

`ToolHooks` (`execute.before` / `execute.after`) callbacks return
`Promise<void> | void` — they **observe** a call and cannot veto it or replace
its result.

The only interception point is the tool transform itself: `editor.update` hands
you a mutable tool, so you can wrap `execute`.

```ts
await ctx.tool.transform((editor) => {
  const original = editor.get("shell")?.execute
  if (!original) return
  editor.update("shell", (tool) => {
    tool.execute = (async (input, context) => {
      if (shouldBlock(input, context)) return { content: "refused: ..." }
      return original(input, context)
    }) as typeof tool.execute
  })
})
```

Not exercised in this repo: testing it requires a real tool call, which needs a
model turn. Prefer a permission rule whenever the condition is expressible as
`action` + `resource` (whole-value wildcards such as `git push *`); reach for
the wrapper only when the decision depends on the call's arguments.

## Storage and queue behaviour

Verified in this repo, not host API facts:

- `ctx.storage` prefix scanning (`scan({ prefix })`) is enough to build a
  durable work queue without SQLite; keys are `ticket/`, `effect/`, `state/`.
- Retry backoff is our own logic (2s→60s, 5 attempts). Dead effects are kept
  rather than deleted so `superagent_health` can show them.
- Recovery only resumes tickets in state `open`. `attention` means a person owes
  a decision, so waking it on startup would answer on their behalf.

## 只读过类型定义的接口（未运行验证）

下面这些是这次改动用到的宿主接口，**全部来自 `@opencode/plugin` 2.5.0 的类型定义和注释，没有在运行中的宿主上验证过**。
和本文开头「Everything here was checked against a running host」不同，别当成已验证。

**`ctx.session.hook("experimental.idle", cb)`**（`src/host/watch.ts`）

- 会话做完模型工作、且没有待处理输入、即将空闲时触发。对所有会话都触发（Router、用户自己的会话也会），要自己认出是不是 worker。
- 会话被中断、模型调用失败、或只做了控制类工作（比如手动 compaction）之后**不触发**。
- 入参带 `background`：还在跑的后台工作，每项有所属 `sessionID`（空闲的会话自己，或它的子代理）。
  自己名下的 shell/子代理跑完会把它叫醒、钩子再来一次；子代理名下的只会叫醒子代理，只作参考。
- 钩子里投入的输入（比如一条 synthetic 消息）会在同一次执行里跑，会话不会先变空闲。
- 标着 Experimental。

**`delivery: "steer" | "queue"`**（`session.prompt`）

- 目标会话正在跑时：`steer` 在它当前这一步结束后送到，`queue` 等它整个回合结束才送到；会话空闲时两者没区别。
- `tell` 用 `steer`，汇报投给 Router 用 `queue`。

**`ctx.worktree.create({ projectID, from?, branch?, directory?, name? })`**（`src/host/workspace.ts`）

- 返回值里的 `directory` 是实际建出的目录（宿主允许插件替换 worktree 策略，不一定等于传入的 `directory`）。
- `branch` 是起点 ref，不是新分支的名字。
- 派单半路失败时代码用 `ctx.worktree.remove({ projectID, directory, force: true })` 收掉刚建的工作树。
  这两处调用都用了类型断言（`as never`），参数字段名没经过类型检查。

**`ctx.command.transform((editor) => editor.add({ name, description, execute }))`**（`src/index.ts` 的 `/super-router`）

- 注册一条斜杠命令。`execute` 收到 `{ sessionID, prompt, delivery }`：在哪个会话里敲的、敲了什么（`prompt.text`）。
- 返回 `Promise<void>`，没有直接回话的通道；这里用 `session.synthetic` 把结果写回那个会话。

**`session.update({ sessionID, title?, permissions?, archived?, metadata? })`**

- 类型上可以给已有会话换 `permissions`。接管一个会话当 Router 时用它把 deny 规则写到会话上；
  投机工单被 Router 接手后也用它把 worker 会话的权限换回普通 worker 的（去掉 `git push*` / `gh *` 的 deny）。
  已验证过的只有建会话时传 `permissions`（见上文）；**更新已有会话的权限是否即时生效没验证**。

**`session.create({ location: { directory } })`**：把会话建在指定目录里。`isolation: "worktree"` 时 worker 会话这样建在自己的工作树里。

**`ctx.event.subscribe({ types, signal?, onActivity? })`**（`src/host/activity.ts`）

- 返回 `AsyncIterable`。`types: ["session.status"]` 时事件形如
  `{ type: "session.status", data: { sessionID, status } }`；按类型定义，选中的类型之外还可能混进 `server.connected`，
  代码按 `type` 过滤。
- `status` 是 `{ type: "idle" } | { type: "busy" } | { type: "retry", attempt, message, next, action? }`（client 的 `SessionStatus`）。
- `signal` 是 `AbortSignal`，插件清理时 abort；宿主是否据此结束迭代没验证，所以清理时最多等 100ms 就走。
- 订阅失败（没有 `ctx.event`、调用抛错）只记日志，`health` 的 `watchdog.status_listener` 会是 `false`。
- 没验证的：中断、模型调用失败时是否真的会推一条 `idle`；它和 `experimental.idle` 钩子谁先到。

**`ctx.session.context({ sessionID })`**（`superagent_worker_trace`）

- 返回 `SessionMessageInfo[]`：按 `type` 区分的联合，`user` / `synthetic` / `system` / `skill` 有 `text`；
  `shell` 有 `command`、`status`、`output.output`；`assistant` 有 `content: Array<text | reasoning | tool>`，
  `tool` 有 `name` 和 `state`（`streaming` / `running` / `completed` / `error`，`completed` 带 `content`，`error` 带 `error`）；
  `idle` 有 `outcome: "succeeded" | "failed" | "interrupted"`。
- 摘要函数每一步都按「形状可能不是这样」写：认不出的退回 `JSON.stringify` 截断，不抛错。
- 类型注释没说它返回的是全部历史还是压缩后实际送给模型的那部分。

## Not verified yet

- End-to-end `delegate → worker runs → report → router wakes` ran once on a
  real model (2026-12-09, see BACKLOG.md「已验证端到端」), on the code before
  the `steer` / idle-hook / worktree changes. Not re-run since.
- Everything in「只读过类型定义的接口」above.
- Whether prompting a parent session from inside a child's tool call can
  deadlock.
- Whether `create({ model })` on a worker session actually pins that model.
