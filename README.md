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

1. 有一个标题为 **⚡ Super Router** 的会话（第一次启动时 id 由目录哈希派生），点进去说话。
   找不到它、或者想换一个：在这个项目的任意会话里敲 `/super-router new` 新建，
   或者自己开一个会话敲 `/super-router here` 把它设为 Router。详见下面「Router 可以新建和更换」。
   它只属于装了这个插件的项目：在 OpenCode 里要打开这个项目的目录才看得到，别的项目里没有。
   宿主按项目 id 列会话，而项目 id 取自仓库的**根提交**。Router 的 id 固定、建好就一直复用，
   所以它建出来之后根提交被改写过（rebase、后补 `git init`）的话，会一直挂在旧项目下——
   会话还在、消息照收，但侧栏和 `opencode session list` 里都没有它。插件现在每次启动会检查并把它
   归回当前项目（`session.move`，**未在真实宿主验证**）；挪不动时日志里会给出它的 id，
   可以直接打开：`opencode run -s <id> --agent super-router`
2. 它把你的原话 `delegate` 出去，worker 在自己的会话里干活（顶层会话，不挂在 Router 下面，原因见后文）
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
        "reportLimit": 1200,
        "allowedSenders": ["github:alice", "manual:*"],
        "isolation": "shared",
        "watchdogModel": "anthropic/claude-haiku-4-5",
        "watchdogIntervalMinutes": 5,
        "stalledMinutes": 20,
        "speculation": "off",
        "speculationRules": ["群里有人反馈 bug 时，静默复现并尝试修复"],
        "maxSpeculative": 1,
        "speculativeMinutes": 30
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
| `allowedSenders` | 不限制 | 事件入口放行哪些发件人，写法 `"来源:发件人"` 或 `"来源:*"`。空数组 = 谁都不放行；类型写错按空名单处理。见「事件入口」 |
| `isolation` | `"shared"` | worker 的工作目录。`"shared"` 共用工作区；`"worktree"` 每张工单一个独立工作树（**未在真实宿主验证**），见下文 |
| `watchdogModel` | 宿主默认 | Watchdog 会话用的模型。它只读轨迹、催一句，便宜模型够用 |
| `watchdogIntervalMinutes` | 5 | 每隔几分钟收集一次信号；`0` 表示不起 Watchdog（不建会话、不叫醒模型），状态监听照常工作。见「Watchdog」 |
| `stalledMinutes` | 20 | worker 一直在跑、这么久没汇报也没收到新输入，算「卡住了」 |
| `speculation` | `"off"` | 投机执行：`"off"` 不提、不收；`"observe"` Router 想提前做时只在事件回执上记一笔、不执行；`"auto"` 真的执行。见「投机执行」（**未在真实宿主验证**） |
| `speculationRules` | `[]` | 人写的投机规则，自然语言，逐条原样交给 Router。**没有规则就没有投机**：规则为空（或类型写错）时 `observe`/`auto` 等同 `off` |
| `maxSpeculative` | 1 | 同时在跑的投机工单上限。和 `maxWorkers` 分开算：投机不占普通名额，普通派单也不受投机数量影响 |
| `speculativeMinutes` | 30 | 一张投机工单的时间预算，从派单算起；超了中断 worker、无声丢弃、删工作树 |

## 工具

