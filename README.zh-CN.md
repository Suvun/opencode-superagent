# opencode-superagent

[English](README.md) | **简体中文**

**OpenCode 上的 super-agent。** 你只和一个 Router 说话：它不亲自动手，只把你的原话派成工单，
每张工单交给一个独立的 worker 会话去做，做完由 worker 汇报、Router 转述给你。

按 DeepSeek Harness 团队《Super-agent 设计探索》的核心做的，只取最要紧的三条：

1. **Router 只派单，不干活。** worker 的上下文互相隔离，只向 Router 汇报，Router 的上下文不会被干活的细节撑爆。
   这一条不只靠提示词：Router / Watchdog 调动手的工具（shell、edit、subagent……）会在工具层直接被拒绝。
2. **异步、可插话。** 派单立刻返回，不等 worker 做完；做的过程中随时可以补话（`tell`）或叫停（`stop_ticket`）。
3. **状态在会话之外。** 工单和待投递的消息都落盘，投递失败按退避重试；插件或后台重启后，没做完的工单会自动续上。

围绕这三条补上的：Watchdog 盯住卡住、停住、投不出去的工单；提供商连不上时自动给 worker / Router / Watchdog 换模型；
本地 HTTP 事件入口和只读面板。论文里的其余部分（IM 入口、主动推送、存算分离、跨设备）没做，记在 [BACKLOG.md](./BACKLOG.md)。

## 安装

还没发到 npm。**装进全局配置**（`~/.config/opencode/opencode.json`），只装一次：

```jsonc
// 全局配置：从 git 装
{ "plugins": ["github:starCarlos/opencode-superagent#main"] }
```

或者用命令行，它写进的就是全局配置：

```sh
opencode plugin add github:starCarlos/opencode-superagent#main
```

装完**重启 OpenCode 应用**（不是只重启对话）。从 Git 装就是完整的：标题栏的 Router 按钮、`/router`、侧栏面板、
worker 自动标已读都在里面，不用自己构建。带上 `#main`，之后 `opencode plugin update` 能拿到新版本。

全局装是必需的，不是推荐：Router 住在家目录里，它的工具由家目录那份插件实例提供，只装在某个项目里的话，
Router 会话里就没有调度工具。也不要在项目的 `opencode.json` 里再装一份：同名插件会以项目里那份为准，
那个项目里跑的就是另一个版本。

## 怎么用

全局只有一个 Router，像 dsh-world 的「家会话」：它住在固定的家目录里（默认 `~/.local/share/opencode-superagent`，
可以用 `home` 选项改），不属于任何项目。你所有项目的事都跟它说，它把 worker 派到对应的项目里干活。

1. 在任何项目里都能找到它（桌面端）：
   - 点标题栏的 **⚡ Router** 按钮（窗口较窄时只显示成左下角的对话气泡图标），或按 `Cmd+Alt+R`
     （可在 设置 › 快捷键 里改），直接打开 Router 会话；有要人看的单时按钮上会带数字。
   - 在任意会话的输入框里敲 `/router 在 my_note 里整理笔记`：这句话直接交给 Router，然后切到 Router 看回复。
   - 也可以在 OpenCode 里打开家目录 `~/.local/share/opencode-superagent`，标题为 **⚡ Super Router** 的会话就是它。

   <img src="docs/images/router-slash.png" alt="输入框里敲 /router 时的命令提示" width="480">
   <img src="docs/images/router-button.png" alt="左下角的 Router 按钮" width="120">

   第一次启动时插件自动建它（id 由家目录哈希派生）。想换一个：在任意会话里敲 `/super-router new` 新建，
   或者自己开一个会话敲 `/super-router here` 把它设为 Router。详见下面「Router 可以新建和更换」。
   它被挪进了别的项目的话，插件启动时会挪回家目录。
