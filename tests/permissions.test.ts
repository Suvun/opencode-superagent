import { describe, expect, it } from "vitest"

import {
  DISPATCHER_PERMISSIONS,
  hasDispatcherPermissions,
  refreshDispatcherPermissions,
  uploadDirectories,
  withDispatcherPermissions,
  type PermissionRule,
} from "../src/host/permissions.js"
import type { Ctx } from "../src/host/sessions.js"

/**
 * 宿主的判定方式：整值通配，按顺序找，后面的盖前面的；一条都没匹配上返回 undefined，
 * 也就是宿主会去问人。和内置 agent 的规则表（`* allow` → `edit * deny` → `edit <plan目录> allow`）
 * 表现出来的语义一致。
 */
function effectOf(rules: readonly PermissionRule[], action: string, resource: string): string | undefined {
  const matches = (pattern: string, value: string): boolean => {
    if (pattern === "*") return true
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")
    return new RegExp(`^${escaped}$`).test(value)
  }
  let effect: string | undefined
  for (const rule of rules) {
    if (matches(rule.action, action) && matches(rule.resource, resource)) effect = rule.effect
  }
  return effect
}

describe("调度会话的权限规则", () => {
  it.each([
    ["glob", "pastes/*"],
    ["grep", "TODO"],
    ["read", "pastes/20261209-210203.txt"],
    ["webfetch", "https://example.com"],
    ["websearch", "opencode plugin"],
    ["question", "*"],
  ])("只读动作 %s 直接放行，不问人", (action, resource) => {
    expect(effectOf(DISPATCHER_PERMISSIONS, action, resource)).toBe("allow")
  })

  it.each(["shell", "edit", "execute", "subagent"])("动手的动作 %s 仍然禁止", (action) => {
    expect(effectOf(DISPATCHER_PERMISSIONS, action, "anything")).toBe("deny")
  })

  it("密钥文件仍然要问；示例文件不用", () => {
    expect(effectOf(DISPATCHER_PERMISSIONS, "read", ".env")).toBe("ask")
    expect(effectOf(DISPATCHER_PERMISSIONS, "read", "config/.env.production")).toBe("ask")
    expect(effectOf(DISPATCHER_PERMISSIONS, "read", ".env.example")).toBe("allow")
  })

  it("没列出来的动作不放行也不禁止：维持「问人」，MCP 的写能力工具不会被悄悄放开", () => {
    expect(effectOf(DISPATCHER_PERMISSIONS, "opencode_filesystem_write", "*")).toBeUndefined()
    expect(effectOf(DISPATCHER_PERMISSIONS, "mcp__github__create_issue", "*")).toBeUndefined()
  })

  it("没有 `* allow` 这种打底规则", () => {
    expect(DISPATCHER_PERMISSIONS.some((rule) => rule.action === "*")).toBe(false)
  })
})

describe("给已有会话补规则", () => {
  /** 以前建的 Router 会话身上的样子：只有四条 deny，外加别人追加的。 */
  const LEGACY: PermissionRule[] = [
    { action: "shell", resource: "*", effect: "deny" },
    { action: "edit", resource: "*", effect: "deny" },
    { action: "execute", resource: "*", effect: "deny" },
    { action: "subagent", resource: "*", effect: "deny" },
    { action: "glob", resource: "notes/*", effect: "allow" },
    { action: "skill", resource: "browser", effect: "allow" },
  ]

  it("旧会话被认出来需要更新；补过之后不再需要", () => {
    expect(hasDispatcherPermissions(LEGACY)).toBe(false)
    expect(hasDispatcherPermissions(withDispatcherPermissions(LEGACY))).toBe(true)
    expect(hasDispatcherPermissions(undefined)).toBe(false)
  })

  it("补完之后读文件不用问了，动手的仍然禁", () => {
    const merged = withDispatcherPermissions(LEGACY)
    expect(effectOf(merged, "glob", "pastes/*")).toBe("allow")
    expect(effectOf(merged, "shell", "ls")).toBe("deny")
  })

  it("别人加的规则留着（比如用户点过「始终允许」的）", () => {
    const merged = withDispatcherPermissions(LEGACY)
    expect(merged).toContainEqual({ action: "glob", resource: "notes/*", effect: "allow" })
    expect(effectOf(merged, "skill", "browser")).toBe("allow")
  })

  it("会话上积累了放行动手动作的规则也没用：我们的 deny 排在最后", () => {
    const merged = withDispatcherPermissions([...LEGACY, { action: "shell", resource: "*", effect: "allow" }])
    expect(effectOf(merged, "shell", "rm -rf /")).toBe("deny")
    expect(effectOf(merged, "edit", "src/index.ts")).toBe("deny")
  })

  it("反复补不会越补越长", () => {
    const once = withDispatcherPermissions(LEGACY)
    expect(withDispatcherPermissions(once)).toEqual(once)
  })

  it("规则表不是数组或里面有坏项时不抛错", () => {
    expect(withDispatcherPermissions(null)).toEqual(withDispatcherPermissions([]))
    expect(withDispatcherPermissions([{ action: "glob" }, "x", null])).toEqual(withDispatcherPermissions([]))
  })
})

