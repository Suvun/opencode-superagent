# opencode-superagent

**English** | [简体中文](README.zh-CN.md)

**A super-agent on OpenCode.** You talk to one Router only. It does no work itself. It turns your exact words into a ticket,
hands each ticket to a separate worker session, and when the worker reports back, the Router relays the result to you.

Built on the core of *Super-agent Design Exploration* by the DeepSeek Harness team, taking only the three points that matter most:

1. **The Router only dispatches; it does not do the work.** Worker contexts are isolated from each other and report only to the Router, so the Router's context is not flooded with the details of the work.
   This does not rely on the prompt alone: when the Router / Watchdog calls a tool that does work (shell, edit, subagent ...), the call is rejected at the tool layer.
2. **Asynchronous, and you can cut in.** A dispatch returns at once, without waiting for the worker to finish. While the work runs you can add to it (`tell`) or stop it (`stop_ticket`) at any time.
3. **State lives outside the session.** Tickets and messages waiting for delivery are written to disk. Failed deliveries are retried with backoff. After the plugin or the backend restarts, unfinished tickets resume on their own.

Added around these three: a Watchdog that keeps an eye on tickets that are stuck, stopped, or cannot be delivered; automatic model switching for workers / Router / Watchdog when a provider cannot be reached;
a local HTTP event intake and a read-only panel. The rest of the paper (IM intake, proactive push, separation of storage and compute, cross-device) is not done; it is recorded in [BACKLOG.md](./BACKLOG.md).

## Installation

Not yet published to npm. **Install it in the global config** (`~/.config/opencode/opencode.json`), once:

```jsonc
// Global config: install from git
{ "plugins": ["github:starCarlos/opencode-superagent#main"] }
```

Or from the command line, which writes to the global config:

```sh
opencode plugin add github:starCarlos/opencode-superagent#main
```

Then **restart the OpenCode app** (not just the conversation). A Git install is complete: the Router button in the title bar, `/router`,
the sidebar panel and auto-marking workers as read are all included, with no build step on your side. With `#main`, `opencode plugin update` picks up new versions.

Global install is required, not just recommended: the Router lives in its home directory, and its tools come from the plugin instance loaded there.
If the plugin is only installed in some project, the Router session has no dispatch tools. Also don't install a second copy in a project's `opencode.json`:
a plugin with the same name in the project config wins, so that project would run a different version.

## Usage

There is one Router for everything, like dsh-world's "home session": it lives in a fixed home directory (default `~/.local/share/opencode-superagent`,
configurable with the `home` option) that is not any project. You tell it about work in all your projects, and it dispatches workers into the right one.

1. You can reach it from any project (desktop app):
   - Click **⚡ Router** in the title bar (in a narrow window it shows as a speech-bubble icon at the bottom left), or press `Cmd+Alt+R`
     (change it in Settings › Shortcuts), to open the Router session; the button shows a count when tickets need a person.
   - In any session's composer, type `/router do X in my_note`: the text goes straight to the Router, then the Router opens so you can read the reply.
   - Or open the home directory `~/.local/share/opencode-superagent` in OpenCode; the session titled **⚡ Super Router** is the Router.

   <img src="docs/images/router-slash.png" alt="The /router suggestion in the composer" width="480">
   <img src="docs/images/router-button.png" alt="The Router button at the bottom left" width="120">

   The plugin creates it on first start (its id is derived from a hash of the home directory). To use a different one: type `/super-router new` in any session,
   or open a session yourself and type `/super-router here` to make it the Router. See "Routers can be created and replaced" below.
   If it gets moved into some project, the plugin moves it back home on start.
2. Say which project the work is for. It `delegate`s your exact words, and a worker is created in that project's directory and works in its own session
   (a top-level session, not under the Router; the reason is given later).
   The Router knows the projects you have opened in OpenCode (`superagent_projects` lists them) and accepts a name or an absolute path;
   if you didn't say and context doesn't make it clear, it asks you which project.
3. The worker reports with `report`, and the Router relays it to you

## Configuration

```jsonc
{
  "plugins": [
    {
      "package": "./",
      "options": {
        "routerModel": "anthropic/claude-haiku-4-5",
        "workerModel": ["anthropic/claude-sonnet-5", "openai/gpt-5.2"],
        "fallbackModels": ["other-provider/some-model"],
        "maxWorkers": 4,
        "reportLimit": 1200,
        "allowedSenders": ["github:alice", "manual:*"],
        "watchdogModel": "anthropic/claude-haiku-4-5",
        "watchdogIntervalMinutes": 5,
        "stalledMinutes": 20
      }
    }
  ]
}
```

