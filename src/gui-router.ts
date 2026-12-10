/**
 * 桌面端的 Router 入口：在哪个项目、哪个会话里都能一下找到全局的 Router。
 *
 * Router 住在家目录（见 host/router.ts），而桌面端按项目列会话：不打开家目录就看不到它。
 * 这里给 GUI 三个入口用的同一套动作——标题栏的「⚡ Router」按钮、命令面板（带快捷键）、
 * 输入框里的 `/router 要说的话`。Router 的 id 从本地看板接口取（服务端插件写的那份），
 * 不在这里猜：它可能被 `/super-router new` 换过。
 */

export interface RouterEntryDeps {
  /** 读看板：拿现在的 Router id 和要人看的单数。 */
  readonly board: () => Promise<{ router?: string | null; tickets: readonly { needsPerson: boolean }[] }>
  /** 把会话开成标签页并切过去。 */
  readonly openTab: (sessionID: string) => void
  /** 往会话里发一条用户消息。 */
  readonly prompt: (sessionID: string, text: string) => Promise<unknown>
  readonly toast: (title: string, description?: string, error?: boolean) => void
}

export interface RouterEntry {
  /** 打开 Router。 */
  open(): Promise<void>
  /** 把一句话交给 Router，再打开它看回复。空话等于 open。 */
  send(text: string | undefined): Promise<void>
}

const UNAVAILABLE = "找不到 Router"
const UNAVAILABLE_HINT = "superagent 的后台还没起来，或者还没建好 Router。稍等几秒再试；一直不行就重启 OpenCode。"

export function routerEntry(deps: RouterEntryDeps): RouterEntry {
  const currentRouter = async (): Promise<string | undefined> => {
    try {
      return (await deps.board()).router ?? undefined
    } catch {
      return undefined
    }
  }

  const open = async (): Promise<void> => {
    const router = await currentRouter()
    if (!router) return deps.toast(UNAVAILABLE, UNAVAILABLE_HINT, true)
    deps.openTab(router)
  }

  const send = async (text: string | undefined): Promise<void> => {
    const message = text?.trim() ?? ""
    if (!message) return open()
    const router = await currentRouter()
    if (!router) return deps.toast(UNAVAILABLE, UNAVAILABLE_HINT, true)
    try {
      await deps.prompt(router, message)
    } catch (error) {
      return deps.toast("没发出去", error instanceof Error ? error.message : String(error), true)
    }
    // 发出去再切过去：回复在 Router 那边。
    deps.openTab(router)
  }

  return { open, send }
}

/** 标题栏按钮上的字：有要人看的单就带上数。 */
export function routerLabel(attention: number): string {
  return attention > 0 ? `⚡ Router · ${attention} 待看` : "⚡ Router"
}
