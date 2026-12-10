import { describe, expect, it } from "vitest"

import { routerEntry, routerLabel, type RouterEntryDeps } from "../src/gui-router.js"

function fake(board: RouterEntryDeps["board"], promptError?: string) {
  const log: string[] = []
  const deps: RouterEntryDeps = {
    board,
    openTab: (id) => void log.push(`open ${id}`),
    prompt: async (id, text) => {
      if (promptError) throw new Error(promptError)
      log.push(`prompt ${id} ${text}`)
    },
    toast: (title, _description, error) => void log.push(`${error ? "error" : "toast"} ${title}`),
  }
  return { log, entry: routerEntry(deps) }
}

const withRouter = async () => ({ router: "ses_router", tickets: [] })

describe("桌面端的 Router 入口", () => {
  it("打开：用看板给的 Router id 开标签页", async () => {
    const { log, entry } = fake(withRouter)
    await entry.open()
    expect(log).toEqual(["open ses_router"])
  })

  it("/router 后面跟话：先交给 Router，再切过去看回复", async () => {
    const { log, entry } = fake(withRouter)
    await entry.send("  在 my_note 里整理笔记 ")
    expect(log).toEqual(["prompt ses_router 在 my_note 里整理笔记", "open ses_router"])
  })

  it("/router 不跟话：只打开", async () => {
    const { log, entry } = fake(withRouter)
    await entry.send("   ")
    expect(log).toEqual(["open ses_router"])
  })

  it("后台没起来或还没有 Router：提示，不开空标签", async () => {
    const down = fake(async () => {
      throw new Error("ECONNREFUSED")
    })
    await down.entry.send("派个单")
    expect(down.log).toEqual(["error 找不到 Router"])

    const none = fake(async () => ({ router: null, tickets: [] }))
    await none.entry.open()
    expect(none.log).toEqual(["error 找不到 Router"])
  })

  it("发不出去：提示原因，不切过去", async () => {
    const { log, entry } = fake(withRouter, "busy")
    await entry.send("派个单")
    expect(log).toEqual(["error 没发出去"])
  })

  it("按钮上的字：有要人看的单带上数", () => {
    expect(routerLabel(0)).toBe("⚡ Router")
    expect(routerLabel(2)).toBe("⚡ Router · 2 待看")
  })
})
