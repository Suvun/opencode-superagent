/**
 * The only module that talks to the OpenCode session API. Everything above it
 * deals in plain ids and strings.
 */
import { Plugin } from "@opencode/plugin"

import { workerMetadata } from "../core/viewed.js"
import { cloneRules, type PermissionRule } from "./permissions.js"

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

export interface WorkerSpec {
  readonly title: string
  readonly assignment: string
  /** Agent used by the worker session; defaults to the host's `build`. */
  readonly agent?: string
  /** Model for this worker; omitted means the host default. */
  readonly model?: { providerID: string; id: string }
  /**
   * 工单号。会写进会话 metadata，桌面端靠它认出这是 worker，变空闲时自动标已读（见 core/viewed.ts）。
   */
  readonly ticketID?: string
  /** 在哪个项目目录里干活。Router 是全局的，worker 建在派单时指定的项目里；不给就是当前实例的项目。 */
  readonly directory?: string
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
    ...(spec.ticketID ? { metadata: workerMetadata(spec.ticketID) as never } : {}),
    ...(spec.directory ? { location: { directory: spec.directory } as never } : {}),
    permissions: cloneRules(WORKER_PERMISSIONS) as never,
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