| 工具 | 谁用 | 做什么 |
|---|---|---|
| `superagent_delegate` | Router | 派单，立刻返回，不等待。`request` 放用户原话，外部事件传 `trigger_id`，可选 `note`。投机开着时可以 `speculative: true` + `reason`（必须同时有 `trigger_id`） |
| `superagent_tickets` | 都能用 | 列出工单 |
| `superagent_ticket_detail` | 都能用 | 单个工单全文，含汇报原文和投递过的输入 |
| `superagent_stop_ticket` | Router | 终止工单并中断 worker，如实说明有没有真打断 |
| `superagent_tell` | Router | 往任务里补话，不打断当前这一步；`done`/`failed` 的工单会重新打开续跑 |
| `superagent_pause` | Router | 全局暂停/恢复派单与投递 |
| `superagent_health` | 都能用 | 并发占用、队列积压、失败投递、是否需要人 |
| `superagent_retry_dead` | Router | 重发 5 次后放弃的投递 |
| `superagent_report` | worker | 汇报：`progress` / `question` / `done` / `failed`，投机任务另有 `dropped`（且不能 `question`） |
| `superagent_router` | 除 worker 外 | 查看、新建或更换 Router 会话（`status` / `new` / `adopt`）；Watchdog 只能 `status` |
| `superagent_worker_trace` | 除 worker 外 | 一张工单的 worker 最近几条消息的摘要（默认 8 条、最多 20，每条正文前 300 字），加上它现在是 idle/busy/retry、持续多久 |
| `superagent_escalate` | 只有 Watchdog | 把一张没结束的工单拉到 `attention` 并叫醒现在的 Router，附上原因 |

工具是全局注册的，宿主不按角色分发。「谁用」一列标 Router 的五个，worker 会话调用时一律被拒
（按会话 id 认出是不是 worker），否则 worker 可以暂停调度、停掉别人的工单、往别的 worker 里塞话。
Watchdog 会话也按 id 认：它能用 `tell` / `stop_ticket` / `retry_dead` 和只读工具，
不能 `delegate`、`pause`，也不能新建或更换 Router（工具和 `/super-router` 都一样）。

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

准入是两级：程序层只按**确定性条件**筛——空内容、`hint: "noise"`、发件人不在 `allowedSenders` 里；
内容值不值得做是语义判断，**一律交给模型**。以前有一条「短于 8 字就拒」，已删掉：它会把「修复登录bug」
这种完整的中文请求挡在门外，正文长度说明不了任何事。

`allowedSenders` 按来源分开写：`"github:alice"` 放行一个人，`"manual:*"` 放行整个来源；没有 `from` 的事件
只能靠 `来源:*` 放行。不配 = 不限制，只适合入口只有你自己碰得到的时候；配成空数组 = 谁都不放行；
配成非数组类型按空名单处理（宁可收紧，不悄悄放开）。**注意 `from` 是调用方自己填的，HTTP 入口没有鉴权**——
名单的前提是往 `/trigger` 投事件的适配器可信、如实填写 `from`。

同一条事件（同 source + 同 id）只处理一次，回执保留 7 天。通过准入的事件**原文**按同一个去重键存下来，
和回执一起过期。

事件投给 Router 时带一个「事件编号」，并内联这条会话流（`thread`）上已有的工单（最多 5 张：编号、短名、状态）。
Router 自己判断：说的是已有工单那件事，就 `tell` 过去；是新的、值得做的事，就
`superagent_delegate({ trigger_id })`——worker 收到的是系统存的事件原文，不是 Router 的转述；
不值得做就用一句话说明跳过。同一条事件只能派一次（那一单被 stop 之后可以重派）。工单会记下 `origin`
（source / threadKey / triggerKey）。提示词里明确写了「不要为了显得勤快而派单」，因为每一单都占并发名额、烧 token。

这只是「订阅与直通」的前置一小步：后续事件**仍然经过 Router**，没有 thread → 会话的直通。

**插件只在服务进程启动时跑一次 `setup`。** 所以第一次装、或者改了插件代码之后，要重启 OpenCode
服务/应用，面板和事件入口才会出现；只重启对话不行。没起服务时 12 个工具照常可用，只是没有面板。

**安全边界**：默认只绑 `127.0.0.1`，没有鉴权。不要直接暴露到公网；要接 GitHub webhook 就让
`gh webhook forward` 或内网反向代理转发过来。

绑回环挡得住外部网络，**挡不住你自己浏览器里的网页**。所以还有两道闸：

