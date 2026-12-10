/**
 * The only module that talks to the OpenCode session API. Everything above it
 * deals in plain ids and strings.
 */
import { Plugin } from "@opencode/plugin"

import type { PermissionRule } from "./permissions.js"

export type Ctx = Plugin.Context

/**
 * worker 要真的能干活。
 *
 * 两个坑都在这里踩过：
 * 1. 用 `parentID` 挂到 Router 下面，子会话会**继承父会话的 permissions**，
 *    于是 Router 的 shell/edit deny 会原样落到 worker 头上，worker 什么都做不了。
 * 2. `parentID` 还会让 worker 变成宿主的「子代理」：受深度上限约束（不能再开子代理），
 *    并且宿主会自己往 Router 里推一条 subagent 完成通知，和我们的 report 重复。
 *
 * 所以不挂 parentID，改为显式放权限。代价是 worker 会话会作为顶层会话出现在列表里。
 */
/**
 * worker 是干活的，不该被权限框打断：一条通配放行打底，和内置 agent 的做法一致。
 *
 * 之前只列了 shell/edit/execute/external_directory 四条，于是 `read`、`glob`、`grep`、
 * `webfetch`、`question` 这些「没匹配上」的动作每做一次都要人点一次——用户看到的就是
 * 「用起来要申请一堆权限」。而 worker 经常在没人看着的时候被叫醒（汇报、续跑），
 * 弹出来的框没人点，整张工单就卡在那儿。
 */
export const WORKER_PERMISSIONS: readonly PermissionRule[] = [
  { action: "*", resource: "*", effect: "allow" },
]

/**
 * 投机 worker：普通 worker 的放行，再加两条 deny——它的产出必须能整体丢掉，
 * 所以不能把东西推出这台机器，也不能在 GitHub 上留下任何痕迹（开 PR、评论）。
 *
 * 顺序有意义：宿主按顺序找匹配的规则，后面的盖前面的（见 permissions.ts）。
 * deny 要是放在普通 worker 的放行前面就会被盖掉，所以必须排在最后。
 * 整值通配：`git push*` 盖住 `git push`、`git push origin x`；`gh *` 盖住所有带参数的 gh 命令。
 * 盖不住换个写法的同一件事（比如 `git -C dir push`），所以派单说明里也明说了不许 push。
 *
 * 投机 worker 没人看着：除了这两条 deny，别的动作都得是放行而不是「问人」——
 * 放行来自上面那份普通 worker 的规则，deny 只是叠在它后面。
 */
export const SPECULATIVE_PERMISSIONS: readonly PermissionRule[] = [
  ...WORKER_PERMISSIONS,
  { action: "shell", resource: "git push*", effect: "deny" },
  { action: "shell", resource: "gh *", effect: "deny" },
  // 宿主自带的「向用户提问」工具：投机任务没人要求，也就没有人在等着回答。
  // 不禁掉的话它一问，会话就停在那里等一个永远不会来的回答，白占一个投机名额直到超时。
  // 被接手之后权限会换回普通 worker 的，那时就能问了。
  { action: "question", resource: "*", effect: "deny" },
]

export interface WorkerSpec {
  readonly title: string
  readonly assignment: string
  /** Agent used by the worker session; defaults to the host's `build`. */
  readonly agent?: string
  /** Model for this worker; omitted means the host default. */
  readonly model?: { providerID: string; id: string }
  /** 这个 worker 自己的工作目录；省略则在插件所在的工作区里干活。 */
  readonly directory?: string
  /** 会话上的权限规则；省略就是普通 worker 的那份。 */
  readonly permissions?: readonly PermissionRule[]
}

/**
 * Create a top-level worker session (deliberately not a child of the Router,
 * see above) and hand it the assignment.
 */
export async function spawnWorker(ctx: Ctx, spec: WorkerSpec): Promise<string> {
  const created = await ctx.session.create({
    title: spec.title,
    ...(spec.agent ? { agent: spec.agent as never } : {}),
    ...(spec.model ? { model: spec.model as never } : {}),
    ...(spec.directory ? { location: { directory: spec.directory } as never } : {}),
    permissions: [...(spec.permissions ?? WORKER_PERMISSIONS)] as never,
  })
  const workerSessionID = created.id as string

  try {
    await ctx.session.prompt({ sessionID: workerSessionID as never, text: spec.assignment })
  } catch (error) {
    // 会话建好但派不出去：清掉，别留一个没有任何工单认领的 worker。
    await ctx.session.interrupt({ sessionID: workerSessionID as never }).catch(() => {})
    await ctx.session.remove({ sessionID: workerSessionID as never }).catch(() => {})
    throw error
  }
  return workerSessionID
}

/**
 * Deliver a message and start the session's turn if it is idle.
 *
 * 会话正在跑时：`steer` 在它当前这一步结束后送到，`queue` 等它整个回合结束才送到。
 */
export async function wake(
  ctx: Ctx,
  sessionID: string,
  text: string,
  delivery: "steer" | "queue" = "queue",
): Promise<void> {
  await ctx.session.prompt({ sessionID: sessionID as never, text, delivery })
}

/** Deliver context without starting a turn. */
export async function notifyQuietly(ctx: Ctx, sessionID: string, text: string): Promise<void> {
  await ctx.session.synthetic({ sessionID: sessionID as never, text })
}