2. 说清是哪个项目的事。它把你的原话 `delegate` 出去，worker 建在那个项目的目录里、在自己的会话里干活
   （顶层会话，不挂在 Router 下面，原因见后文）。
   Router 认得你在 OpenCode 里打开过的项目（`superagent_projects` 列出），按名字或绝对路径都行；
   你没说、上下文也看不出来时，它会先问你是哪个项目。
3. worker 用 `report` 汇报，Router 转述给你

## 配置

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

| 选项 | 默认 | 说明 |
|---|---|---|
| `routerModel` | 宿主默认 | Router 用便宜模型。它只做分派和转述，不值得用最强的。可以写成数组，见「模型失败自动切换」 |
| `workerModel` | 宿主默认 | worker 用强模型，这一层决定产出质量。可以写成数组 |
| `fallbackModels` | 无 | 三种角色共用的备用模型，接在各自列表后面。只配它也行：平时用宿主默认，默认模型连不上才换 |
| `failoverAttempts` | 2 | 同一模型连续失败几次后换下一个；限流（429）第一次就换 |
| `failoverCooldownMinutes` | 10 | 失败的提供商冷却多久，期间新会话和切换都跳过它 |
| `maxWorkers` | 4 | 同时最多几个任务在跑；满了 `delegate` 会拒绝并列出占用者 |
| `reportLimit` | 1200 | 汇报投给 Router 时的正文上限，超出截断，全文留在工单里 |
| `home` | `~/.local/share/opencode-superagent` | 家目录：Router 和 Watchdog 住在这里，不算项目 |
| `port` | 7419 | 本地 HTTP 服务端口（事件入口 + 面板），全局一个；`0` 表示不起 |
| `host` | `127.0.0.1` | 监听地址。**默认只听本机**，改成 `0.0.0.0` 前先想清楚 |
| `allowedSenders` | 不限制 | 事件入口放行哪些发件人，写法 `"来源:发件人"` 或 `"来源:*"`。空数组 = 谁都不放行；类型写错按空名单处理。见「事件入口」 |
| `watchdogModel` | 宿主默认 | Watchdog 会话用的模型。它只读轨迹、催一句，便宜模型够用。可以写成数组 |
| `watchdogIntervalMinutes` | 5 | 每隔几分钟收集一次信号；`0` 表示不起 Watchdog（不建会话、不叫醒模型），状态监听照常工作。见「Watchdog」 |
| `stalledMinutes` | 20 | worker 一直在跑、这么久没汇报也没收到新输入，算「卡住了」 |

旧版本的 `isolation`、`speculation`、`speculationRules`、`maxSpeculative`、`speculativeMinutes` 已经移除（见 BACKLOG「已移除（项目收窄）」）。
配置里还写着不会报错，启动时日志里提醒一句，然后忽略。

## 工具

| 工具 | 谁用 | 做什么 |
|---|---|---|
| `superagent_delegate` | Router | 派单，立刻返回，不等待。`request` 放用户原话，外部事件传 `trigger_id`，`project` 指定项目，可选 `note` |
| `superagent_projects` | 都能用 | 列出已知项目（在 OpenCode 里打开过的），最近用过的在前，附进行中的单数 |
| `superagent_tickets` | 都能用 | 列出工单 |
| `superagent_ticket_detail` | 都能用 | 单个工单全文，含汇报原文和投递过的输入 |
| `superagent_stop_ticket` | Router | 终止工单并中断 worker，如实说明有没有真打断 |
| `superagent_tell` | Router | 往任务里补话，不打断当前这一步；`done`/`failed` 的工单会重新打开续跑 |
| `superagent_pause` | Router | 全局暂停/恢复派单与投递 |
| `superagent_health` | 都能用 | 并发占用、队列积压、失败投递、是否需要人 |
| `superagent_retry_dead` | Router | 重发 5 次后放弃的投递 |
| `superagent_report` | worker | 汇报：`progress` / `question` / `done` / `failed` |
| `superagent_router` | 除 worker 外 | 查看、新建或更换 Router 会话（`status` / `new` / `adopt`）；Watchdog 只能 `status` |
| `superagent_worker_trace` | 除 worker 外 | 一张工单的 worker 最近几条消息的摘要（默认 8 条、最多 20，每条正文前 300 字），加上它现在是 idle/busy/retry、持续多久 |
| `superagent_escalate` | 只有 Watchdog | 把一张没结束的工单拉到 `attention` 并叫醒现在的 Router，附上原因 |
| `superagent_session_read` | 都能用 | 读一个被 `@session:<id>` 引用的会话。worker 分页读内容，且只能读自己工单引用过的；Router / Watchdog 只拿到摘要（标题、所在目录、消息数） |

