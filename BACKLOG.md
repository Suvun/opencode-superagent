# Backlog

按「缺了会怎样」排序，不按「好不好做」。已完成的一并列出，标明验证到什么程度。

## 已完成

- [x] **固定 id 的 Router 会话**。按目录哈希派生 `ses_superagent_router_<hash>`，有就复用。
      已验证：建出、标题 `⚡ Super Router`、`session.get` 能按 id 取回。
      （worker 后来改成不带 `parentID` 的顶层会话，原先「UI 里是否分组」这条不再适用。）
- [x] **Router 结构上不能动手**。`shell`/`edit`/`execute` 权限 deny。
      已验证：`ctx.permission.assert` 三项均返回 `Permission denied`，对照组 allow 放行。
- [x] **派单后立刻应答**。`delegate` 不等待，直接返回工单号。
- [x] **汇报去重**。`status + 正文` 指纹，重试只投一次。纯函数测试覆盖。
      后来补了一个条件：指纹相同**且不会改变工单状态**才算重复。修掉了「答复之后 worker 原样再问一遍，
      工单进了 attention 但 Router 没被叫醒」。
- [x] **已结束工单不收迟到汇报**。`stopped`/`failed` 之后什么都不收，`done` 之后只收 `failed`；
      不收的既不记录也不转给 Router。原样重试的仍按「内容相同」处理。测试覆盖。
- [x] **汇报截断（Inline & Spill 最小版）**。超 `reportLimit` 截断，全文留工单。测试覆盖。
- [x] **持久投递队列**。落盘 Effect + 2s 排空 + 2s→60s 退避 + 5 次放弃且不删。
      纯逻辑（退避/到期/死亡）有测试；排空循环本身只能靠运行时验证。
- [x] **用户中途插话**。`superagent_tell` 把消息投进正在跑的 worker，不打断当前步骤。
      现在用 `steer` 投递：worker 当前这一步结束就收到，不用等整个回合结束（以前实际是 `queue`）。
      汇报投给 Router 仍是 `queue`。依据是宿主类型注释，**未在真实宿主验证**。
- [x] **worker 不能调调度工具**。worker 会话调 `delegate`/`stop_ticket`/`tell`/`pause`/`retry_dead` 一律被拒；
      `tickets`/`ticket_detail`/`health`/`report` 不拦。测试覆盖。
- [x] **Router 转交原话**。提示词改成转交原话、不拆步骤不写验收标准；`delegate` 新增可选 `note`
      （路由背景/用户明确的限制，上限 200 字，超了直接拒）。模型实际是否照做未在真实会话里观察过。
- [x] **并发上限**。`maxWorkers` 满了拒绝派单并列出占用者。
- [x] **重启恢复**。`open` 状态的工单投续跑说明；worker 会话没了标 failed；`attention` 不自动唤醒。
- [x] **暂停/恢复**。`superagent_pause`，暂停时队列挂起不投也不丢。
- [x] **健康视图**。`superagent_health`：并发占用、队列积压、失败投递、需要人拍板的工单。
- [x] **死信可救**。失败 5 次的投递留在存储里，`superagent_retry_dead` 可重发。
      失败记在工单的 `deliveryFailure` 字段上，不再用一条 question 汇报覆盖 `report`；未结束的工单同时拉到
      `attention`，已结束的状态不变但同样被标记，并出现在 `health` 的 `needs_person` 和面板的需要人看里；
      重发成功后标记自动清掉。
- [x] **Router 不能用 subagent 绕过限制**。`subagent` 也 deny 了（reviewer 指出的漏洞）。
- [x] **派单不留幽灵会话**。工单落盘失败时中断已经开起来的 worker。
- [x] **停止时取消待投递**。`stop_ticket` 会删掉该工单排队的 Effect，否则队列下一轮会把已停的 worker 重新唤醒。
- [x] **答复后工单回到 open**。`tell` 回答 question 时把 `attention` 迁回 `open`，否则 health 一直报需要人、重启也不续跑。
- [x] **投递与记账解耦**。队列投递成功后才删记录，删失败只记日志（不再重复投并伪造 attention）；
      `report` 入队失败会回滚去重指纹，避免汇报永久丢失。