- `/trigger` 只收 `content-type: application/json`，其它一律 415。`text/plain` 是浏览器的 CORS 简单请求，
  不发预检，任意网页都能拿它往本机回环发 POST；一旦写得进来，就是一次「Router 判断 + 派单」，
  而 worker 是 `shell/edit/execute` 全放开的会话——等于一次网页访问换来本机命令执行。
  要求 JSON 之后这类请求会触发预检，而本服务不回任何 CORS 头，浏览器就发不出去。
- 校验 `Host` 是回环名（`127.0.0.1`/`localhost`/`::1`）或显式绑定的地址，且端口一致，否则 403。
  这条挡 DNS rebinding：攻击者把域名解析到 `127.0.0.1`，但请求里的 `Host` 仍是攻击者域名。
  **它对所有路由生效，包括面板页和只读的 `/api/*`**：rebinding 之后攻击者页面与本服务同源，
  读接口不需要 CORS 头就能拿到工单的请求原文和汇报全文。

## 几个不只是接线的地方

**投递是持久队列，不是一次调用。**
`report` / `tell` / 恢复消息都先落盘成 Effect，再由 2 秒一轮的队列真的送进会话。失败按 2s→4s→8s→16s→60s 退避重试，
5 次放弃。放弃的**不删除**，留在存储里给 `superagent_health` 看。暂停时队列挂起，不投也不丢。
投递 id 是「前缀-工单-毫秒-进程内序号」：只用毫秒的话，同一毫秒对同一工单入队两条会互相覆盖、丢一条。

送进会话有两种方式：`queue` 等会话整个回合结束才到，`steer` 在它当前这一步结束后就到，不打断这一步。
`tell` 用 `steer`——用 `queue` 的话补充多半在 worker 汇报完之后才到，成了马后炮；汇报投给 Router 仍用 `queue`。
这两种的语义取自宿主的类型注释，**未在真实宿主验证**。

**汇报去重 + 截断。**
`status + 正文` 算指纹，指纹相同**且这条汇报不会改变工单状态**才算重复，只投一次；内容变了照常投。
多出来的那个条件是为了这种情况：worker 提问 → 有人答复（工单回到 `open`）→ worker 原样再问一遍。
只比指纹的话这次不投，工单进了 `attention`，Router 却没被叫醒。
投给 Router 的正文超过 `reportLimit` 会截断，并提示用 `ticket_detail` 看全文——这是文章里 Inline & Spill 的最小版本。

**已结束的工单不收迟到汇报。**
`stopped`/`failed`/`dropped` 之后什么都不收；`done` 之后只收 `failed`（收尾时报错是有效信息）。不收的既不记录，
也不转给 Router——转过去等于叫醒它处理一张已经结束的单，可能触发重派。原样重试的仍按「内容相同」处理。

**重启后会续跑。**
启动时扫描 `open` 状态的工单：worker 会话还在就投一条「进程重启过，接着做」；会话没了就标 failed。
`attention`（等人拍板）的不恢复——自动唤醒等于替人做了决定。

**Router 结构上不能动手。**
`shell` / `edit` / `execute` / `subagent` 四个权限动作直接 deny，不是靠提示词劝。
opencode 的 agent 没有工具白名单字段，权限是唯一等价手段（DSH 用的是工具白名单）。
`subagent` 那条容易漏：不禁的话 Router 可以派子代理替它动手，等于绕过前三条。

**但只写 deny 不够，只读的动作要明确放行。**
宿主对一个动作的判定是：按顺序找匹配的规则，后面的盖前面的，**一条都没匹配上就弹框问人**。
内置的 agent 规则表开头有一条「全部放行」打底，所以普通会话里读文件、glob、grep 从不弹框；
`super-router` 是从零建的 agent，原先只有四条 deny，于是它每 glob 一次就问一次，比普通会话还麻烦
（实际遇到过：让 Router 总结一段粘贴的文本，连弹四次）。无人值守时更糟——被汇报、事件或定时叫醒的会话
弹出权限框没人点，就一直卡着。

