# opencode-superagent

OpenCode 上的 Router/Worker 骨架：一个只派单不干活的 Router，每个任务一个独立 worker 会话。

灵感来自 DeepSeek Harness 团队的《Super-agent 设计探索》。这里只实现它的**双层架构 + 工单生命周期**，
其余（事件驱动、主动、存算分离、跨设备）都在 [BACKLOG.md](./BACKLOG.md) 里排队。

## 现在有什么

```
src/
├── core/           纯领域逻辑，不含任何 OpenCode API
│   ├── types.ts    Ticket / 状态
│   └── tickets.ts  状态迁移：派单、汇报、终止
├── host/           唯一接触 OpenCode API 的一层
│   ├── store.ts    工单持久化（ctx.storage）
│   └── sessions.ts 建会话 / 唤醒 / 静默注入
├── prompts.ts      Router 与 worker 的提示词
└── index.ts        注册 agent 与 5 个工具
```

- `super-router` agent：`shell` / `edit` / `execute` 权限直接 deny，**结构上不能动手**
- 工具 `superagent_delegate` / `_tickets` / `_ticket_detail` / `_stop_ticket` / `_report`
- 工单状态：`open` → `attention` / `done` / `failed` / `stopped`

## 安装

还没发到 npm。两种装法：

```sh
# 从 git 装（推荐）
opencode plugin add github:starCarlos/opencode-superagent

# 本地开发：在 opencode.json 里指向仓库根目录
{ "plugins": ["./"] }
```

## 怎么用

1. 在本仓库根目录打开 OpenCode（`opencode.json` 已经指向 `"./"` 作为本地插件）
2. 侧边栏里会一直有一个标题为 **⚡ Super Router** 的会话，它就是 Router，点进去说话
3. 说你要干什么，它会 `delegate` 出去；worker 在子会话里干活，`report` 回来

Router 会话的 id 由工作区目录哈希派生（`ses_superagent_router_<hash>`），
有就复用、没有就建，不需要任何会话登记表。

## 配置

```jsonc
{
  "plugins": [
    {
      "package": "./",
      "options": {
        "routerModel": "anthropic/claude-haiku-4-5",
        "workerModel": "anthropic/claude-sonnet-5"
      }
    }
  ]
}
```

两个都可省略，省略就用宿主默认。Router 用便宜模型是文章的建议——它只做分派和转述，
不值得用最强的模型；worker 才是决定产出质量的那一层。

## 汇报去重

worker 重试会重复调 `report`。`ticketID + status + 正文` 算一个指纹，同样的内容只投递一次，
内容变了照常投递。`done` 之后的 `failed` 不会被吞掉。

## 怎么验

```sh
pnpm typecheck
```

已验证的和**未验证**的都在 [docs/api-notes.md](./docs/api-notes.md)，别把它当成都跑通了。

## 关键设计取舍

- **Router 不干活是结构性的，不是提示词劝的。** 靠 agent 权限 deny，而不是靠 system prompt。
- **worker 不直接和用户说话。** 汇报回 Router，由 Router 统一转述。多个 worker 各自回话会让人疯。
- **工单是状态机，不是任务板。** 只有 `open/attention/done/failed/stopped` 五态，没有 DAG 依赖。
- **core 与 host 分目录**，不写 adapter 接口。以后真要移植，从这里切。