- [x] **恢复不误判**。`session.get` 只有报错文本像「不存在」才标 failed，启动期瞬时错误跳过本轮。
- [x] **派单不留窗口**。并发判断加了在途占位；`spawnWorker` 里 prompt 失败会 interrupt + remove 掉刚建的会话。
      占位后来改为保持到工单落盘之后才释放（原来在落盘前就释放，有一个小窗口）。
- [x] **投递 id 不撞**。id 加了进程内序号；以前是「前缀-工单-毫秒」，同一毫秒对同一工单入队两条会互相覆盖并丢一条。
- [x] **core 单元测试**。54 个用例覆盖状态迁移、终态规则、去重、退避、到期选择、截断、复活、attention 与 reopen。
      现在全仓共 430 个用例（14 个测试文件）：除了 core 的纯函数，还有用假宿主把插件 `setup` 真跑起来的工具层用例（`tests/tools.test.ts`）。

## 已验证端到端

- [x] **端到端跑通**（2026-12-09，`local-llm/gpt-6.2-sol`）。一次真实会话里：
      Router 收到请求 → 调 `superagent_delegate` → worker 会话创建并执行 → 写出文件 →
      `superagent_report` 回传 → Router 收到「已完成」并转述。四步都确认了。
      过程中查出并修掉两个真问题：worker 继承 Router 的 deny 权限（什么都干不了）、
      `parentID` 导致的子代理深度上限与重复通知。

## 必须先做完的
- [ ] **队列在真实运行中的表现**。端到端跑过一次成功投递，但退避、重入、暂停这些路径没在运行时走过。
- [ ] **验证 `create({model})` 是否真给 worker 钉住模型**。`Session.Info` 不回传 model，只能看实际调用。
- [x] **在真实宿主上验证模型失败自动切换**（2026-12-10）。测试工作区里配了一个指向关闭端口的提供商当 worker 首选、
      另一家能用的提供商当备用：worker 第一次 `ECONNREFUSED`，宿主退避 2 秒再失败一次，钩子 `switchModel`，
      下一次尝试就在新模型上跑通，写完文件、汇报 done，Router 收到；坏的那家进了 10 分钟冷却。
      顺带查出宿主的 `attempt` 是「接下来第几次尝试」（第一次失败后就是 2），原先按失败次数算，第一次失败就换了，已改。
- [x] **在真实宿主上验证调度会话工具闸**（2026-12-10）。只挂 `super-router` agent、没有会话规则的会话被要求开 general 子代理：
      subagent 调用被拒，模型看到「拒绝执行 subagent：…」，没有子会话、没有文件。
      第一次验时返回的是 `{content}`，subagent 声明了输出结构，宿主只报「Tool did not return its declared output」，改成抛错后原因能传到模型。
      已知缺口：工具包装如果是整个服务一份（而不是每个工作区一份），只有第一个工作区的「按会话认」生效，按 agent 认不受影响。

## 让它更像 super agent

- [x] **worker 静默检测（没汇报就停的那一半）**。用 `session.hook("experimental.idle")`：工单还是 `open` 时，
      第一次由系统直接催 worker 汇报（不惊动 Router），再犯就拉到 `attention` 并叫醒 Router（「没汇报就停了」），
      名额随之放出。它自己名下还有后台工作、或还有投给它的消息在队列里时不判。
      **未在真实宿主验证**（只在假宿主上测过）。
      钩子在中断/模型失败后不触发的那一半，现在由下面的状态监听兜。
