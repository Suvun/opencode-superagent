import { describe, expect, it } from "vitest"

import {
  DISPATCHER_PERMISSIONS,
  hasDispatcherPermissions,
  withDispatcherPermissions,
  type PermissionRule,
} from "../src/host/permissions.js"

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
    ["browser", "*"],
    ["skill", "*"],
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
    { action: "browser", resource: "*", effect: "allow" },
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
    expect(effectOf(merged, "browser", "*")).toBe("allow")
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
