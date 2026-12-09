# Backlog

按"值不值得做"排序，不是按"好不好做"。每项写清验收判据。

## 必须先做完的（v0 收尾）

- [ ] **端到端跑通**：`delegate` → worker 真的干完 → `report` → Router 被叫醒并转述。
      判据：一次真实会话里，Router 收到「已完成」并复述产出位置。当前被 provider 不通挡住。
- [x] **验证 Router 权限真的生效**。用 `ctx.permission.assert` 离线断言：
      `shell` / `edit` / `execute` 三项均返回 `Permission denied`，对照组 allow 正常放行。
      注意这是权限层的验证，不是真让 Router 跑一次 `ls`。
- [ ] **验证 parentID 分组**：worker 会话在 UI 里是否挂在 Router 下面。判据：截图或 session list 里能看到层级。

## 下一步：让它更像 super agent

- [x] **Router 独立受限会话**。插件按目录哈希派生固定 id 创建，有就复用；
      标题固定为 `⚡ Super Router`，在会话列表里常驻。
      未做：用户从别的会话一键跳过去（opencode 没有跨会话导航 API，靠列表点击）。
- [ ] **ack**：派单后 Router 立刻回一句，而不是让用户干等 worker 跑完。
      判据：派单后 1 秒内看到「已派给 T-xxx」。
- [ ] **worker 崩溃/静默检测**。现在 worker 卡住没人知道。
      判据：worker 超过 N 分钟无输出，Router 收到一条提示。
      手法：`session.active()` 插件拿不到，要订阅 `session.status`（idle/busy/retry）
      或 `session.hook("experimental.idle")`，自己在内存里维护 running 集合。
- [x] **中断正在跑的 worker**。`stop_ticket` 已调 `session.interrupt`，
      实测对空闲/不存在的会话返回 `{interrupted:false}` 而不抛错，现在如实转述结果。
      未验证：对真正在跑的会话是否真的打断当前回合（要模型回合，provider 不通）。
- [ ] **重试与重派**。`stop_ticket` 之后能不能原样重派，而不是重新描述一遍。
- [ ] **给 core 加单元测试**。`tickets.ts` 是纯函数，用 tsc 编到临时目录再 node 跑即可，
      目前只有一次性脚本验证过去重逻辑。
- [ ] **汇报截断**。worker 汇报可能很长，Router 上下文会被灌满。需要 Spill：只给摘要 + ticket_detail 读全文。

## 需要时再做

- [ ] **工具调用拦截**。`ToolHooks` 拦不住调用（回调返回 void），只能
      `editor.update` 包一层 `execute`。现在没有需要它的场景：
      当前所有要挡的东西（Router 的 shell/edit、递归派单）都由权限规则或工具内部守卫覆盖了。
      **判断标准**：当拦截条件要读调用参数（命令里有 `sleep`、超时 > 30s、同一 worker 调用超过 N 次）
      而不是能写成 `action + resource` 字符串匹配时，才需要它。
      注意：验证它必须真跑一次工具调用，所以得等 provider 通。

## 信道（做完主干再接）

- [ ] **IM 入口**。Telegram 长轮询优先（不需要公网/备案/企业审批）。
      判据：在 Telegram 里发一句，Router 派单，结果回到同一个对话。
- [ ] **`reply_to_channel` 工具**。Router 的输出要能写到指定信道，而不是只发在自己会话里。
      这是接 IM 的前置。
- [ ] **GitHub 事件源**。轮询 PR/Issue 评论与 CI，包装成 Trigger。
      注意：接了就必然要处理"本地缓存和 GitHub 真实状态不一致"，这是最容易埋 bug 的地方。
- [ ] **手机端**。零开发：`opencode pair --remote`，Router 会话直接出现在手机客户端里。

## 主动能力（文章第 3 节，最贵也最容易烦人）

- [ ] **两级过滤**：程序层白名单 fast path → 模型层 slow path。
- [ ] **订阅与直通**：thread → session 映射，已归属的后续事件不经过 Router。
- [ ] **投机执行**：后台先试，有价值才交付。

## 多平台（明确不做，但记下结论）

- [ ] **不要在 v1 之前碰**。原因见 docs/api-notes.md 与对话记录：
      三家 API 都在快速变动（opencode V1→V2 破坏性变更、Claude Code mods 要 v2.1.287+、
      Codex MultiAgentV2 还在换代），维护成本是 3 倍，而收益是"每个平台一个较差版本"。
      如果真要做，形态应该是**独立控制平面**（Router 是进程，不是某个 harness 里的会话），
      而不是一个插件。

## 明确不做

- 任务板 / DAG 依赖（那是另一类产品，见 opencode-ensemble）
- 自动 merge
- 多人权限体系