- [x] **Watchdog**（2026-12-09，假宿主测试覆盖，**未在真实宿主验证**）。两层：
      - 状态监听（不用模型）：订阅 `session.status`，内存里记每个会话的 idle/busy/retry 和起点。worker 变 idle，
        5 秒后仍是 idle、空闲钩子没来过、工单 `open`、没有投给它的消息在路上，就判成「被中断或模型调用失败后停住」：
        工单拉到 `attention`，叫醒现在的 Router（「停住了，没有汇报」），不叫醒 worker（可能是人手动停的）。
      - Watchdog 会话：每 `watchdogIntervalMinutes`（默认 5）分钟收集四种信号（`stalled`/`retrying`/`undelivered`/`queue-stuck`），
        30 分钟冷却，有新的才建会话并投摘要，没有就不叫醒模型。它只通过工具行动：`worker_trace` 看轨迹、`tell` 催、
        `escalate` 交给 Router、`stop_ticket`、`retry_dead`；不能 `delegate`/`pause`/换 Router。
      「一直 busy 但没进展」现在能看出来（`stalled`）；「方向是否偏离」交给 Watchdog 读轨迹后判断，程序层不猜。
- [ ] **重派**（部分解决）。`done`/`failed` 的工单现在可以 `tell` 续跑：重新打开，在原 worker 会话里接着做
      （续跑不检查并发上限）。`stopped` 之后仍要重新派单、重述任务；应该能从工单直接重开。
- [x] **面板**。已做，见下面「信道」一节（HTTP 页面 + 侧栏面板）。
- [ ] **提示词在线可改**。现在改 Router 提示词要改代码。
      `ctx.agent.transform` + `ctx.agent.reload()` 应该能做，未验证。

## 已知取舍（确认过，不改）

- **去重会吞掉重复的 progress**。worker 连续两次报同样正文，第二次不投。
  状态轮询式的汇报会丢信息，但重复唤醒 Router 的代价更大。
- **`stop_ticket` 中途崩溃**：工单已存 `stopped` 但 `interrupt` 没生效，worker 会继续跑到自己结束。
  它的后续 `report` 不会改动已停止的工单（`stopped` 只接受被 `done` 覆盖以外的任何改动都被拒），
  所以状态不会错乱，但那个 worker 白跑一段。

## 已知未覆盖

- [ ] **`@session` 引用未在真实宿主验证**（2026-12-10 加的，假宿主测试覆盖）。起因：用户在 Router 里 `@` 了另一个会话问
      「那里说第三章和第五章可以跳过，是真的吗」，Router 回答看不到并反问在哪个项目。查到的事实：宿主放进消息的只是
      `@session:<id>` 这段文本，`files`、附件都是空的；Router 那一轮没有调用任何工具。
      做法：`delegate` / `tell` 解析引用并记到工单的 `references`，没说项目时按被引用会话所在目录定项目；
      新工具 `superagent_session_read`，worker 分页读内容（只限自己工单引用的），Router / Watchdog 只拿摘要。
      没验证的：`session.context` 在真实宿主上返回的消息形状；模型是否把引用原样留在 `request` 里；
      宿主自己有没有读会话的内置工具（没找到能列出工具的接口，所以不知道普通会话里 `@` 会话是怎么读到内容的）。
      英文 README 只加了工具表里的一行，这一节的说明只写在了中文 README 里。

- [ ] **事件去重只在单进程内原子**。`intake` 用了一个在途集合挡同进程并发，跨进程的
      「同一条事件同时到两次」仍可能投两遍（取舍：重复投递比丢事件便宜）。
- [ ] **worker 静默停住时工单永远 `open`**（大部分已处理，未在真实宿主验证）。2026-12-09 实测遇到一次：
      worker 被重启打断后 `recover` 成功投了续跑消息，它做了两步工具调用就 idle 了，没有调 `report`。
      现在用空闲钩子处理（见上「worker 静默检测」），钩子不触发的中断/模型失败由状态监听兜（见上「Watchdog」），
      两者都只在假宿主上测过。仍然覆盖不到的：插件重启后、worker 下一次状态变化之前，状态监听不知道它停没停。