工具是全局注册的，宿主不按角色分发。「谁用」一列标 Router 的五个，worker 会话调用时一律被拒
（按会话 id 认出是不是 worker），否则 worker 可以暂停调度、停掉别人的工单、往别的 worker 里塞话。
Watchdog 会话也按 id 认：它能用 `tell` / `stop_ticket` / `retry_dead` 和只读工具，
不能 `delegate`、`pause`，也不能新建或更换 Router（工具和 `/super-router` 都一样）。

## 侧栏面板

<img src="docs/images/board-panel.png" alt="侧栏的 Superagent 面板：运行中、待投递、死信、工单数，工单列表和最近事件" width="320">

会话侧栏里有一个常驻的 **Superagent** 标签（钉在最前，关不掉），点开就是工单总览：
状态、队列、工单列表（点进去看完整汇报）、插话记录、死信。

**它只在插件以包的形式安装时才出现**（从 Git、npm 或 tarball 装都算，按上面「安装」做就是）。
这是宿主的行为，不是我们的选择：实测同一份代码，
`plugins: ["./"]`（目录加载）下宿主报 `features: {server: true}`、没有 `gui`；
打成 tarball 按 `file:` 安装后变成 `{server: true, gui: true}`，面板才会加载。
原因是桌面端主进程只读**已安装包**的 `./gui-experimental` 导出。

面板产物 `dist/gui-experimental.cjs` 提交在仓库里，从 Git 安装时宿主不跑构建，直接用它。

**改本仓库代码时**：目录加载看不到面板，用下面这条把本地代码装进全局配置再试：

```sh
pnpm run install:gui   # 构建面板产物 → pnpm pack → 把全局 opencode.json 里本插件那项指向 tarball（保留 options 和别的插件，先备份）
# 然后重启 OpenCode 应用（不是只重启对话）
```

之后改 `src/` 不会自动生效，要重跑 `install:gui`。改了 `src/gui*.tsx` 要连同重新构建的 `dist/` 一起提交，
`tests/dist.test.ts` 会把仓库里的产物和当前源码重新构建的结果逐字节比对，忘了就会失败。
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
服务/应用，面板和事件入口才会出现；只重启对话不行。没起服务时 14 个工具照常可用，只是没有面板。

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

**模型失败自动切换。**
宿主遇到连不上、超时、限流、5xx 会**无限重试同一个模型**，不报失败。worker、Router、Watchdog 用的是同一家提供商的话，
它一坏三者一起卡住，也就没人能把「卡住了」告诉你。所以插件挂在宿主的 `retry` 钩子上：
worker / Router / Watchdog 在同一模型上连续失败 `failoverAttempts` 次（限流第一次），
就 `switchModel` 到候选列表里下一个**不同提供商**、且不在冷却的模型，并让宿主立刻重试；失败的那家冷却
`failoverCooldownMinutes` 分钟，期间新派的单也跳过它。鉴权失败、请求本身有错不换（换了也救不了，该让人知道）。
候选都用不了时不动宿主的重试，交给 Watchdog 的 `retrying` 信号。用户自己开的会话不碰。
`superagent_health` 的 `failover` 里看得到候选、冷却中的提供商和最近几次切换。
只按提供商 id 区分：两个 id 不同但走同一个中转地址的提供商，换过去照样失败，再过门槛会接着往下换——候选里最好放一个走别的线路的。
2026-12-10 在真实宿主上验过：换模型后下一次尝试就用新模型。

