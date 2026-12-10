# opencode-superagent

OpenCode 上的 Router/Worker 骨架：一个只派单不干活的 Router，每个任务一个独立 worker 会话。

灵感来自 DeepSeek Harness 团队的《Super-agent 设计探索》。这里实现的是它的**双层架构 + 工单生命周期 + 可靠投递**，
其余（事件源、主动、存算分离、跨设备）都在 [BACKLOG.md](./BACKLOG.md) 里排队。

## 安装

还没发到 npm。两种装法：

```sh
# 从 git 装（推荐）
opencode plugin add github:starCarlos/opencode-superagent

# 本地开发：在 opencode.json 里指向仓库根目录
{ "plugins": ["./"] }
```

## 怎么用

1. 有一个标题为 **⚡ Super Router** 的会话（id 由目录哈希派生），点进去说话。
   已知：`opencode session list` 不列它（原因未查明），但 `/api/session?directory=` 里有；
   定位不到时可以直接用它的 id：`opencode run -s <id> --agent super-router`
2. 它把任务 `delegate` 出去，worker 在子会话里干活
3. worker 用 `report` 汇报，Router 转述给你

Router 会话的 id 由工作区目录哈希派生（`ses_superagent_router_<hash>`），有就复用、没有就建。

## 配置

```jsonc
{
  "plugins": [
    {
      "package": "./",
      "options": {
        "routerModel": "anthropic/claude-haiku-4-5",
        "workerModel": "anthropic/claude-sonnet-5",
        "maxWorkers": 4,
        "reportLimit": 1200
      }
    }
  ]
}
```

| 选项 | 默认 | 说明 |
|---|---|---|
| `routerModel` | 宿主默认 | Router 用便宜模型。它只做分派和转述，不值得用最强的 |
| `workerModel` | 宿主默认 | worker 用强模型，这一层决定产出质量 |
| `maxWorkers` | 4 | 同时最多几个任务在跑；满了 `delegate` 会拒绝并列出占用者 |
| `reportLimit` | 1200 | 汇报投给 Router 时的正文上限，超出截断，全文留在工单里 |
| `port` | 7419 | 本地 HTTP 服务端口（事件入口 + 面板）；`0` 表示不起 |
| `host` | `127.0.0.1` | 监听地址。**默认只听本机**，改成 `0.0.0.0` 前先想清楚 |

## 工具

| 工具 | 谁用 | 做什么 |
|---|---|---|
| `superagent_delegate` | Router | 派单，立刻返回，不等待 |
| `superagent_tickets` | 都能用 | 列出工单 |
| `superagent_ticket_detail` | 都能用 | 单个工单全文，含汇报原文和投递过的输入 |
| `superagent_stop_ticket` | Router | 终止工单并中断 worker，如实说明有没有真打断 |
| `superagent_tell` | Router | 往正在跑的任务里补话，不打断当前这一步 |
| `superagent_pause` | Router | 全局暂停/恢复派单与投递 |
| `superagent_health` | Router | 并发占用、队列积压、失败投递、是否需要人 |
| `superagent_retry_dead` | Router | 重发 5 次后放弃的投递 |
| `superagent_report` | worker | 汇报，四种状态 |

## 侧栏面板（需要按「包」安装）

会话侧栏里有一个常驻的 **Superagent** 标签（钉在最前，关不掉），点开就是工单总览：
状态、队列、工单列表（点进去看完整汇报）、插话记录、死信。

**它只在插件以 package 源安装时才出现。** 这是宿主的行为，不是我们的选择：实测同一份代码，
`plugins: ["./"]`（目录加载）下宿主报 `features: {server: true}`、没有 `gui`；
打成 tarball 按 `file:` 安装后变成 `{server: true, gui: true}`，面板才会加载。
原因是桌面端主进程只读**已安装包**的 `./gui-experimental` 导出。

```sh
pnpm run install:gui   # 构建面板产物 → pnpm pack → 把 opencode.json 指向 tarball
# 然后重启 OpenCode 应用（不是只重启对话）
```

代价：之后改 `src/` 不会自动生效，要重跑 `install:gui`。
面板的数据仍走下面的本地 HTTP 接口——GUI 运行在桌面窗口里，拿不到服务端插件的存储。

## 事件入口与面板

插件在本地起一个小服务（`node:http`，无第三方依赖），同时充当外部事件入口和只读面板。

```sh
# 投一条外部事件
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

# 看板
open http://127.0.0.1:7419/
open http://127.0.0.1:7419/ticket/T-xxxx      # 单个工单：汇报全文、插话记录、队列消息
open http://127.0.0.1:7419/dead               # 死信：放弃投递的消息与失败原因

# 机器可读
curl -s localhost:7419/api/board
curl -s localhost:7419/api/ticket/T-xxxx
curl -s localhost:7419/api/dead
```

三个页面共用同一份内联 HTML，由前端按路径选视图，没有外部资源、没有构建步骤。
（装了侧栏面板之后这三页就是备用视图；数据接口和面板完全一样。）
详情页加载工单**完整汇报**（`reportLimit` 截断只影响投给 Router 的那一份，全文一直留在工单里）、
投给 worker 的插话记录、以及属于这个工单的队列消息（死信会标出来并给失败原因）。

字段只有 `body` 必填。`id` 缺省时按来源 + 正文指纹生成，`thread` 缺省等于 `id`，
`source` 取值 `http`/`github`/`im`/`manual`，`hint` 取 `request`（来源确认是请求）或 `noise`（已知噪音）。