- [ ] **`tell` 用 `steer` 的投递时机未在真实宿主验证**。「当前这一步结束就到」来自宿主类型注释。
- [ ] **`allowedSenders` 依赖适配器如实填写 `from`**。`from` 是调用方自己填的，HTTP 入口没有鉴权；
      名单挡得住「没配进来的适配器」，挡不住一个会冒名的调用方。接 GitHub/IM 时要在适配器里做签名校验。
- [ ] **续跑不检查并发上限**。对 `done`/`failed` 的工单 `tell` 会直接重开，可能让在跑的超过 `maxWorkers`。
- [ ] **面板只在 package 源下加载**。目录加载（`plugins: ["./"]`）时宿主不读 `./gui-experimental`，
      面板不出现；装成 tarball 才行，代价是改代码要重新打包。已写进 README。
      真要顺手的话，可以做一个 `pnpm run dev` 同时盯着 src 变化自动重打包。
- [ ] **网页版三页现在算备用视图**。如果侧栏面板确认可用，可以删掉 `PANEL_HTML` 与那三条页面路由，
      只留 JSON 接口（少 400 行内联 HTML/JS）。
- [ ] **面板里还有 innerHTML 拼接**。新增的详情/死信视图用 `createElement` + `textContent`，
      但首页的统计卡片仍是字符串拼接（每处都过 `esc()`，复核确认没有注入点）。
      统一成 DOM 构建更干净，但没浏览器可验且现状是对的，先记着。
- [ ] **`setup` 只在服务进程启动时跑一次**。改了插件代码必须重启 OpenCode 服务，
      否则内存里还是旧模块（已写进 README）。这解释了为什么「改了代码但面板没出现」。

- [ ] **`opencode session list` 不列出 Router 会话**（原因已查明，修复未在真实宿主验证）。
      宿主按项目 id 列会话，项目 id 取自仓库根提交。本机的 Router 建于 2026-12-09 09:43，当时根提交是
      `d8c3499`；09:57 一次 rebase 把根提交改写成 `0e146d1`，项目 id 跟着变了。Router 的 id 固定、有就复用，
      于是一直挂在旧项目 `d8c3499…` 下；之后建的 worker 归在新项目下，所以列表里有 worker、没有 Router。
      用 `opencode session export` 对比两者的 `projectID` 确认的。
      修法：`ensureRouter` 每次启动比一下项目 id，不一致就 `session.move` 回当前目录（假宿主测试覆盖）。
      **没验证的是**：对同一个目录 `move` 会不会让宿主重新归档项目 id。不会的话日志会提示，
      退路不用删会话了：`/super-router new` 新建一个（归在当前项目下，列表里看得到），旧的停用但保留。
- [x] **全局一个 Router，替代每个项目各一个**（2026-12-10，参照 dsh-world 的家会话）。每个项目各一个 Router 是设计问题：
      人要记住去哪个项目找哪个 Router，跨项目的事没人统筹。现在 Router 和 Watchdog 住在家目录 `~/.local/share/opencode-superagent`，
      `delegate` 带 `project`，worker 建在那个项目里；工单、队列、暂停、并发上限全局一份（`ws/global/`），端口固定 7419。
      真机探针先确认了可行性（见 docs/api-notes.md）：跨项目建会话、`prompt`、`synthetic` 都能用；事件订阅是全局的，钩子按项目触发。
      所以用模块级状态选一个当家的实例跑只能有一份的东西（`src/host/global.ts`），钩子每个实例都装。
      旧数据不迁移；各项目以前的 Router 标成已停用。必须全局安装。下面「存储按工作区隔开」那条的按项目前缀和认领已经拿掉。