| Option | Default | Description |
|---|---|---|
| `routerModel` | Host default | Use a cheap model for the Router. It only dispatches and relays; the strongest model is not worth it. Can be an array; see "Model failover" |
| `workerModel` | Host default | Use a strong model for workers. This layer decides the quality of the output. Can be an array |
| `fallbackModels` | None | Backup models shared by all three roles, appended after each role's own list. Setting only this also works: normally the host default is used, and it switches only when the default model cannot be reached |
| `failoverAttempts` | 2 | How many consecutive failures on the same model before switching to the next one; rate limiting (429) switches on the first failure |
| `failoverCooldownMinutes` | 10 | How long a failed provider cools down; during the cooldown, new sessions and switches skip it |
| `maxWorkers` | 4 | Maximum number of tasks running at once; when full, `delegate` refuses and lists who holds the slots |
| `reportLimit` | 1200 | Body limit when a report is delivered to the Router. Longer reports are truncated; the full text stays in the ticket |
| `home` | `~/.local/share/opencode-superagent` | Home directory: the Router and Watchdog live here; it doesn't count as a project |
| `port` | 7419 | Port of the local HTTP service (event intake + panel); `0` means do not start it |
| `host` | `127.0.0.1` | Listen address. **By default it listens on this machine only.** Think carefully before changing it to `0.0.0.0` |
| `allowedSenders` | No restriction | Which senders the event intake lets through, written as `"source:sender"` or `"source:*"`. Empty array = nobody is let through; a value of the wrong type is treated as an empty list. See "Event intake" |
| `watchdogModel` | Host default | Model for the Watchdog session. It only reads traces and sends a nudge; a cheap model is enough. Can be an array |
| `watchdogIntervalMinutes` | 5 | How many minutes between signal collections; `0` means no Watchdog (no session is created, no model is woken). The status listener still works. See "Watchdog" |
| `stalledMinutes` | 20 | A worker that keeps running this long with no report and no new input counts as "stuck" |

The old `isolation`, `speculation`, `speculationRules`, `maxSpeculative` and `speculativeMinutes` options have been removed (see "已移除（项目收窄）" (Removed: project narrowed) in BACKLOG).
If your config still has them, nothing breaks: the log gives a warning at startup, and they are ignored.

## Tools

| Tool | Used by | What it does |
|---|---|---|
| `superagent_delegate` | Router | Dispatch. Returns at once, does not wait. `request` holds the user's exact words; external events pass `trigger_id`; `project` picks the project; optional `note` |
| `superagent_projects` | Anyone | List known projects (ones opened in OpenCode), most recent first, with how many tickets are running in each |
| `superagent_tickets` | Anyone | List tickets |
| `superagent_ticket_detail` | Anyone | Full text of one ticket, including the original report text and the inputs that were delivered |
| `superagent_stop_ticket` | Router | End a ticket and interrupt the worker, saying truthfully whether it was actually interrupted |
| `superagent_tell` | Router | Add to a task without interrupting the current step; a `done`/`failed` ticket is reopened and continues |
| `superagent_pause` | Router | Globally pause/resume dispatch and delivery |
| `superagent_health` | Anyone | Concurrency in use, queue backlog, failed deliveries, whether a person is needed |
| `superagent_retry_dead` | Router | Resend deliveries that were given up after 5 attempts |
| `superagent_report` | worker | Report: `progress` / `question` / `done` / `failed` |
| `superagent_router` | All but workers | View, create or replace the Router session (`status` / `new` / `adopt`); the Watchdog can only use `status` |
| `superagent_worker_trace` | All but workers | Summary of a ticket's worker's last few messages (8 by default, at most 20, first 300 characters of each body), plus whether it is now idle/busy/retry and for how long |
| `superagent_escalate` | Watchdog only | Move an unfinished ticket to `attention` and wake the current Router, with the reason attached |
| `superagent_session_read` | Everyone | Read a session referenced with `@session:<id>`. Workers page through its content, and only for sessions their own ticket references; the Router and Watchdog get a summary only (title, directory, message count) |

