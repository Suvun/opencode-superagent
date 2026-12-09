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
│   └── spill.ts    截断
├── host/           唯一接触 OpenCode API 的一层
│   ├── store.ts    工单 / 队列 / 暂停状态
│   ├── sessions.ts 建会话、唤醒、静默注入
│   ├── router.ts   固定 id 的 Router 会话
│   ├── queue.ts    持久队列的排空循环
│   ├── recover.ts  重启恢复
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