- [x] **存储按工作区隔开**（2026-12-09，真实宿主实测第一步就撞出来的，修复未在真实宿主验证）。
      宿主的 `ctx.storage` 是整个插件一份、不分工作区；而端口和 Router 的派生 id 是按目录算的，存储是漏掉的那块。
      现象：加载一个测试目录，本仓库的 Router 会话 `ses_superagent_router_9d59c7e618af` 被 `session.move` 搬了过去；
      两个工作区的 `/api/board` 返回同一批工单。原因是 `state/router`、`ticket/`、`effect/` 等键不分工作区，
      加上「Router 指针」和「归回当前项目」两个功能叠在一起。修法：`src/host/scope.ts` 给所有键加目录前缀，旧记录按 worker 会话所在目录认领。
      顺带修了三处同源的问题：模块级状态（队列的提前触发、派单占位）改为按工作区记；存储扫描原来只读第一页；
      交给宿主的权限规则数组先拷贝（宿主会就地追加全局规则，模块常量在各工作区间共用，Watchdog 的规则表被追加成了四份）。
- [ ] **Router 的 `subagent` 禁令可能被全局配置盖掉**（实测读到的规则表，未用模型验证）。宿主把全局配置里的规则追加在 agent 规则后面，
      `super-router` 的规则表里 `subagent * deny` 之后跟着 `subagent reviewer/explore/general allow`；按「后面的盖前面的」，
      Router 可能可以开 `general` 子代理替它动手。会话自己的规则里 deny 排在最后，但宿主怎么合并 agent 规则和会话规则没测过。
      要用 `ctx.permission.assert` 在真实宿主上探一次才能下结论。
- [x] **真实宿主实测，第二轮**（2026-12-09，宿主 2.5.1，默认模型 deepseek-v4.1-flash，19 次 `run`，测到一半触发停止条件）。
      **实测可用**：加载（端口、两个 agent、`/super-router` 命令注册、Router 在会话列表里）；基本流程（开口到转述约 34 秒，
      `request` 与用户原话逐字一致，Router 没自己动手）；`tell` 的 `steer`（worker 两步之间就收到）；question → attention → tell → done；
      `stop_ticket` 且迟到汇报不叫醒 Router；已结束工单续跑；没汇报就停（催一次、再犯上报，仅共用工作区模式）；并发上限；
      Router 归回当前项目（重启后被搬走的 Router 自己回来了，并出现在会话列表里）；工作区之间面板互相独立；Router 会话读文件不弹框。
      **实测不可用，已修（修复未再实测）**：异常停住与 Watchdog 的卡住/重试信号——宿主一条 `session.status` 都不发，
      状态监听改听 `session.execution.*`；会话上的 `browser * allow` / `skill * allow` 盖掉了全局配置里的禁令和技能名单（Router 工具从 38 个变 81 个），已去掉；
      旧的 Router 指针没删，一个工作树里提交着旧配置、宿主在那里跑起旧版本插件，又把别的项目的 Router 搬走了一次，现在每次启动都删。
      **未测**：事件入口、Router 新建/更换、投机执行（后来移除了）、死信、暂停/恢复、三个网页、Watchdog 会话本身、重启恢复。
- [x] **给 Router 附文件，读的时候弹「访问项目目录之外的文件」**（2026-12-10 实测修复）。附件在 `<临时目录>/opencode/uploads/<随机>/`，
      调度规则放行了这一个目录（两种路径写法）；用 super-router agent 读上传目录里的文件，不弹框，实测通过。
      同时查清 Router 末尾的 `browser * allow` / `skill browser allow` 是桌面端浏览器开关加的（开关管增删，判定时宿主也不看这条），
      插件不再删它，之前每次启动来回改的情况没了；刷新结果读回确认后记在 health 的 `router_permissions`，实测 `unchanged`。