现在 Router 和 Watchdog 共用一份规则（`src/host/permissions.ts`）：`read` / `glob` / `grep` / `webfetch` /
`websearch` / `question` 放行，`.env` 仍然要问，四个动手的动作 deny。**没有照抄「全部放行」**：那样 MCP server
的写能力工具也会被一并放开，而它们「没匹配上所以要问人」恰好是一道保险。旧版本建的 Router 会话在启动时补上新规则，
会话上别人加的规则（你点过的「始终允许」）留着，我们的 deny 排在最后。
规则「后面的盖前面的」是从内置 agent 的规则表推出来的，**没有在真实宿主上单独验证**。

**但它管不到 MCP 工具。** 如果你在配置里装了带写能力的 MCP server（filesystem、github 之类），
Router 照样能调，那四条 deny 拦不住——MCP 工具的权限动作按 server 名生成，插件没法通用枚举。
要彻底锁死，只能在 MCP 配置里对 Router 单独 deny，或者干脆不给它带写能力的 server。

**worker 不挂在 Router 下面。**
worker 会话是顶层会话，不是 Router 的子会话。原因是子会话会**继承父会话的权限**，
于是 Router 的 `shell/edit` deny 会原样落到 worker 头上，worker 什么都做不了；
`parentID` 还会让 worker 撞上宿主的子代理深度上限，并让宿主额外推一条重复的完成通知。
代价是 worker 会混在会话列表里。

**投递失败不会无声无息。**
5 次退避重试后放弃，那条 Effect 留在存储里，失败原因记在对应工单的 `deliveryFailure` 字段上
（不覆盖工单的 `report`，汇报原文是唯一的全文留底）。没结束的工单同时被拉到 `attention`；
已结束的工单状态不变，但同样被标记——「已完成」那条汇报没送到 Router，看状态是看不出来的。
两种都会出现在 `superagent_health` 的 `needs_person` 和面板的「需要人看」里。
`superagent_retry_dead` 重发，那条消息送到后标记自动清掉。

**worker 没汇报就停住，会被发现。**
挂在宿主的 `session.hook("experimental.idle")` 上：会话做完模型工作、没有待处理输入、即将空闲时触发。
worker 停下时工单还是 `open`，说明它没用 `report` 收尾：第一次由系统直接催它汇报，不惊动 Router；
再犯就把工单拉到 `attention` 并叫醒 Router（消息标题「没汇报就停了」），并发名额随之放出。
它自己名下还有后台工作、或者还有投给它的消息在队列里时不判。
**未在真实宿主验证**，只在假宿主上测过。宿主在会话被中断或模型调用失败后不触发这个钩子，
那种情况由下面的状态监听兜。

**Watchdog：两层，只有第二层用模型。**
第一层是状态监听（`host/activity.ts`），不用模型：订阅宿主的 `session.status` 事件，在内存里记下每个会话
现在是 idle / busy / retry、从什么时候起。它补空闲钩子的洞：worker 变成 idle，5 秒后还是 idle、
空闲钩子没来过、工单还是 `open`、也没有投给它的消息在队列里，就认定它是被中断或模型调用失败后停住的——
工单拉到 `attention`，叫醒现在的 Router（「停住了，没有汇报」）。**不叫醒 worker**：停住可能是人在界面里手动按的停，
自动把它叫起来等于跟人对着干。

第二层是 Watchdog 会话（标题 `⚡ Super Watchdog`，agent `super-watchdog`）。每 `watchdogIntervalMinutes` 分钟
用纯函数（`core/watchdog.ts`）收集一次信号，只有四种：

| 信号 | 条件 |
|---|---|
| `stalled` | 工单 `open`，worker 是 busy，且距最近一次汇报/输入、距它进入 busy 都超过 `stalledMinutes` |
| `retrying` | 工单 `open`，worker 处在 retry 超过 5 分钟 |
| `undelivered` | 工单带 `deliveryFailure`（不管结束没有） |
| `queue-stuck` | 没暂停，却有未死的消息到期超过 5 分钟还没投出去 |