describe("不替用户改全局配置里表过态的事", () => {
  it("规则里不写 browser 和 skill：没匹配上，就轮到用户全局配置里的规则说了算", () => {
    expect(effectOf(DISPATCHER_PERMISSIONS, "browser", "*")).toBeUndefined()
    expect(effectOf(DISPATCHER_PERMISSIONS, "skill", "pdf")).toBeUndefined()
  })

  it("全局「skill 全禁、只放行几个」排在前面时，我们的规则不会把它盖掉", () => {
    const global: PermissionRule[] = [
      { action: "skill", resource: "*", effect: "deny" },
      { action: "skill", resource: "pdf", effect: "allow" },
      { action: "browser", resource: "*", effect: "deny" },
    ]
    // 宿主的合并顺序：全局/agent 规则在前，会话规则在后。
    const merged = [...global, ...DISPATCHER_PERMISSIONS]
    expect(effectOf(merged, "skill", "pdf")).toBe("allow")
    expect(effectOf(merged, "skill", "novel-writing")).toBe("deny")
    expect(effectOf(merged, "browser", "*")).toBe("deny")
  })

  /** 上一版写进会话的样子：多了两条通配放行。 */
  const PREVIOUS: PermissionRule[] = [
    ...DISPATCHER_PERMISSIONS.filter((rule) => rule.effect !== "deny"),
    { action: "browser", resource: "*", effect: "allow" },
    { action: "skill", resource: "*", effect: "allow" },
    ...DISPATCHER_PERMISSIONS.filter((rule) => rule.effect === "deny"),
  ]

  it("上一版写进会话的 skill 通配放行：被认出来需要更新，补规则时拿掉；browser 的归桌面端开关管，留着", () => {
    expect(hasDispatcherPermissions(PREVIOUS)).toBe(false)
    const fixed = withDispatcherPermissions(PREVIOUS)
    expect(fixed).toContainEqual({ action: "browser", resource: "*", effect: "allow" })
    expect(fixed).not.toContainEqual({ action: "skill", resource: "*", effect: "allow" })
    expect(hasDispatcherPermissions(fixed)).toBe(true)
    expect(effectOf(fixed, "glob", "a/*")).toBe("allow")
    expect(effectOf(fixed, "shell", "ls")).toBe("deny")
  })

  it("针对单个技能的放行不动：那不是通配，盖不掉用户的整张名单", () => {
    const fixed = withDispatcherPermissions([...PREVIOUS, { action: "skill", resource: "pdf", effect: "allow" }])
    expect(fixed).toContainEqual({ action: "skill", resource: "pdf", effect: "allow" })
  })
})

describe("桌面端附件目录", () => {
  it("只放行宿主的上传目录，项目外别的地方照旧要问", async () => {
    const { tmpdir } = await import("node:os")
    const { join } = await import("node:path")
    const upload = join(tmpdir(), "opencode", "uploads", "0df10c96-09e2-46c7-b4fb-c8bd85b81bf5", "*")
    expect(effectOf(DISPATCHER_PERMISSIONS, "external_directory", upload)).toBe("allow")
    expect(effectOf(DISPATCHER_PERMISSIONS, "external_directory", "/Users/someone/.ssh/*")).toBeUndefined()
    expect(effectOf(DISPATCHER_PERMISSIONS, "external_directory", join(tmpdir(), "other", "*"))).toBeUndefined()
  })

  it("临时目录的原样路径和真实路径都写（macOS 上 /var 是 /private/var 的链接）", () => {
    expect(uploadDirectories("/definitely/not/here")).toEqual(["/definitely/not/here/opencode/uploads"])
    const dirs = uploadDirectories()
    expect(dirs.length).toBeGreaterThanOrEqual(1)
    expect(dirs.every((dir) => dir.endsWith("/opencode/uploads"))).toBe(true)
  })
})

describe("启动时刷新调度会话的规则：结果要读回来确认", () => {
  const stale = [{ action: "read", resource: "*", effect: "allow" as const }, { action: "browser", resource: "*", effect: "allow" as const }]

  function fakeCtx(applies: boolean) {
    let stored: unknown[] = stale
    const ctx = {
      storage: { async get() {}, async set() {} },
      session: {
        async update(input: { permissions?: unknown[] }) {
          if (applies && input.permissions) stored = input.permissions
        },
        async get() {
          return { permissions: stored }
        },
      },
    } as unknown as Ctx
    return ctx
  }

  it("已经是最新的：unchanged，不写", async () => {
    const ctx = fakeCtx(true)
    expect(await refreshDispatcherPermissions(ctx, "ses_r", { permissions: withDispatcherPermissions([]) })).toEqual({ outcome: "unchanged" })
  })

  it("写了并且生效：updated", async () => {
    const ctx = fakeCtx(true)
    expect(await refreshDispatcherPermissions(ctx, "ses_r", { permissions: stale })).toEqual({ outcome: "updated" })
  })

  it("写了但读回来还是旧的：not-applied，并带上读到的规则", async () => {
    const ctx = fakeCtx(false)
    expect(await refreshDispatcherPermissions(ctx, "ses_r", { permissions: stale })).toEqual({
      outcome: "not-applied",
      found: ["read * allow", "browser * allow"],
    })
  })
})
