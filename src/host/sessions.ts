/**
 * The only module that talks to the OpenCode session API. Everything above it
 * deals in plain ids and strings.
 */
import { Plugin } from "@opencode/plugin"

export type Ctx = Plugin.Context

export interface WorkerSpec {
  readonly parentSessionID: string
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
    parentID: spec.parentSessionID as never,
    title: spec.title,
    ...(spec.agent ? { agent: spec.agent as never } : {}),
    ...(spec.model ? { model: spec.model as never } : {}),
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