暂停时只报 `undelivered`：暂停是人的决定，那段时间不动是正常的。投机工单不报 `stalled`/`retrying`，
`undelivered` 也只报 `done` 的那条（见「投机执行」）。同一个信号 30 分钟内不重复报，消失过再出现的立刻报。
**没有新信号就什么都不做，不叫醒模型。**有才建（或复用）Watchdog 会话，投一条摘要：每个信号一行，
不内联汇报全文。会话 id 由宿主生成并存进存储，存的会话没了就重建——不用派生的固定 id，因为那种会话在根提交被改写后
会挂在旧项目下找不到（Router 踩过）。

Watchdog 和 Router 一样 deny `shell` / `edit` / `execute` / `subagent`，只通过 superagent 工具行动：先用
`worker_trace` 看 worker 最近几步，正常推进就不管；原地打转就 `tell` 一条具体指示（提示词里要求同一张工单只催一次）；
跑偏了或催过没用就 `escalate` 交给 Router；只有明显空转烧 token 才 `stop_ticket`；死信用 `retry_dead`。

局限：内存表只记插件启动之后的状态变化，重启后到下一次变化之前所有会话都是「未知」，那段时间不会有 `stalled`/`retrying`。
它和插件在同一个进程里，进程死了它也死——不是独立的外部控制回路。投递队列真的不转时，投给 Watchdog 的那条消息也一样送不出去。
**全部未在真实宿主验证**：`ctx.event.subscribe`、`session.context` 只对过类型定义，测试用的是假宿主。

**Router 可以新建和更换。**
「谁是 Router」是存储里的一个指针，不是写死的会话。换的理由都很实际：原来的会话在界面里找不到了、
上下文攒得太长、或者被聊坏了。两个入口做的是同一件事：

| 斜杠命令（不经过模型） | 工具 | 做什么 |
|---|---|---|
| `/super-router` | `superagent_router({action:"status"})` | 现在的 Router 是哪个会话、换下来过哪些 |
| `/super-router new` | `superagent_router({action:"new"})` | 新建一个干净的 Router 会话并切过去 |
| `/super-router here` | `superagent_router({action:"adopt"})` | 把当前这个会话设为 Router |
| `/super-router <会话id>` | `superagent_router({action:"adopt", session_id})` | 把指定会话设为 Router |

换的时候在途的东西一起带走：还在跑的工单改向新 Router 汇报（汇报目标是按「现在的 Router」算的，
不是派单时的那个）；还没送到旧 Router 的消息（含死信）改投给新的；新 Router 会收到一条交接说明，
列出没结束和需要人看的工单（只给编号、短名、状态、最近汇报的第一行，不叫醒它）。

旧会话不删，历史还在，只是标题改成「已停用」，并且不能再调度——它调 `delegate`/`tell`/`pause` 等会被拒，
提示现在的 Router 是谁。想换回去，在旧会话里 `/super-router here` 就行。
接管一个已有会话时，`shell`/`edit`/`execute`/`subagent` 的 deny 会写到**会话**上，不只是切 agent——
否则在界面里把 agent 切走，这个会话就又能动手了。worker 会话不能被设为 Router，worker 也不能换 Router。
重启后沿用换过的那个；它要是被删了，就建一个全新的，不会把停用的捡回来；存储里的记录丢了才退回派生 id。

**未在真实宿主验证**：斜杠命令的注册（`ctx.command.transform`）、给已有会话改权限（`session.update({permissions})`）、
以及命令结果以 synthetic 消息写回会话后在界面里的样子。

**Router 转交原话，不改写。**
`delegate` 的 `request` 放用户原话（几轮才说清的就按先后拼起来），提示词明确不让 Router 拆步骤、定方案、
写验收标准——那是 worker 的活，它的模型更强、看得到代码。确实要补背景用可选的 `note`：只写归属和用户明确说过的限制，
上限 200 字，超了直接拒，不截断。外部事件用 `trigger_id`，原文由系统交给 worker。