- [ ] **只用 `super-router` agent、不带会话规则的会话能开子代理动手**（实测）。宿主把全局配置里的规则追加在 agent 规则后面，
      全局的 `subagent general/explore/reviewer allow` 盖掉了 agent 上的 `subagent * deny`。Router 会话本身是安全的（会话规则排在更后面，实测它没有子代理工具），
      但在界面里把任意会话的 agent 切成 `super-router`、或 `opencode run --agent super-router` 新开的会话不受约束。目前没有办法在 agent 这一层压过全局规则。
- [ ] **每次派单都被 paste-to-file 插件转成文件**（实测）。派单说明固定九百多字，超过该插件的 600 字上限，
      于是每单都在工作区根目录写一个 `pastes/<时间戳>.txt`，worker 多读一步，还弄脏 git 状态。不是本插件的代码；
      要么把派单说明压到 600 字以内，要么让那个插件放过程序投递的消息。
- [ ] **面板的工单详情不显示 `note` / `origin` / `deliveryFailure`**（实测），`/api/ticket` 的投影里没有这几项。
- [ ] **Router 会编原因**（实测一次）：上报「没汇报就停」时它断言「worker 串了上一单的要求」，实际原因它看不到。提示词里可以加一句「不知道原因就说不知道」。
- [x] **调度会话读文件不再逐次问人**（2026-12-09，实际遇到后修的）。Router 的规则表原先只有四条 deny，
      没匹配上的动作宿主一律弹框；让它总结一段粘贴文本连弹了四次 glob。现在只读动作明确放行，Router 与 Watchdog
      共用 `src/host/permissions.ts`；旧 Router 会话启动时补规则并保留会话上已有的。
      查证方式：用 `opencode api GET /api/agent` 和 `/api/session/<id>` 读出 `build` 与 Router 的规则表对比。
      未验证：补规则用的 `session.update({permissions})` 是否即时生效；「后面的规则盖前面的」这条语义。
- [x] **Watchdog 审查后的几处收紧**（2026-12-09）。Watchdog 只能给 `open` 的工单补话（否则等于替人回答问题或替人决定重开），
      它的补话在 worker 那边显示为「Watchdog 提醒」；Watchdog 会话不能被设为 Router；同一个信号的冷却每报一次翻倍、
      封顶一天（一个不会自己消失的信号原先会每半小时叫醒它一次）；催问和停住上报在入队失败时回滚工单；
      `maxWorkers: 0.5` 这类配置不再被取整成 0。
- [ ] **新建/更换 Router 未在真实宿主验证**（2026-12-09 加的，假宿主测试覆盖）。`/super-router` 命令与
      `superagent_router` 工具：`new` 新建并切换、`here`/`adopt` 接管已有会话；在途消息改投、工单改向新 Router 汇报、
      交接说明、旧 Router 停用且不能再调度、重启后保持。没验证的：`ctx.command.transform` 注册的命令在界面里
      能不能敲出来、`session.update({permissions})` 是否真的收掉已有会话的权限、命令回执（synthetic）怎么显示。
      已知边角：切换的瞬间如果队列正好在投某条给旧 Router 的消息，那条会送进旧会话。
      面板还不显示「现在的 Router 是谁」，只能用 `/super-router` 看。
- [ ] **Watchdog 未在真实宿主验证**（2026-12-09 加的，假宿主测试覆盖）。没验证的：`ctx.event.subscribe`
      是否真推 `session.status`、事件里的字段是不是类型定义写的那样、空闲钩子和 idle 状态事件谁先到
      （代码按「都有可能」写的：5 秒延迟 + 30 秒宽限）；`session.context` 返回的消息形状（`worker_trace` 认不出的退回 JSON 截断）；
      Watchdog agent 的注册和它的会话在界面里的样子；提示词让它「同一张工单只催一次」模型是否照做。
      两点局限照实记下：
      - **它和插件在同一个进程里**，进程死了它也死。这不是论文里那种独立的外部控制回路——插件整个挂掉时，
        没有任何东西会发现。投递队列真不转时，投给 Watchdog 的那条摘要也一样送不出去，只能在 `health` 里看到信号。
      - **提示词仍写死在代码里**，Watchdog 不能在线改提示词（Router 的也一样，见「提示词在线可改」）。
      另外：状态表只在内存里，重启后到下一次状态变化之前所有会话都是「未知」，那段时间不会有 `stalled`/`retrying`；
      存的 Watchdog 会话 `session.get` 失败就重建，宿主瞬时出错时可能多建一个。
