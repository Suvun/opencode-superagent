/**
 * 按工单隔离工作目录：每张工单一个独立的工作树。
 *
 * 用宿主自己的 worktree 接口，不直接调 git——工作树放哪、怎么命名、用哪种实现
 * （宿主允许插件替换 worktree 策略）都由宿主决定，我们只拿它返回的目录。
 */
import type { Ctx } from "./sessions.js"

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * 给一张工单建工作树，返回它的目录。失败直接抛：调用方要的是隔离，
 * 悄悄退回共用目录等于把「不会互相踩」这个保证偷偷拿掉。
 */
export async function createWorkspace(ctx: Ctx, ticketID: string): Promise<string> {
  let created: { directory?: unknown }
  try {
    created = (await ctx.worktree.create({
      projectID: ctx.location.project.id,
      from: ctx.location.directory,
      name: `superagent-${ticketID}`,
    } as never)) as { directory?: unknown }
  } catch (error) {
    throw new Error(`建不出独立的工作树：${describeError(error)}`)
  }
  if (typeof created.directory !== "string" || !created.directory) {
    throw new Error("建不出独立的工作树：宿主没有返回目录")
  }
  return created.directory
}

/** 派单半路失败时收掉刚建的工作树。尽力而为：收不掉只记日志，不盖住原来的错误。 */
export async function discardWorkspace(ctx: Ctx, directory: string): Promise<void> {
  try {
    await ctx.worktree.remove({ projectID: ctx.location.project.id, directory, force: true } as never)
  } catch (error) {
    console.error(`[superagent] 没能清掉工作树 ${directory}：`, describeError(error))
  }
}
