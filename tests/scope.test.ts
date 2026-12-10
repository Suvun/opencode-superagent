import { describe, expect, it } from "vitest"

import { openTicket } from "../src/core/tickets.js"
import { scopedStorage, workspaceScope } from "../src/host/scope.js"
import { listTickets, saveTicket, type KV } from "../src/host/store.js"

/** 一个会分页的内存存储：每页最多 `pageSize` 条，像真实宿主那样给出下一页的游标。 */
function memory(pageSize = 1_000): { kv: KV; data: Map<string, unknown> } {
  const data = new Map<string, unknown>()
  const kv: KV = {
    async get(key) {
      return data.get(key)
    },
    async set(key, value) {
      data.set(key, value)
    },
    async remove(key) {
      data.delete(key)
    },
    async scan({ prefix, after, limit }) {
      const keys = [...data.keys()].filter((key) => key.startsWith(prefix) && (after === undefined || key > after)).sort()
      const size = Math.min(limit ?? pageSize, pageSize)
      const page = keys.slice(0, size)
      return {
        entries: page.map((key) => ({ key, value: data.get(key) })),
        ...(keys.length > size ? { next: page.at(-1)! } : {}),
      }
    },
  }
  return { kv, data }
}

describe("workspaceScope", () => {
  it("同一个目录每次都一样，不同目录不一样", () => {
    expect(workspaceScope("/a/b")).toBe(workspaceScope("/a/b"))
    expect(workspaceScope("/a/b")).not.toBe(workspaceScope("/a/c"))
    expect(workspaceScope("/a/b")).toMatch(/^[0-9a-f]{12}$/)
  })
})

describe("scopedStorage", () => {
  it("读写都落在自己的前缀下，上层看到的键不带前缀", async () => {
    const { kv, data } = memory()
    const mine = scopedStorage(kv, "aaa")
    await mine.set("ticket/T-1", { id: "T-1" })

    expect([...data.keys()]).toEqual(["ws/aaa/ticket/T-1"])
    expect(await mine.get("ticket/T-1")).toEqual({ id: "T-1" })
    expect((await mine.scan({ prefix: "ticket/" })).entries).toEqual([{ key: "ticket/T-1", value: { id: "T-1" } }])

    await mine.remove("ticket/T-1")
    expect(data.size).toBe(0)
  })

  it("两个工作区互相看不见，也看不见不带前缀的旧记录", async () => {
    const { kv, data } = memory()
    const a = scopedStorage(kv, "aaa")
    const b = scopedStorage(kv, "bbb")
    data.set("ticket/T-legacy", { id: "T-legacy" })
    await a.set("ticket/T-1", 1)
    await b.set("ticket/T-2", 2)

    expect(await a.get("ticket/T-2")).toBeUndefined()
    expect(await b.get("ticket/T-legacy")).toBeUndefined()
    expect((await a.scan({ prefix: "ticket/" })).entries.map((entry) => entry.key)).toEqual(["ticket/T-1"])
    expect((await b.scan({ prefix: "" })).entries.map((entry) => entry.key)).toEqual(["ticket/T-2"])
  })

  it("一个工作区的前缀不是另一个的前缀：aaa 扫不到 aaab 的东西", async () => {
    const { kv } = memory()
    await scopedStorage(kv, "aaab").set("ticket/T-9", 9)
    expect((await scopedStorage(kv, "aaa").scan({ prefix: "" })).entries).toEqual([])
  })

  it("同一个存储、同一个工作区，每次拿到的是同一个对象", () => {
    const { kv } = memory()
    expect(scopedStorage(kv, "aaa")).toBe(scopedStorage(kv, "aaa"))
    expect(scopedStorage(kv, "aaa")).not.toBe(scopedStorage(kv, "bbb"))
    expect(scopedStorage(memory().kv, "aaa")).not.toBe(scopedStorage(kv, "aaa"))
  })

  it("翻页：游标在上层是不带前缀的，传回宿主时加回去", async () => {
    const { kv } = memory(2)
    const mine = scopedStorage(kv, "aaa")
    for (const n of [1, 2, 3, 4, 5]) await mine.set(`ticket/T-${n}`, n)

    const first = await mine.scan({ prefix: "ticket/" })
    expect(first.entries.map((entry) => entry.key)).toEqual(["ticket/T-1", "ticket/T-2"])
    expect(first.next).toBe("ticket/T-2")
    const second = await mine.scan({ prefix: "ticket/", after: first.next! })
    expect(second.entries.map((entry) => entry.key)).toEqual(["ticket/T-3", "ticket/T-4"])
    const third = await mine.scan({ prefix: "ticket/", after: second.next! })
    expect(third.entries.map((entry) => entry.key)).toEqual(["ticket/T-5"])
    expect(third.next).toBeUndefined()
  })
})

describe("存储分页", () => {
  const ticket = (n: number) =>
    openTicket({ id: `T-${String(n).padStart(3, "0")}`, title: "t", request: "r", parentSessionID: "p", workerSessionID: `w${n}`, now: n })

  it("记录比一页多时，列表不丢后面的", async () => {
    const { kv } = memory(10)
    for (let n = 1; n <= 35; n += 1) await saveTicket(kv, ticket(n))
    expect(await listTickets(kv)).toHaveLength(35)
  })

  it("隔离之后的存储同样能翻到底", async () => {
    const { kv } = memory(10)
    const mine = scopedStorage(kv, "aaa")
    for (let n = 1; n <= 35; n += 1) await saveTicket(mine, ticket(n))
    await saveTicket(scopedStorage(kv, "bbb"), ticket(99))
    expect(await listTickets(mine)).toHaveLength(35)
  })
})