Tools are registered globally; the host does not hand them out by role. The five tools marked Router in the "Used by" column are always rejected when a worker session calls them
(workers are recognized by session id). Otherwise a worker could pause scheduling, stop other tickets, or push messages into other workers.
The Watchdog session is also recognized by id: it can use `tell` / `stop_ticket` / `retry_dead` and the read-only tools,
but cannot `delegate` or `pause`, and cannot create or replace the Router (the same for the tool and for `/super-router`).

## Sidebar panel

<img src="docs/images/board-panel.png" alt="The Superagent side panel: running, pending, dead-letter and ticket counts, the ticket list and recent events" width="320">

The session sidebar has a permanent **Superagent** tab (pinned first, cannot be closed). Open it for an overview of tickets:
status, queue, ticket list (click in for the full report), input history, dead letters.

**It only appears when the plugin is installed as a package** (from Git, npm or a tarball; following "Installation" above does this).
This is the host's behavior, not our choice. Tested with the same code:
with `plugins: ["./"]` (directory loading) the host reports `features: {server: true}`, with no `gui`;
packed as a tarball and installed via `file:`, it becomes `{server: true, gui: true}`, and only then does the panel load.
The reason is that the desktop main process only reads the `./gui-experimental` export of **installed packages**.

The panel bundle `dist/gui-experimental.cjs` is committed to the repository; a Git install uses it as is, without building.

**When changing this repository's code**: directory loading shows no panel, so install your local code into the global config and try it there:

```sh
pnpm run install:gui   # build the panel bundle → pnpm pack → point this plugin's entry in the global opencode.json at the tarball (keeps options and other plugins; backs up first)
# then restart the OpenCode app (not just the conversation)
```

After this, changes to `src/` do not take effect on their own; rerun `install:gui`. If you change `src/gui*.tsx`, commit the rebuilt `dist/` with it:
`tests/dist.test.ts` rebuilds the bundle from the current source and compares it byte for byte with the committed one, so forgetting fails the test.
The panel's data still goes through the local HTTP interface below — the GUI runs in the desktop window and cannot reach the server plugin's storage.

## Event intake and panel

The plugin starts a small local service (`node:http`, no third-party dependencies) that serves as both the external event intake and a read-only panel.

```sh
# Post an external event
curl -s localhost:7419/trigger -H 'content-type: application/json' -d '{
  "id": "gh-pr-42-c1",
  "source": "github",
  "thread": "pr-42",
  "title": "PR 42 有新的 review 意见",
  "body": "有人指出重试逻辑会把重复请求当成新订单，建议在插入前加唯一约束。",
  "from": "alice",
  "hint": "request"
}'
# → {"status":"accepted","reason":"来源标记为请求"}

# Board
open http://127.0.0.1:7419/
open http://127.0.0.1:7419/ticket/T-xxxx      # one ticket: full report, input history, queued messages
open http://127.0.0.1:7419/dead               # dead letters: messages given up on, with failure reasons

# Machine-readable
curl -s localhost:7419/api/board
curl -s localhost:7419/api/ticket/T-xxxx
curl -s localhost:7419/api/dead
```