尺寸上限写在解析层，不靠 HTTP 层兜：正文 4096 字符（超了直接拒，不截断——截一半的请求会让人
以为收到了完整内容），`title` 60、`id`/`thread`/`from` 各 200。

准入是两级：程序层先挡空内容、`hint: "noise"`、短于 8 字的内容；**拿不准的一律放行交给模型**——
反过来只放明确请求会漏掉真正的活。同一条事件（同 source + 同 id）只处理一次，回执保留 7 天。

事件投给 Router 后它自己判断：值得做就 `delegate`，不值得就用一句话说明跳过。提示词里明确写了
「不要为了显得勤快而派单」，因为每一单都占并发名额、烧 token。

**插件只在服务进程启动时跑一次 `setup`。** 所以第一次装、或者改了插件代码之后，要重启 OpenCode
服务/应用，面板和事件入口才会出现；只重启对话不行。没起服务时 9 个工具照常可用，只是没有面板。

**安全边界**：默认只绑 `127.0.0.1`，没有鉴权。不要直接暴露到公网；要接 GitHub webhook 就让
`gh webhook forward` 或内网反向代理转发过来。

绑回环挡得住外部网络，**挡不住你自己浏览器里的网页**。所以 `/trigger` 还有两道闸：

- 只收 `content-type: application/json`，其它一律 415。`text/plain` 是浏览器的 CORS 简单请求，
  不发预检，任意网页都能拿它往本机回环发 POST；一旦写得进来，就是一次「Router 判断 + 派单」，
  而 worker 是 `shell/edit/execute` 全放开的会话——等于一次网页访问换来本机命令执行。
  要求 JSON 之后这类请求会触发预检，而本服务不回任何 CORS 头，浏览器就发不出去。
- 校验 `Host` 是回环名（`127.0.0.1`/`localhost`/`::1`）或显式绑定的地址，且端口一致，否则 403。
  这条挡 DNS rebinding：攻击者把域名解析到 `127.0.0.1`，但请求里的 `Host` 仍是攻击者域名。

## 几个不只是接线的地方

**投递是持久队列，不是一次调用。**
`report` / `tell` / 恢复消息都先落盘成 Effect，再由 2 秒一轮的队列真的送进会话。失败按 2s→4s→8s→16s→60s 退避重试，
5 次放弃。放弃的**不删除**，留在存储里给 `superagent_health` 看。暂停时队列挂起，不投也不丢。

**汇报去重 + 截断。**
`status + 正文` 算指纹，重试造成的重复汇报只投一次，内容变了照常投。投给 Router 的正文超过 `reportLimit` 会截断，
并提示用 `ticket_detail` 看全文——这是文章里 Inline & Spill 的最小版本。

**重启后会续跑。**
启动时扫描 `open` 状态的工单：worker 会话还在就投一条「进程重启过，接着做」；会话没了就标 failed。
`attention`（等人拍板）的不恢复——自动唤醒等于替人做了决定。

**Router 结构上不能动手。**
`shell` / `edit` / `execute` / `subagent` 四个权限动作直接 deny，不是靠提示词劝。
opencode 的 agent 没有工具白名单字段，权限是唯一等价手段（DSH 用的是工具白名单）。
`subagent` 那条容易漏：不禁的话 Router 可以派子代理替它动手，等于绕过前三条。

**但它管不到 MCP 工具。** 如果你在配置里装了带写能力的 MCP server（filesystem、github 之类），
Router 照样能调，那四条 deny 拦不住——MCP 工具的权限动作按 server 名生成，插件没法通用枚举。
要彻底锁死，只能在 MCP 配置里对 Router 单独 deny，或者干脆不给它带写能力的 server。

**worker 不挂在 Router 下面。**
worker 会话是顶层会话，不是 Router 的子会话。原因是子会话会**继承父会话的权限**，
于是 Router 的 `shell/edit` deny 会原样落到 worker 头上，worker 什么都做不了；
`parentID` 还会让 worker 撞上宿主的子代理深度上限，并让宿主额外推一条重复的完成通知。
代价是 worker 会混在会话列表里。

**投递失败不会无声无息。**
5 次退避重试后放弃，那条 Effect 留在存储里，对应工单被拉到 `attention` 并写清原因，
`superagent_health` 能看到，`superagent_retry_dead` 可以重发。

## 结构

```
src/
├── core/           纯领域逻辑，不含任何 OpenCode API
│   ├── types.ts    Ticket / Input / 状态
│   ├── tickets.ts  状态迁移、去重指纹、恢复说明
│   ├── effects.ts  投递队列的退避与到期选择
│   ├── source.ts   Trigger 模型、程序层准入、payload 解析
│   └── spill.ts    截断
├── host/           唯一接触 OpenCode API 的一层
│   ├── store.ts    工单 / 队列 / 暂停状态
│   ├── sessions.ts 建会话、唤醒、静默注入
│   ├── router.ts   固定 id 的 Router 会话
│   ├── queue.ts    持久队列的排空循环
│   ├── recover.ts  重启恢复
│   ├── trigger.ts  事件准入：去重 → fast path → 投递
│   ├── server.ts   本地 HTTP：/trigger、/、/api/board、/health
│   └── models.ts   `provider/model` 解析
├── prompts.ts      Router 与 worker 的提示词
└── index.ts        注册 agent 与 9 个工具
```

`core/` 不 import `host/`，也不做 I/O。以后要换宿主，切这一刀。

## 怎么验

```sh
pnpm typecheck
pnpm test
```

**已验证的和未验证的分开写在 [docs/api-notes.md](./docs/api-notes.md)**，别把它当成都跑通了。
端到端那条链（派单→worker 跑→汇报→Router 醒）还没有在真实模型上跑过。
