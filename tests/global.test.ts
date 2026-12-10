import { afterEach, describe, expect, it } from "vitest"

import { joinGlobal, leaderDirectory, resetGlobal } from "../src/host/global.js"

afterEach(() => resetGlobal())

/** 记下每个项目的全局部分什么时候起、什么时候停。 */
function recorder() {
  const log: string[] = []
  const start = (name: string) => async () => {
    log.push(`start ${name}`)
    return async () => void log.push(`stop ${name}`)
  }
  return { log, start }
}

describe("全局只有一个实例当家", () => {
  it("第一个加入的当家，后加入的不起第二份", async () => {
    const { log, start } = recorder()
    const a = joinGlobal("/a", start("a"))
    const b = joinGlobal("/b", start("b"))
    await a.ready()
    expect([a.leading, b.leading]).toEqual([true, false])
    expect(log).toEqual(["start a"])
    expect(leaderDirectory()).toBe("/a")
  })

  it("当家的离开：先停自己那份，再交给还在的实例", async () => {
    const { log, start } = recorder()
    const a = joinGlobal("/a", start("a"))
    const b = joinGlobal("/b", start("b"))
    await a.ready()
    await a.leave()
    await b.ready()
    expect(log).toEqual(["start a", "stop a", "start b"])
    expect(leaderDirectory()).toBe("/b")
  })

  it("不当家的离开：什么都不动", async () => {
    const { log, start } = recorder()
    const a = joinGlobal("/a", start("a"))
    const b = joinGlobal("/b", start("b"))
    await b.leave()
    await a.ready()
    expect(log).toEqual(["start a"])
    expect(leaderDirectory()).toBe("/a")
  })

  it("都走了就没人当家；下一个加入的接上", async () => {
    const { log, start } = recorder()
    const a = joinGlobal("/a", start("a"))
    await a.leave()
    expect(leaderDirectory()).toBeUndefined()
    const c = joinGlobal("/c", start("c"))
    await c.ready()
    expect(log).toEqual(["start a", "stop a", "start c"])
  })

  it("起到一半就离开：等它起完再停，不会留下半截", async () => {
    const log: string[] = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const a = joinGlobal("/a", async () => {
      await gate
      log.push("started")
      return async () => void log.push("stopped")
    })
    const leaving = a.leave()
    release()
    await leaving
    expect(log).toEqual(["started", "stopped"])
  })
})