**调度会话动手的工具闸。**
Router / Watchdog 的权限规则里有 `shell`/`edit`/`subagent` 等 deny，但宿主把用户全局配置里的规则追加在 agent 规则**后面**，
后面的盖前面的：全局里写了 `subagent general allow`，只挂了 `super-router` agent、没有会话级规则的会话就真能开子代理改文件（实测过）。
所以插件还把宿主的 `shell`/`edit`/`write`/`execute`/`subagent` 等内置工具包了一层：调用方的 agent 是 `super-router`/`super-watchdog`，
或者会话是现在的 / 换下来的 Router、Watchdog，就直接返回拒绝，不执行。判断出错时放行（权限规则仍在第一道）。
`superagent_health` 的 `dispatcher_guard` 列出实际包上了哪些工具。2026-12-10 在真实宿主上验过：模型发起的 subagent 调用被拒，拒绝原因能传到模型。

**worker 会话不留未读蓝点。**
你只和 Router 说话，worker 的结果由 Router 转述，worker 会话本身没人需要点开。插件建 worker 时在会话 metadata 里打上
`superagent: {role: "worker"}` 标记；桌面端那一半（侧栏面板所在的 GUI 包，在应用主进程里跑）看到带标记的会话变空闲就标已读，
启动时也会把以前留下的清掉。服务端插件没有「标已读」的接口，所以这件事只能由桌面端做：**目录加载（`plugins: ["./"]`）时不生效**（见「侧栏面板」），
从 git 装的话没有 GUI 包，蓝点照旧。加标记之前建的 worker，插件启动时会补一次标记。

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

**全局一个调度者。**
宿主为每个打开的项目各跑一遍 `setup`，但这些实例共用同一份插件模块（真机验证过，见 [docs/api-notes.md](docs/api-notes.md)）。
所以用模块级状态选出一个「当家」的实例，由它管只能有一份的东西：Router 会话、投递队列、重启恢复、Watchdog、状态监听、HTTP 服务。
当家的项目被关掉，还开着的项目接手（`src/host/global.ts`）。为什么不是每个实例都跑一份：事件订阅是全局的，
每个实例都收到所有项目的执行事件；队列和 Watchdog 作用在同一份存储上，跑几份就投几遍、催几遍。
钩子（空闲、模型重试、工具闸）是按项目触发的，每个实例都装，各管各项目里的会话。

工单、队列、回执、「谁是 Router」、暂停状态、并发上限都是全局一份，记在存储的 `ws/global/` 前缀下（`src/host/scope.ts`）。
**旧数据不迁移**：以前按项目分开存的工单（`ws/<目录哈希>/` 下）和更早不带前缀的记录都留在原处，不会冒出来，也不会被恢复。
各项目以前的 Router 会话还在：插件加载那个项目时把它标成「已停用」，在里面调调度工具会被指到现在的 Router。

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

桌面端附带的文件存在项目外面：`<系统临时目录>/opencode/uploads/<随机目录>/`，读它除了 `read` 还要 `external_directory`。
Router 只放行这一个目录，项目外别的地方不放：它能不问人联网，再能不问人读整个磁盘（`~/.ssh` 之类），一段恶意网页就能让它读了密钥再发出去。
在那个弹框上点「始终允许」本来也没用，只记住了那一次的随机目录。
启动时刷新规则后会读回来确认，结果（`unchanged` / `updated` / `rewritten` / `not-applied` / `error`）记在 `health` 的 `router_permissions` 里。
Router 规则末尾的 `browser * allow` 和 `skill browser allow` 不是插件加的，是桌面端内置浏览器给这个会话打开时加的，关掉时再拿走，插件不碰它。
不想让 Router 用浏览器，就在应用里把这个会话的浏览器关掉。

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