- [ ] **worker 不能用 subagent**。不用 `parentID` 后它不再是子代理，但也没验证过它能开子代理。
- [ ] **report 被 paste-to-file 插件转成附件**。正文超过该插件的 `maxChars`（本机 600）时，
      Router 收到的是附件提示 + 需要自己 `read` 一次。不是我们的 bug，但 `reportLimit` 默认 1200
      比 600 大，实际会多吃一步。

- [ ] **MCP 工具不在 Router 的 deny 范围内**。`shell`/`edit`/`execute`/`subagent` 拦不住 MCP server
      提供的写能力工具（filesystem、github 之类），因为那些动作按 server 名生成，插件无法通用枚举。
      要锁死只能在 MCP 配置里对 Router 单独 deny，或不给它带写能力的 server。README 已写明这个边界。

## 需要时再做

- [ ] **工具调用拦截**。`ToolHooks` 拦不住调用（回调返回 void），只能
      `editor.update` 包一层 `execute`。现在没有需要它的场景。
      **判断标准**：拦截条件要读调用参数（命令里有 `sleep`、超时 > 30s）而不是能写成
      `action + resource` 字符串匹配时，才需要它。验证它必须真跑一次工具调用。

## 信道

- [x] **事件入口**。本地 `POST /trigger`，JSON 进来经两级准入投给 Router。
      去重按 `source + id`，回执保留 7 天。已验证（2026-12-09 curl 实跑 + 18 条服务测试）：
      接受、重复、噪音过滤、短内容过滤、空 body、坏 JSON 400、未知路径 404、超 64KB 413、
      `onTrigger`/`board` 抛错回 500 不崩、端口被占 reject（错误含端口号）、`close()` 幂等。
      之后改过（有测试覆盖，没再 curl 实跑）：删掉「短于 8 字拒绝」，改为按 `allowedSenders`
      （`"来源:发件人"` / `"来源:*"`）准入；`Host` 校验从 `/trigger` 扩到所有路由（面板页、`/api/*`、`/health`）。
- [x] **跨站写入的防线**（复核发现，已修）。`/trigger` 原先只看 body 不看 `content-type`，
      任意网页可以用 `text/plain` 简单请求往本机回环写事件 → Router 派单 → worker 有 shell/edit。
      现在非 JSON 一律 415，`Host` 必须是回环名/绑定地址（挡 DNS rebinding）否则 403。
      正文上限 4096、其余字段 200/60，不再让外部输入决定提示词长度。
      还验证了整条链：一条 accepted 事件让 Router 自己判断并派了单（工单出现在面板上）。
- [x] **侧栏面板**（2026-12-09）。会话侧栏里常驻的 Superagent 标签，Solid 组件，
      `vite` + `@opencode/plugin/gui/vite` 打成 `dist/gui-experimental.cjs`。
      已验证：宿主 `features: {server: true, gui: true}`、`/api/plugin/gui` 能读到并成功求值。
      **未验证：面板在真实界面里的样子**（看不到渲染结果，只能由人在应用里确认）。