**结束了的工单可以续跑。**
对 `done`/`failed` 的工单 `tell`，工单重新打开，worker 在原来的会话里接着做，之前的上下文还在。
`stopped` 不行——那是人的决定，要接着做得重新派单。续跑**不检查并发上限**。

**工作目录：默认共用，可选按工单隔离。**
默认（`isolation: "shared"`）所有 worker 在同一个工作区里干活。提示词明确禁止切分支、`git stash`/`reset`/`checkout`
掉别人的改动，只改和自己任务有关的文件、只 `add` 自己的文件——同一个检出里切分支会互相踩。
`isolation: "worktree"` 时每张工单通过宿主的 `ctx.worktree.create` 建一个独立工作树，worker 会话建在里面，
工单记下 `directory`。建不出来派单直接失败，不退回共用目录（悄悄不隔离比派不出去更糟）。
完成后工作树**不自动清理**，合并回主工作区要人来做。这个模式**未在真实宿主验证**，所以没设为默认。

**投机执行：没人要求，先在后台试着做。默认关。**
对应论文 3.4 节「提前行动」。人在 `speculationRules` 里写规则（「群里有人反馈 bug 时，静默复现并尝试修复」），
Router 收到一条外部事件，如果它**不是**对 Router 的明确请求、但命中了某条规则，就可以
`superagent_delegate({ trigger_id, speculative: true, reason })`。只对外部事件成立：不带 `trigger_id` 一律拒，
用户当面说的话永远不是投机。规则原文逐条追加在 Router 系统提示词后面，事件消息结尾也多一句怎么用；
`speculation` 是 `off` 或没有规则时一个字都不提，带 `speculative: true` 的派单被拒。

三档：`off` 什么都不做；`observe` Router 照常调用，但系统**不执行**，只在那条事件的回执上记一笔「本会提前做」
（含理由，面板上看得到），回复 Router「观察模式：已记录，没有执行」——先看它会在什么时候动手，再决定要不要放开；
`auto` 真的执行。

`auto` 下的投机工单：
- **强制独立工作树**，不管 `isolation` 配的是什么：产出必须能整体丢掉。建不出来就拒，不退回共用目录。
- **独立名额** `maxSpeculative`（默认 1），和 `maxWorkers` 分开算。投机绝不挤占人明确要求的任务。
- worker 会话的权限是普通 worker 那份**后面**再加两条 deny：`shell` 的 `git push*` 和 `gh *`。顺序不能反（后面的盖前面的）。
  派单说明另有一节：没人要求你做；只在自己的工作树里动；不 push、不开 PR、不在任何地方留言；不问人；
  能确认问题并找到**简单**修复才算有结果；要产品决定、改公共接口、方向不明就报 `dropped`。
- **无声丢弃**。新增汇报状态和终态 `dropped`：没有值得交付的东西。`progress` 只记录不转；`question` 不收
  （回复让它报 `dropped` 写明原因）；`failed` 和 `dropped` 都让工单进 `dropped`、删掉工作树，不叫醒 Router、不投 notice。
  只有 `done` 会打扰人：叫醒 Router，标题「提前做好了（没人要求）」，带理由和工作树位置，Router 把它当成一个提议转述。
  普通工单报 `dropped` 被拒——人要求的事，结果必须有人知道。
- 没汇报就停：第一次照常催，再犯直接 `dropped` + 删工作树，不上报；异常停住同样。
  超过 `speculativeMinutes`：中断 worker、`dropped`、删工作树。预算在 Watchdog 的 tick 里顺带查（最多晚一个间隔）；
  `watchdogIntervalMinutes: 0` 时单独起一个每分钟一次、只查预算的定时器。投机工单不产生 Watchdog 信号，Watchdog 也不能 `escalate` 它。
  重启后 `open` 的投机工单不续跑，直接 `dropped`。删工作树失败只记日志，工单照样是 `dropped`。
