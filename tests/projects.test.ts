import { describe, expect, it } from "vitest"

import { chooseProject, isProjectDirectory, listProjects, rememberProject, type KnownProject } from "../src/host/projects.js"
import type { KV } from "../src/host/store.js"

const known = (...dirs: string[]): KnownProject[] => dirs.map((directory, i) => ({ directory, name: directory.split("/").pop()!, seenAt: i }))
const exists = (dirs: string[]) => (path: string) => dirs.includes(path)

describe("派单落到哪个项目", () => {
  it("没给项目、只登记过一个：就用它", () => {
    expect(chooseProject("", known("/p/notes"))).toEqual({ ok: true, directory: "/p/notes" })
  })

  it("没给项目、登记了多个或一个都没有：不猜", () => {
    const many = chooseProject("", known("/p/notes", "/p/app"))
    expect(many.ok).toBe(false)
    expect(!many.ok && many.reason).toContain("先问用户")
    expect(chooseProject("", []).ok).toBe(false)
  })

  it("按名字找；重名要用路径", () => {
    expect(chooseProject("app", known("/p/notes", "/p/app"))).toEqual({ ok: true, directory: "/p/app" })
    const twice = chooseProject("app", known("/a/app", "/b/app"))
    expect(twice.ok).toBe(false)
    expect(!twice.ok && twice.reason).toContain("用绝对路径指定")
  })

  it("绝对路径：存在就用，没登记过也行；不存在就拒绝", () => {
    expect(chooseProject("/x/new/", [], exists(["/x/new"]))).toEqual({ ok: true, directory: "/x/new" })
    expect(chooseProject("/x/missing", [], exists([])).ok).toBe(false)
  })
})

describe("登记项目", () => {
  it("同一个目录只留一条，最近打开的在前", async () => {
    const data = new Map<string, unknown>()
    const kv: KV = {
      get: async (key) => data.get(key),
      set: async (key, value) => void data.set(key, value),
      remove: async (key) => void data.delete(key),
      scan: async ({ prefix }) => ({ entries: [...data].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value })) }),
    }
    await rememberProject(kv, "/p/notes", 1)
    await rememberProject(kv, "/p/app", 2)
    await rememberProject(kv, "/p/notes", 3)
    const all = () => true
    expect((await listProjects(kv, all)).map((p) => [p.name, p.seenAt])).toEqual([
      ["notes", 3],
      ["app", 2],
    ])
    // 目录已经删掉的不再列出。
    expect((await listProjects(kv, (dir) => dir === "/p/app")).map((p) => p.name)).toEqual(["app"])
  })

  it("用户主目录、根目录、Router 的家目录不算项目", () => {
    const home = "/Users/me/.local/share/opencode-superagent"
    expect(isProjectDirectory("/Users/me", home, "/Users/me")).toBe(false)
    expect(isProjectDirectory("/Users/me/", home, "/Users/me")).toBe(false)
    expect(isProjectDirectory("/", home, "/Users/me")).toBe(false)
    expect(isProjectDirectory(home, home, "/Users/me")).toBe(false)
    expect(isProjectDirectory("/Users/me/project/app", home, "/Users/me")).toBe(true)
  })

  it("Windows 上路径不分大小写：主目录换个大小写写法也认得", () => {
    const home = "/Users/Me/.local/share/opencode-superagent"
    expect(isProjectDirectory("/users/me", home, "/Users/Me", "win32")).toBe(false)
    expect(isProjectDirectory("/users/me/.LOCAL/share/opencode-superagent", home, "/Users/Me", "win32")).toBe(false)
    // 别的平台照常区分大小写。
    expect(isProjectDirectory("/users/me", home, "/Users/Me", "linux")).toBe(true)
  })
})
