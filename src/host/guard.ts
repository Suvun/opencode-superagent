/**
 * 调度会话（Router、Watchdog）动手的最后一道闸：在工具层面拒绝。
 *
 * 只靠权限规则拦不住。宿主给一个 agent 判定权限时，把用户全局配置里的规则**追加在 agent 规则后面**，
 * 后面的盖前面的。用户全局里写了 `subagent general allow`，`super-router` agent 上的
 * `subagent * deny` 就被盖掉了：实测一个只指定 `--agent super-router`、没有会话级规则的会话，
 * 真的开出了 general 子代理改了文件。真正的 Router 会话没事，因为会话规则排在全局规则之后——
 * 但任何人在界面里把某个会话切成 super-router，或者 Watchdog 会话哪天少了会话规则，都能绕过去。
 *
 * 这里把动手的内置工具包一层：调用方是调度 agent 或调度会话，就直接返回拒绝，不执行。
 * 不依赖规则的顺序，也不改用户的全局配置。
 */

import type { Ctx } from "./sessions.js"

/**
 * 会动手的内置工具 id。V2 里实际见到的是 shell / edit / write / execute / subagent；
 * 其余几个是别的版本或别的配置里可能出现的名字，宿主里没有就跳过。
 */
export const GUARDED_TOOLS = ["shell", "edit", "write", "execute", "subagent", "patch", "apply_patch", "multiedit", "bash", "task"] as const

export interface CallerInfo {
  readonly sessionID: string
  readonly agent?: string
}

export type IsDispatcher = (caller: CallerInfo) => boolean | Promise<boolean>

/** 包过一层的标记：宿主重放 transform 时不要包第二层。 */
const WRAPPED = Symbol.for("opencode-superagent.guarded")

export function refusal(tool: string): string {
  return (
    `拒绝执行 ${tool}：这是调度会话（Router / Watchdog），只负责分派和对接，不亲自动手。` +
    "要改文件、跑命令或开子代理，用 superagent_delegate 派一张工单给 worker。"
  )
}

interface MinimalEditor {
  get?: (id: string) => { execute?: unknown } | undefined
  update?: (id: string, edit: (tool: { execute: unknown }) => void) => void
}

export interface GuardHandle {
  /** 最近一次应用时实际包上的工具 id（宿主里不存在的不算）。transform 还没被宿主应用时是空的。 */
  tools(): readonly string[]
}

/**
 * 给内置的动手工具装上闸。宿主的工具编辑器没有 get/update 时什么也不做。
 *
 * transform 的回调由宿主决定什么时候跑（可能在 setup 之后、工具表重建时再跑），
 * 所以包上了哪些不在这里返回，而是每次回调跑的时候记下来，用 `tools()` 读。
 */
export async function installDispatcherGuard(ctx: Ctx, isDispatcher: IsDispatcher): Promise<GuardHandle> {
  let wrapped: string[] = []
  await ctx.tool.transform((raw) => {
    const editor = raw as unknown as MinimalEditor
    if (typeof editor.get !== "function" || typeof editor.update !== "function") return
    const now: string[] = []
    for (const id of GUARDED_TOOLS) {
      const current = editor.get(id)
      const original = current?.execute
      if (typeof original !== "function") continue
      if ((original as { [WRAPPED]?: boolean })[WRAPPED]) {
        now.push(id)
        continue
      }
      const guarded = async (input: unknown, context: { sessionID?: unknown; agent?: unknown }) => {
        const caller: CallerInfo = {
          sessionID: typeof context?.sessionID === "string" ? context.sessionID : "",
          ...(typeof context?.agent === "string" ? { agent: context.agent } : {}),
        }
        let blocked = false
        try {
          blocked = await isDispatcher(caller)
        } catch (error) {
          // 判断不了就放行：闸是第二道保险，第一道是权限规则。判断出错就卡死所有会话的 shell 代价太大。
          console.error(`[superagent] 判断 ${id} 的调用方时出错，放行：`, error instanceof Error ? error.message : error)
        }
        // 抛错而不是返回 `{content}`：subagent 这类工具声明了输出结构，返回不合结构的结果时宿主只会报
        // 「Tool did not return its declared output」，模型看不到原因。抛出的 Error 会被宿主转成 Tool.Error，
        // 消息原样给模型（真机验证过）。
        if (blocked) throw new Error(refusal(id))
        return (original as (input: unknown, context: unknown) => Promise<unknown>)(input, context)
      }
      Object.defineProperty(guarded, WRAPPED, { value: true })
      editor.update(id, (tool) => {
        tool.execute = guarded
      })
      now.push(id)
    }
    wrapped = now
  })
  return { tools: () => wrapped }
}
