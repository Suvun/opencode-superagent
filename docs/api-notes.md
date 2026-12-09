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
- `parentID` links a child session; used here to group workers under the router.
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

## Not verified yet

- End-to-end `delegate → worker runs → report → router wakes`. The configured
  provider (`192.168.1.200`) was unreachable during setup, so no real model turn
  ran.
- Whether prompting a parent session from inside a child's tool call can
  deadlock.
- Whether `parentID` visibly groups children in the TUI sidebar.
- Whether `create({ model })` on a worker session actually pins that model.
