/**
 * The only module that talks to the OpenCode session API. Everything above it
 * deals in plain ids and strings.
 */
import { Plugin } from "@opencode/plugin"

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
const WORKER_PERMISSIONS = [
  { action: "shell", resource: "*", effect: "allow" as const },
  { action: "edit", resource: "*", effect: "allow" as const },
  { action: "execute", resource: "*", effect: "allow" as const },
  { action: "external_directory", resource: "*", effect: "allow" as const },
]

export interface WorkerSpec {
  readonly title: string
  readonly assignment: string
  /** Agent used by the worker session; defaults to the host's `build`. */
  readonly agent?: string
  /** Model for this worker; omitted means the host default. */
  readonly model?: { providerID: string; id: string }
}

/**
 * Create a worker session as a child of the router session and hand it the
 * assignment. The child link keeps workers grouped under the router in the UI.
 */
export async function spawnWorker(ctx: Ctx, spec: WorkerSpec): Promise<string> {
  const created = await ctx.session.create({
    title: spec.title,
    ...(spec.agent ? { agent: spec.agent as never } : {}),
    ...(spec.model ? { model: spec.model as never } : {}),
    permissions: WORKER_PERMISSIONS as never,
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

/** Deliver a message and start the session's turn if it is idle. */
export async function wake(ctx: Ctx, sessionID: string, text: string, urgent = false): Promise<void> {
  await ctx.session.prompt({
    sessionID: sessionID as never,
    text,
    // urgent 就地插入，否则排队等会话空闲。
    delivery: urgent ? "steer" : "queue",
  })
}

/** Deliver context without starting a turn. */
export async function notifyQuietly(ctx: Ctx, sessionID: string, text: string): Promise<void> {
  await ctx.session.synthetic({ sessionID: sessionID as never, text })
}