暂停时只报 `undelivered`：暂停是人的决定，那段时间不动是正常的。同一个信号 30 分钟内不重复报，消失过再出现的立刻报。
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

**@ 一个会话：引用随工单带给 worker。**
在输入框里 `@` 另一个会话时，宿主放进消息的只是一个 `@session:<id>` 文本记号，那个会话的内容并没有跟进来。
以前 Router 收到这种消息只能回答「那个会话我看不到」，再反问它在哪个项目（实际遇到过）。现在分两层处理：

- **派单时由插件解析。** `delegate` 认出请求里的 `@session:<id>`，查出是哪个会话、在哪个目录，记到工单的 `references` 上，
  并写进派单说明。没填 `project`、而引用的会话都在同一个项目里时，工单直接派到那个项目，不用再问用户。
  `tell` 的补话里新 `@` 的会话同样会记上。
- **worker 读全文，Router 只看摘要。** `superagent_session_read` 对 worker 分页返回内容（每条消息默认截到 1500 字，可调），
  对 Router / Watchdog 只返回标题、所在目录和消息数。Router 是常驻会话，读进来的正文之后每一轮都要带着；
  「那个会话里说的对不对」也该由 worker 读了全文之后判断。

两条限制：worker 只能读**自己这张工单引用过**的会话——它的权限是全开的，但读谁的对话得是用户点了名的；
外部事件正文里的 `@session` 不认，不能让一段外来文字指定 worker 去读哪个会话。
**未在真实宿主验证**：`session.context` 返回的消息形状（摘要函数认不出时退回 JSON 截断）、模型是否照提示词把引用原样留在 `request` 里。

**Router 转交原话，不改写。**
`delegate` 的 `request` 放用户原话（几轮才说清的就按先后拼起来），提示词明确不让 Router 拆步骤、定方案、
写验收标准——那是 worker 的活，它的模型更强、看得到代码。确实要补背景用可选的 `note`：只写归属和用户明确说过的限制，
上限 200 字，超了直接拒，不截断。外部事件用 `trigger_id`，原文由系统交给 worker。

**结束了的工单可以续跑。**
对 `done`/`failed` 的工单 `tell`，工单重新打开，worker 在原来的会话里接着做，之前的上下文还在。
`stopped` 不行——那是人的决定，要接着做得重新派单。续跑**不检查并发上限**。

**工作目录：同一个项目里的 worker 共用一个检出。**
worker 建在派单时指定的项目目录里，同一个项目的 worker 在同一个检出里干活。提示词明确禁止切分支、`git stash`/`reset`/`checkout`
掉别人的改动，只改和自己任务有关的文件、只 `add` 自己的文件——同一个检出里切分支会互相踩。
worker 之间的隔离是**上下文**隔离（每张工单一个独立会话），不是文件系统隔离。

**旧数据。** 存储里可能还留着旧版本写下的工单：带 `speculative` / `speculationReason` / `directory` 字段，或者状态是 `dropped`。
多出来的字段直接忽略；`dropped` 按终态对待——不收汇报、不收补话、不占并发名额，也不挡同一条事件重新派单。

## 结构

```
src/
├── core/           纯领域逻辑，不含任何 OpenCode API
│   ├── types.ts    Ticket / Input / 状态
│   ├── tickets.ts  状态迁移、去重指纹、恢复说明、没汇报就停 / 停住了 / Watchdog 上报的判定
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
│   ├── server.ts   本地 HTTP：/trigger、/、/api/board、/health
│   └── models.ts   `provider/model` 解析
├── prompts.ts      Router、worker、Watchdog 的提示词
└── index.ts        注册 agent、14 个工具与 `/super-router` 命令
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
队列的退避/暂停路径、`create({model})` 是否真钉住 worker 的模型。