- [x] **工单详情页与死信页**（2026-12-09）。`GET /ticket/<id>` 显示汇报全文、插话记录、队列消息；
      `GET /dead` 列出放弃投递的消息与失败原因，可链回工单。配套 `GET /api/ticket/<id>`、`GET /api/dead`。
      已验证：真实工单（`done` 那个）的完整汇报读出来了、不存在的工单 404、空死信返回 `[]`；
      三个视图用最小假 DOM 跑了内联脚本（`tests/panel.test.ts`），这条抓到过 `EffectView` 漏 `ticketID`。
      未验证：真实死信（需要连续 5 次投递失败，退避到 60s，没手工制造）、真实浏览器里的观感。
- [x] **面板**。`GET /` 单页，2 秒刷新，显示工单/队列/近期事件。
      用 HTTP 而不是桌面 GUI 插件——GUI 在这里没法验证。已验证：8029 字节单页、
      `/api/board` 返回真实工单与回执（含 `needsPerson`）、深色渲染不依赖外部资源。
- [ ] **IM 入口**。Telegram 长轮询优先（不需要公网/备案/企业审批），
      收到消息后转成 `POST /trigger` 即可，核心不用改。
- [ ] **`reply_to_channel` 工具**。现在 Router 只能回在自己的会话里；要真正 IM 双向需要它。
- [ ] **GitHub webhook 适配**。把 GitHub 的 payload 映射成 Trigger 字段，加签名校验。
      轮询版还要处理「本地缓存和 GitHub 真实状态不一致」。
- [ ] **手机端**。零开发：`opencode pair --remote`。

## 主动能力（文章第 3 节，最贵也最容易烦人）

- [ ] **两级过滤**：程序层白名单 fast path → 模型层 slow path。
      程序层现在有按来源/发件人的名单（`allowedSenders`），模型层就是 Router 自己判断；
      名单依赖适配器如实填 `from`，见「已知未覆盖」。
- [ ] **订阅与直通**：thread → session 映射，已归属的后续事件不经过 Router。
      已做前置一小步（假宿主测试覆盖）：通过准入的事件原文按去重键存下来（和回执同样保留 7 天）；
      投给 Router 的消息带「事件编号」和这条会话流上已有的工单（最多内联 5 张）；Router 用
      `superagent_delegate({ trigger_id })` 派单，worker 收到事件原文而不是转述；同一条事件只能派一次
      （被 stop 后可重派）；工单记下 `origin`（source / threadKey / triggerKey）。
      **后续事件仍然经过 Router**，还不是直通。
- [ ] **Eval / Decision 层**：算不算活、谁有权派。现在的 Ticket 是单层，没有这一层。
## 已移除（项目收窄）

2026-12-10 决定把项目收窄到核心（Router/Worker、工单、可靠投递、事件入口、Watchdog），下面两项连代码带测试一起删掉，不是修。

- **按工单隔离工作树（`isolation: "worktree"`）**：宿主 2.5.1 实测按目录各跑一份插件实例，工作树里的 worker 汇报到一个没有这张工单的实例，工单一直 `open`；论文要的隔离是上下文隔离（每张工单一个独立会话），不是文件系统隔离，共用工作区已经够用。
- **投机执行（`speculation` / `speculationRules` / `maxSpeculative` / `speculativeMinutes`，派单参数 `speculative` / `reason`，汇报状态 `dropped`）**：它强制用工作树，所以和上一项一起在真实宿主上不可用；论文里提前行动是可选项，没有它核心流程照样完整。

旧配置里还写着这些选项只在启动时提醒一句、然后忽略；存储里旧工单的 `speculative` / `speculationReason` / `directory` 字段被忽略，`dropped` 按终态对待。

## 多平台（明确不做，但记下结论）

- [ ] **不要在现阶段碰**。三家 API 都在快速变动，维护成本是 3 倍，收益是「每个平台一个较差版本」。
      要做应该是**独立控制平面**（Router 是进程，不是某个 harness 里的会话），不是一个插件。

## 明确不做

- 任务板 / DAG 依赖（那是另一类产品，见 opencode-ensemble）
- 自动 merge
- 多人权限体系
