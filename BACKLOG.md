# Backlog

按「缺了会怎样」排序，不按「好不好做」。已完成的一并列出，标明验证到什么程度。

## 已完成

- [x] **固定 id 的 Router 会话**。按目录哈希派生 `ses_superagent_router_<hash>`，有就复用。
      已验证：建出、标题 `⚡ Super Router`、`session.get` 能按 id 取回。
      未验证：`parentID` 是否在 UI 里把 worker 分组到 Router 下面。
- [x] **Router 结构上不能动手**。`shell`/`edit`/`execute` 权限 deny。
      已验证：`ctx.permission.assert` 三项均返回 `Permission denied`，对照组 allow 放行。
- [x] **派单后立刻应答**。`delegate` 不等待，直接返回工单号。
- [x] **汇报去重**。`status + 正文` 指纹，重试只投一次。纯函数测试覆盖。
- [x] **汇报截断（Inline & Spill 最小版）**。超 `reportLimit` 截断，全文留工单。测试覆盖。
- [x] **持久投递队列**。落盘 Effect + 2s 排空 + 2s→60s 退避 + 5 次放弃且不删。
      纯逻辑（退避/到期/死亡）有测试；排空循环本身只能靠运行时验证。
- [x] **用户中途插话**。`superagent_tell` 把消息投进正在跑的 worker，不打断当前步骤。
- [x] **并发上限**。`maxWorkers` 满了拒绝派单并列出占用者。
- [x] **重启恢复**。`open` 状态的工单投续跑说明；worker 会话没了标 failed；`attention` 不自动唤醒。
- [x] **暂停/恢复**。`superagent_pause`，暂停时队列挂起不投也不丢。
- [x] **健康视图**。`superagent_health`：并发占用、队列积压、失败投递、需要人拍板的工单。
- [x] **死信可救**。失败 5 次的投递留在存储里，对应工单拉到 `attention`，`superagent_retry_dead` 可重发。
- [x] **Router 不能用 subagent 绕过限制**。`subagent` 也 deny 了（reviewer 指出的漏洞）。
- [x] **派单不留幽灵会话**。工单落盘失败时中断已经开起来的 worker。
- [x] **停止时取消待投递**。`stop_ticket` 会删掉该工单排队的 Effect，否则队列下一轮会把已停的 worker 重新唤醒。
- [x] **答复后工单回到 open**。`tell` 回答 question 时把 `attention` 迁回 `open`，否则 health 一直报需要人、重启也不续跑。
- [x] **投递与记账解耦**。队列投递成功后才删记录，删失败只记日志（不再重复投并伪造 attention）；
      `report` 入队失败会回滚去重指纹，避免汇报永久丢失。
- [x] **恢复不误判**。`session.get` 只有报错文本像「不存在」才标 failed，启动期瞬时错误跳过本轮。
- [x] **派单不留窗口**。并发判断加了在途占位；`spawnWorker` 里 prompt 失败会 interrupt + remove 掉刚建的会话。
- [x] **core 单元测试**。54 个用例覆盖状态迁移、终态规则、去重、退避、到期选择、截断、复活、attention 与 reopen。

## 已验证端到端

- [x] **端到端跑通**（2026-12-09，`local-llm/gpt-6.2-sol`）。一次真实会话里：
      Router 收到请求 → 调 `superagent_delegate` → worker 会话创建并执行 → 写出文件 →
      `superagent_report` 回传 → Router 收到「已完成」并转述。四步都确认了。
      过程中查出并修掉两个真问题：worker 继承 Router 的 deny 权限（什么都干不了）、
      `parentID` 导致的子代理深度上限与重复通知。

## 必须先做完的
- [ ] **队列在真实运行中的表现**。端到端跑过一次成功投递，但退避、重入、暂停这些路径没在运行时走过。
- [ ] **验证 `create({model})` 是否真给 worker 钉住模型**。`Session.Info` 不回传 model，只能看实际调用。

## 让它更像 super agent

- [ ] **worker 静默检测**。worker 卡住没人知道。
      手法：`session.active()` 插件拿不到，要订阅 `session.status`（idle/busy/retry）
      或 `session.hook("experimental.idle")`，自己在内存里维护 running 集合。
- [ ] **重派**。`stop_ticket` 之后要重新描述一遍任务；应该能从工单直接重开。
- [ ] **面板**。README 里那些状态目前只能靠工具查。
      opencode 的 GUI 插件（`./gui-experimental`）可以加面板，但只能验证到 typecheck。
- [ ] **提示词在线可改**。现在改 Router 提示词要改代码。
      `ctx.agent.transform` + `ctx.agent.reload()` 应该能做，未验证。

## 已知取舍（确认过，不改）

- **去重会吞掉重复的 progress**。worker 连续两次报同样正文，第二次不投。
  状态轮询式的汇报会丢信息，但重复唤醒 Router 的代价更大。
- **`stop_ticket` 中途崩溃**：工单已存 `stopped` 但 `interrupt` 没生效，worker 会继续跑到自己结束。
  它的后续 `report` 不会改动已停止的工单（`stopped` 只接受被 `done` 覆盖以外的任何改动都被拒），
  所以状态不会错乱，但那个 worker 白跑一段。

## 已知未覆盖

- [ ] **事件去重只在单进程内原子**。`intake` 用了一个在途集合挡同进程并发，跨进程的
      「同一条事件同时到两次」仍可能投两遍（取舍：重复投递比丢事件便宜）。
- [ ] **worker 静默停住时工单永远 `open`**。2026-12-09 实测遇到一次：worker 被重启打断后
      `recover` 成功投了续跑消息，它做了两步工具调用就 idle 了，没有调 `report`。
      工单一直 `open`，health 也只说「在跑」。要修得先能监听「worker 会话变 idle」，
      也就是文章第 6 节的 Watchdog；在那之前只能靠人看 `ticket_detail`。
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

- [ ] **`opencode session list` 不列出 Router 会话**。API `/api/session?directory=` 里有，
      自定义 id、emoji 标题、`super-router` agent、permissions 都能单独排除，原因未查明。
      桌面侧边栏是否显示未验证。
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
- [ ] **订阅与直通**：thread → session 映射，已归属的后续事件不经过 Router。
- [ ] **Eval / Decision 层**：算不算活、谁有权派。现在的 Ticket 是单层，没有这一层。
- [ ] **投机执行**。

## 多平台（明确不做，但记下结论）

- [ ] **不要在现阶段碰**。三家 API 都在快速变动，维护成本是 3 倍，收益是「每个平台一个较差版本」。
      要做应该是**独立控制平面**（Router 是进程，不是某个 harness 里的会话），不是一个插件。

## 明确不做

- 任务板 / DAG 依赖（那是另一类产品，见 opencode-ensemble）
- 自动 merge
- 多人权限体系