- **被人接手就转正**。Router 对投机工单 `tell`（`open`/`done`/`failed` 都行）说明有人要了：去掉标记，之后按普通工单对待
  （可以提问，汇报转给 Router），并用 `session.update` 把 worker 会话的权限换回普通 worker 的；换不成只记日志，
  tell 的回复里会说明。Watchdog 的 `tell` 不算接手。`dropped` 的不能 tell（工作树没了），要重新派单——
  这时同一条事件可以再用 `trigger_id` 派一次，但只能不标投机。`stop_ticket` 停投机工单时一并删工作树。
- 看得出来：`tickets` 标「投机：没人要求」、`ticket_detail` 有 `speculative`、`health` 有一段 `speculation`
  （模式、实际生效的模式、规则条数、在跑几张、上限）、面板工单项有 `speculative`，换 Router 时的交接说明也标出来。

局限：**全部未在真实宿主验证**。它靠工作树隔离和权限规则兜底，这两样都没实测；`git push*` 盖不住
`git -C dir push` 这类换写法的命令，只能靠提示词。目前事件只能手动往 `/trigger` 投，没有 IM/GitHub 适配器，
能拿来投机的信号很少。Router 模型会不会按规则克制地用它，没观察过——所以先用 `observe` 看。

## 结构

```
src/
├── core/           纯领域逻辑，不含任何 OpenCode API
│   ├── types.ts    Ticket / Input / 状态
│   ├── tickets.ts  状态迁移、去重指纹、恢复说明、没汇报就停 / 停住了 / Watchdog 上报的判定、投机工单的汇报去向与预算
│   ├── effects.ts  投递队列的退避与到期选择、投递 id
│   ├── routing.ts  谁是 Router：切换规则、汇报投给谁、交接说明
│   ├── watchdog.ts Watchdog 的信号、冷却、投给它的摘要
│   ├── source.ts   Trigger 模型、按来源/发件人准入、payload 解析、投给 Router 的事件正文
│   └── spill.ts    截断
├── host/           唯一接触 OpenCode API 的一层
│   ├── store.ts    工单 / 队列 / 回执 / 事件原文 / 暂停状态
│   ├── sessions.ts 建会话、唤醒、静默注入
│   ├── router.ts   固定 id 的 Router 会话
│   ├── queue.ts    持久队列的排空循环
│   ├── recover.ts  重启恢复
│   ├── trigger.ts  事件准入：去重 → 准入 → 存原文 → 投递
│   ├── watch.ts    worker 空闲处理（没汇报就停）
│   ├── activity.ts 会话状态监听（中断/模型失败后停住）、worker 轨迹摘要
│   ├── watchdog.ts Watchdog 会话：定时收集信号、有新的才叫醒
│   ├── workspace.ts 按工单建工作树
│   ├── speculation.ts 投机工单的收尾：无声丢弃（删排队消息、删工作树）、时间预算、接手后恢复权限
│   ├── server.ts   本地 HTTP：/trigger、/、/api/board、/health
│   └── models.ts   `provider/model` 解析
├── prompts.ts      Router、worker、Watchdog 的提示词
└── index.ts        注册 agent、12 个工具与 `/super-router` 命令
```

`core/` 不 import `host/`，也不做 I/O。以后要换宿主，切这一刀。

## 怎么验

```sh
pnpm typecheck
pnpm test
```

**已验证的和未验证的分开写在 [docs/api-notes.md](./docs/api-notes.md)**，别把它当成都跑通了。
端到端那条链（派单→worker 跑→汇报→Router 醒）在真实模型上跑通过一次（2026-12-09，见 [BACKLOG.md](./BACKLOG.md)），
但那是这次改动之前的代码。仍未在真实宿主上验证的：`tell` 用 `steer` 的投递时机、空闲钩子（没汇报就停）、
状态监听与 Watchdog（`ctx.event.subscribe`、`session.context`）、
`isolation: "worktree"`、队列的退避/暂停路径、`create({model})` 是否真钉住 worker 的模型、投机执行。