The three pages share one inline HTML page; the front end picks the view by path. No external resources, no build step.
(Once the sidebar panel is installed, these three pages are a fallback view; the data interface is exactly the same as the panel's.)
The detail page loads the ticket's **full report** (`reportLimit` truncation only affects the copy delivered to the Router; the full text always stays in the ticket),
the input history delivered to the worker, and the queued messages belonging to this ticket (dead letters are marked, with the failure reason).

Only `body` is required. When `id` is missing it is generated from the source + a fingerprint of the body; `thread` defaults to `id`;
`source` is one of `http`/`github`/`im`/`manual`; `hint` is `request` (the source confirms it is a request) or `noise` (known noise).

Size limits live in the parsing layer, not as an HTTP-layer fallback: body 4096 characters (over that it is rejected outright, not truncated — a request cut in half makes people
think the full content arrived), `title` 60, `id`/`thread`/`from` 200 each.

Admission has two levels. The program filters only on **deterministic conditions**: empty content, `hint: "noise"`, sender not in `allowedSenders`.
Whether the content is worth doing is a semantic judgment and is **always left to the model**. There used to be a rule "reject if shorter than 8 characters"; it has been removed: it would block
a complete Chinese request like "修复登录bug" (fix the login bug). Body length says nothing.

`allowedSenders` is written per source: `"github:alice"` lets one person through, `"manual:*"` lets a whole source through. Events without `from`
can only be let through by `source:*`. Not set = no restriction, which is only suitable when nobody but you can reach the intake. Set to an empty array = nobody is let through.
Set to a non-array type = treated as an empty list (better too strict than quietly open). **Note that `from` is filled in by the caller itself, and the HTTP intake has no authentication** —
the list assumes the adapter posting events to `/trigger` is trusted and fills in `from` truthfully.

The same event (same source + same id) is processed only once; receipts are kept for 7 days. The **original text** of an admitted event is stored under the same dedup key
and expires with the receipt.

When an event is delivered to the Router, it carries an "event number" and inlines the existing tickets on this thread (`thread`) (at most 5: number, short name, status).
The Router decides for itself: if it is about an existing ticket, it `tell`s that ticket; if it is a new thing worth doing, it calls
`superagent_delegate({ trigger_id })` — the worker receives the original event text stored by the system, not the Router's retelling;
if it is not worth doing, it explains the skip in one sentence. The same event can only be dispatched once (it can be dispatched again after that ticket is stopped). The ticket records its `origin`
(source / threadKey / triggerKey). The prompt says plainly "do not dispatch just to look busy", because every ticket takes a concurrency slot and burns tokens.

This is only a small first step toward "subscribe and pass-through": later events **still go through the Router**; there is no thread → session pass-through.

**The plugin runs `setup` only once, when the server process starts.** So after the first install, or after changing the plugin code, you must restart the OpenCode
server/app before the panel and event intake appear; restarting only the conversation is not enough. When the service is not started, the 14 tools still work; there is just no panel.

**Security boundary**: by default it binds only to `127.0.0.1`, with no authentication. Do not expose it directly to the internet. To receive GitHub webhooks, have
`gh webhook forward` or an internal reverse proxy forward them in.

Binding to loopback blocks the outside network, but **does not block web pages in your own browser**. So there are two more gates:

- `/trigger` only accepts `content-type: application/json`; everything else gets 415. `text/plain` is a CORS simple request for browsers:
  no preflight is sent, so any web page could use it to POST to local loopback. Once a write gets in, it means one round of "Router judgment + dispatch",
  and the worker is a session with `shell/edit/execute` fully open — a single page visit turns into command execution on this machine.
  Requiring JSON makes such requests trigger a preflight, and this service sends no CORS headers, so the browser cannot send them.
- `Host` is checked to be a loopback name (`127.0.0.1`/`localhost`/`::1`) or the explicitly bound address, with a matching port; otherwise 403.
  This blocks DNS rebinding: the attacker resolves a domain to `127.0.0.1`, but the `Host` in the request is still the attacker's domain.
  **It applies to all routes, including the panel pages and the read-only `/api/*`**: after rebinding, the attacker's page is same-origin with this service,
  and it can read the ticket request text and full reports through the read endpoints without any CORS headers.

## Parts that are more than wiring

**Model failover.**
When the host hits a connection failure, timeout, rate limit or 5xx, it **retries the same model forever** and never reports a failure. If workers, Router and Watchdog use the same provider,
one outage stalls all three, and nobody is left to tell you "it is stuck". So the plugin hooks into the host's `retry` hook:
when a worker / Router / Watchdog fails `failoverAttempts` times in a row on the same model (the first time for rate limiting),
it calls `switchModel` to the next model in the candidate list that is from a **different provider** and not in cooldown, and has the host retry at once. The failed provider cools down for
`failoverCooldownMinutes` minutes, and newly dispatched tickets skip it during that time. Authentication failures and errors in the request itself do not switch (switching cannot fix them; a person should know).
When no candidate is usable, it leaves the host's retries alone and hands off to the Watchdog's `retrying` signal. Sessions the user opened are not touched.
The `failover` field of `superagent_health` shows the candidates, the providers in cooldown and the last few switches.
Providers are told apart only by provider id: two providers with different ids that go through the same relay address will fail again after a switch, and once past the threshold it keeps moving down the list — it is best to include a candidate that goes through a different route.
Verified on a real host on 2026-12-10: after a switch, the next attempt uses the new model.

**Tool gate for dispatcher sessions.**
The permission rules of the Router / Watchdog deny `shell`/`edit`/`subagent` and so on, but the host appends the rules from the user's global config **after** the agent rules,
and later rules override earlier ones: if the global config has `subagent general allow`, a session that only has the `super-router` agent and no session-level rules really can start subagents and change files (tested).
So the plugin also wraps the host's built-in tools such as `shell`/`edit`/`write`/`execute`/`subagent`: if the caller's agent is `super-router`/`super-watchdog`,
or the session is the current or a replaced Router or Watchdog, it returns a rejection and does not run the tool. If the check itself errors, the call is let through (the permission rules are still the first line).
The `dispatcher_guard` field of `superagent_health` lists which tools were actually wrapped. Verified on a real host on 2026-12-10: a subagent call started by the model is rejected, and the rejection reason reaches the model.

**No unread dot on worker sessions.**
You only talk to the Router, and the Router relays what workers report, so nobody needs to open a worker session. When the plugin creates a worker it tags the session metadata with
`superagent: {role: "worker"}`; the desktop half (the GUI bundle that also carries the sidebar panel, running in the app's main process) marks tagged sessions as viewed whenever they go idle,
and clears leftover dots at startup. The server plugin API has no "mark viewed" call, so only the desktop half can do this: **it does not work with directory loading (`plugins: ["./"]`)** (see "Sidebar panel");
a git install has no GUI bundle and the dots stay. Workers created before the tag existed are tagged once when the plugin starts.

**Delivery is a persistent queue, not a single call.**
`report` / `tell` / recovery messages are first written to disk as an Effect, then a queue that runs every 2 seconds actually delivers them into the session. Failures are retried with backoff 2s→4s→8s→16s→60s,
and given up after 5 attempts. Given-up ones are **not deleted**; they stay in storage for `superagent_health` to show. While paused, the queue holds: nothing is delivered and nothing is lost.
A delivery id is "prefix-ticket-milliseconds-in-process sequence number": with milliseconds alone, two entries queued for the same ticket in the same millisecond would overwrite each other and one would be lost.

There are two ways to deliver into a session: `queue` arrives only after the session's whole turn ends; `steer` arrives after its current step ends, without interrupting that step.
`tell` uses `steer` — with `queue`, the addition would usually arrive after the worker has already reported, too late to matter. Reports delivered to the Router still use `queue`.
The semantics of these two come from the host's type comments, **not verified on a real host**.

**Report dedup + truncation.**
A fingerprint is computed from `status + body`. A report counts as a duplicate, and is delivered only once, only if the fingerprint matches **and the report would not change the ticket's status**. If the content changed, it is delivered as usual.
The extra condition is for this case: the worker asks a question → someone answers (the ticket goes back to `open`) → the worker asks the exact same question again.
Comparing only fingerprints, this one would not be delivered: the ticket would go to `attention`, but the Router would not be woken.
A body delivered to the Router that exceeds `reportLimit` is truncated, with a hint to use `ticket_detail` for the full text — this is the minimal version of Inline & Spill from the paper.

**Finished tickets do not accept late reports.**
After `stopped`/`failed`/`dropped`, nothing is accepted; after `done`, only `failed` is accepted (an error while wrapping up is useful information). Rejected reports are neither recorded
nor forwarded to the Router — forwarding would wake it to handle a ticket that is already over, which could trigger a re-dispatch. Exact retries are still treated as "same content".

**Work resumes after a restart.**
At startup, tickets in `open` status are scanned: if the worker session still exists, it is sent a message "the process restarted, carry on" ("进程重启过"); if the session is gone, the ticket is marked failed.
Tickets in `attention` (waiting for a person to decide) are not resumed — waking them automatically would be making the decision for that person.

**One dispatcher for all projects.**
The host runs `setup` once per open project, but these instances share one plugin module (verified on a real host; see [docs/api-notes.md](docs/api-notes.md)).
So module-level state picks one "leader" instance to run what must exist only once: the Router session, the delivery queue, restart recovery, the Watchdog, the status listener and the HTTP server.
When the leader's project is closed, a project that is still open takes over (`src/host/global.ts`). Why not one copy per instance: event subscriptions are global,
so every instance receives execution events for every project; the queue and Watchdog act on the same storage, so N copies would deliver and nudge N times.
Hooks (idle, model retry, tool gate) fire per project, so every instance installs them and each handles the sessions in its own project.

Tickets, the queue, receipts, "who is the Router", pause state and the concurrency limit are global, stored under the `ws/global/` prefix (`src/host/scope.ts`).
**Old data is not migrated**: tickets stored per project (under `ws/<directory hash>/`) and older unprefixed records stay where they are; they do not reappear and are not resumed.
Each project's old Router session still exists: when the plugin loads that project it marks it "stopped", and calling dispatch tools there points you to the current Router.

**The Router structurally cannot do work.**
The four permission actions `shell` / `edit` / `execute` / `subagent` are denied outright, not argued against in the prompt.
OpenCode agents have no tool allowlist field; permissions are the only equivalent means (DSH uses a tool allowlist).
`subagent` is easy to miss: without denying it, the Router can send a subagent to do the work for it, which bypasses the first three.

**But deny alone is not enough; read-only actions must be explicitly allowed.**
The host decides an action like this: it looks through matching rules in order, later rules override earlier ones, and **if no rule matches at all, it pops up a dialog to ask a person**.
The built-in agent rule table starts with an "allow everything" base rule, so in a normal session reading files, glob and grep never pop up a dialog;
`super-router` is an agent built from scratch and originally had only four deny rules, so it asked once for every glob, which was worse than a normal session
(this actually happened: asking the Router to summarize a pasted text popped up four dialogs in a row). Unattended it is worse — a session woken by a report, an event or a timer
pops up a permission dialog nobody clicks, and stays stuck.

Now the Router and the Watchdog share one rule set (`src/host/permissions.ts`): `read` / `glob` / `grep` / `webfetch` /
`websearch` / `question` are allowed, `.env` still asks, and the four work actions are denied. **"Allow everything" was not copied**: that would also open up the write tools of MCP servers,
and their "no rule matched, so ask a person" behavior happens to be a safeguard. Router sessions created by older versions get the new rules added at startup;
rules others added to the session (the "always allow" you clicked) are kept, and our deny rules go last.
"Later rules override earlier ones" is inferred from the built-in agent rule table, **not verified separately on a real host**.

Files you attach in the desktop app are stored outside the project, under `<system temp>/opencode/uploads/<random id>/`, so reading one needs `external_directory`
on top of `read`. The Router is allowed exactly that folder, nothing else outside the project: it can browse the web without asking, so letting it also read anywhere on disk
(`~/.ssh` and the like) would let a hostile web page make it read a secret and send it out. Clicking "always allow" on that prompt would not have helped anyway,
since it only remembers that one random folder.
The startup refresh reads the rules back and records the result (`unchanged` / `updated` / `rewritten` / `not-applied` / `error`) as `router_permissions` in `health`.
`browser * allow` and `skill browser allow` at the end of a Router's rules come from the desktop app's built-in browser switch for that session, not from us;
the app adds and removes them, so the plugin leaves them alone. If you don't want the Router using the browser, turn the browser off for that session in the app.

**But it does not cover MCP tools.** If you installed MCP servers with write capabilities in your config (filesystem, github and the like),
the Router can still call them, and those four deny rules do not stop it — the permission actions of MCP tools are generated from the server name, and the plugin cannot enumerate them generically.
To lock it down fully, deny them for the Router specifically in the MCP config, or simply do not give it servers with write capabilities.

**Workers are not under the Router.**
Worker sessions are top-level sessions, not child sessions of the Router. The reason is that a child session **inherits its parent's permissions**,
so the Router's `shell/edit` deny would land on the worker as is, and the worker could do nothing;
`parentID` would also make workers hit the host's subagent depth limit, and make the host push an extra duplicate completion notice.
The cost is that workers are mixed into the session list.

**Delivery failures are not silent.**
After 5 backoff retries the delivery is given up. That Effect stays in storage, and the failure reason is recorded in the ticket's `deliveryFailure` field
(it does not overwrite the ticket's `report`; the original report text is the only full copy). An unfinished ticket is also moved to `attention`;
a finished ticket keeps its status but is marked the same way — the status alone would not show that the "done" report never reached the Router.
Both show up in `needs_person` of `superagent_health` and in the panel's "needs a person" ("需要人看") section.
`superagent_retry_dead` resends; once that message is delivered the mark is cleared automatically.

**A worker that stops without reporting is noticed.**
Hooked into the host's `session.hook("experimental.idle")`: it fires when a session has finished its model work, has no pending input, and is about to go idle.
If the ticket is still `open` when the worker stops, the worker did not finish with `report`. The first time, the system nudges it directly to report, without disturbing the Router;
the second time, the ticket is moved to `attention` and the Router is woken (message title "stopped without reporting", "没汇报就停了"), and the concurrency slot is freed.
No judgment is made while it still has background work of its own, or while messages for it are still in the queue.
**Not verified on a real host**, only tested on a fake host. The host does not fire this hook after a session is interrupted or a model call fails;
that case is covered by the status listener below.

**Watchdog: two layers, only the second uses a model.**
The first layer is the status listener (`host/activity.ts`), with no model: it subscribes to the host's `session.status` events and records in memory whether each session
is now idle / busy / retry, and since when. It fills the hole in the idle hook: if a worker becomes idle and is still idle 5 seconds later,
the idle hook has not fired, the ticket is still `open`, and no messages for it are in the queue, it is judged to have stopped after an interruption or a failed model call —
the ticket is moved to `attention` and the current Router is woken ("stopped, no report", "停住了，没有汇报"). **The worker is not woken**: the stop may have been a person pressing stop in the UI,
and waking it automatically would be working against that person.

The second layer is the Watchdog session (title `⚡ Super Watchdog`, agent `super-watchdog`). Every `watchdogIntervalMinutes` minutes
it collects signals with a pure function (`core/watchdog.ts`). There are only four:

| Signal | Condition |
|---|---|
| `stalled` | Ticket is `open`, the worker is busy, and both the time since the last report/input and the time since it became busy exceed `stalledMinutes` |
| `retrying` | Ticket is `open`, the worker has been in retry for more than 5 minutes |
| `undelivered` | Ticket has `deliveryFailure` (finished or not) |
| `queue-stuck` | Not paused, yet a message that is not dead has been due for more than 5 minutes and is still not delivered |

While paused, only `undelivered` is reported: a pause is a person's decision, and nothing moving during it is normal. The same signal is not reported again within 30 minutes; one that went away and came back is reported at once.
**With no new signals it does nothing and does not wake a model.** Only when there are some does it create (or reuse) the Watchdog session and deliver a summary: one line per signal,
without inlining full reports. The session id is generated by the host and saved in storage; if the saved session is gone, it is recreated — a derived fixed id is not used, because such a session gets stuck under the old project
and cannot be found after the root commit is rewritten (the Router ran into this).

Like the Router, the Watchdog denies `shell` / `edit` / `execute` / `subagent` and acts only through superagent tools: first it uses
`worker_trace` to look at the worker's last few steps, and leaves it alone if it is making progress; if it is going in circles, it `tell`s one concrete instruction (the prompt requires nudging the same ticket only once);
if it has gone off track or the nudge did not help, it hands off to the Router with `escalate`; only for obvious idle spinning that burns tokens does it `stop_ticket`; for dead letters it uses `retry_dead`.

Limits: the in-memory table only records status changes after the plugin starts. After a restart, until the next change, every session is "unknown", and there will be no `stalled`/`retrying` during that time.
It runs in the same process as the plugin; if the process dies, it dies too — it is not an independent external control loop. If the delivery queue really stops moving, the message to the Watchdog cannot be delivered either.
**None of it is verified on a real host**: `ctx.event.subscribe` and `session.context` were only checked against type definitions, and tests use a fake host.

**Routers can be created and replaced.**
"Who is the Router" is a pointer in storage, not a hard-coded session. The reasons to replace it are practical: the original session can no longer be found in the UI,
its context has grown too long, or the conversation has gone bad. The two entry points do the same thing:

| Slash command (does not go through the model) | Tool | What it does |
|---|---|---|
| `/super-router` | `superagent_router({action:"status"})` | Which session is the current Router, and which have been replaced |
| `/super-router new` | `superagent_router({action:"new"})` | Create a clean Router session and switch to it |
| `/super-router here` | `superagent_router({action:"adopt"})` | Make the current session the Router |
| `/super-router <session id>` | `superagent_router({action:"adopt", session_id})` | Make the given session the Router |

Things in flight move along with the switch: running tickets report to the new Router instead (the report target is computed from "the current Router",
not the one at dispatch time); messages not yet delivered to the old Router (including dead letters) are redirected to the new one; the new Router receives a handover note
listing unfinished tickets and tickets that need a person (only number, short name, status and the first line of the latest report; it is not woken).

The old session is not deleted and its history remains, but its title is changed to "retired" ("已停用"), and it can no longer dispatch — its calls to `delegate`/`tell`/`pause` and so on are rejected,
with a note saying who the current Router is. To switch back, run `/super-router here` in the old session.
When an existing session is adopted, the `shell`/`edit`/`execute`/`subagent` deny is written onto the **session**, not just by switching the agent —
otherwise switching the agent away in the UI would let the session do work again. A worker session cannot be made the Router, and a worker cannot replace the Router.
After a restart the replaced-in Router is kept. If it was deleted, a brand-new one is created; a retired one is not picked back up. Only if the record in storage is lost does it fall back to the derived id.

**Not verified on a real host**: registration of the slash command (`ctx.command.transform`), changing permissions on an existing session (`session.update({permissions})`),
and how command results look in the UI after being written back to the session as synthetic messages.

**The Router passes on your exact words, without rewriting.**
The `request` of `delegate` holds the user's exact words (if it took several turns to make clear, they are joined in order). The prompt explicitly tells the Router not to split steps, decide on a solution or
write acceptance criteria — that is the worker's job; its model is stronger and it can see the code. If background really must be added, use the optional `note`: only what it belongs to and limits the user stated explicitly,
at most 200 characters; over that it is rejected outright, not truncated. External events use `trigger_id`, and the system hands the original text to the worker.

**Finished tickets can continue.**
`tell` on a `done`/`failed` ticket reopens it, and the worker carries on in its original session, with its earlier context still there.
`stopped` cannot — that was a person's decision; to carry on, dispatch again. Continuing **does not check the concurrency limit**.

**Working directory: workers in the same project share one checkout.**
A worker is created in the project directory given when it was dispatched, and workers of the same project work in the same checkout. The prompt explicitly forbids switching branches, or `git stash`/`reset`/`checkout`
away others' changes; workers change only files related to their own task and `add` only their own files — switching branches in the same checkout would make them step on each other.
Isolation between workers is **context** isolation (one separate session per ticket), not file system isolation.

**Old data.** Storage may still hold tickets written by older versions: with `speculative` / `speculationReason` / `directory` fields, or with status `dropped`.
Extra fields are ignored; `dropped` is treated as a terminal state — no reports, no additions, no concurrency slot, and it does not block the same event from being dispatched again.

## Structure

```
src/
├── core/           Pure domain logic, no OpenCode API at all
│   ├── types.ts    Ticket / Input / status
│   ├── tickets.ts  State transitions, dedup fingerprint, recovery note, decisions for stopped-without-report / stalled / Watchdog escalation
│   ├── effects.ts  Delivery queue backoff and due selection, delivery id
│   ├── routing.ts  Who is the Router: switch rules, whom reports go to, handover note
│   ├── watchdog.ts Watchdog signals, cooldown, the summary delivered to it
│   ├── source.ts   Trigger model, admission by source/sender, payload parsing, event body delivered to the Router
│   └── spill.ts    Truncation
├── host/           The only layer that touches the OpenCode API
│   ├── store.ts    Tickets / queue / receipts / original event text / pause state
│   ├── sessions.ts Create sessions, wake, silent injection
│   ├── router.ts   Router session with a fixed id
│   ├── queue.ts    Drain loop of the persistent queue
│   ├── recover.ts  Restart recovery
│   ├── trigger.ts  Event admission: dedup → admit → store original text → deliver
│   ├── watch.ts    Worker idle handling (stopped without reporting)
│   ├── activity.ts Session status listener (stopped after interruption/model failure), worker trace summary
│   ├── watchdog.ts Watchdog session: collect signals on a timer, wake only when there are new ones
│   ├── server.ts   Local HTTP: /trigger, /, /api/board, /health
│   └── models.ts   `provider/model` parsing
├── prompts.ts      Prompts for the Router, workers and Watchdog
└── index.ts        Registers the agents, the 14 tools and the `/super-router` command
```

`core/` does not import `host/` and does no I/O. To switch to another host later, this is where to cut.

## How to verify

```sh
pnpm typecheck
pnpm test
```

**What is verified and what is not are written down separately in [docs/api-notes.md](./docs/api-notes.md).** Do not take it all as working.
The end-to-end chain (dispatch → worker runs → report → Router wakes) ran through once on a real model (2026-12-09, see [BACKLOG.md](./BACKLOG.md)),
but that was the code before this change. Still not verified on a real host: the delivery timing of `tell` using `steer`, the idle hook (stopped without reporting),
the status listener and the Watchdog (`ctx.event.subscribe`, `session.context`),
the backoff/pause paths of the queue, and whether `create({model})` really pins the worker's model.
