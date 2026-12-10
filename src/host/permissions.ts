/**
 * 「只调度、不动手」的会话（Router、Watchdog）用的权限规则。
 *
 * 只写 deny 是不够的。宿主对一个动作的判定是：按顺序找匹配的规则，后面的盖前面的；
 * **一条都没匹配上就去问人**。内置的 agent（build、plan）规则表开头都有一条
 * `* / * / allow` 打底，所以普通会话里读文件、glob、grep 从来不弹框。而我们的 agent 是
 * 从零建的，原先只有四条 deny——于是除了这四个动作之外的所有事（glob、grep、read、
 * 联网搜索……）每做一次都要人点一次允许，比不用插件的普通会话还麻烦。
 *
 * 更要紧的是这类会话经常在没人看着的时候被叫醒（worker 汇报、外部事件、Watchdog 定时）。
 * 那时弹出来的权限框没人点，会话就一直卡在那里。
 *
 * 这里不照抄内置 agent 的 `* allow` 打底：那样 MCP server 提供的写能力工具也会被一并放行，
 * 而它们现在「没匹配上所以要问人」恰好是一道保险。所以只放行明确只读的动作，
 * 其余的维持原样（问人），四个动手的动作照旧 deny。
 */

import type { Ctx } from "./sessions.js"
import { getPermissionsVersion, savePermissionsVersion } from "./store.js"

/** 规则表每改一次加一。读不到会话现有规则时，靠它判断要不要重写。 */
export const PERMISSIONS_VERSION = 3

export interface PermissionRule {
  readonly action: string
  readonly resource: string
  readonly effect: "allow" | "deny" | "ask"
}

/**
 * 只读、不改变任何东西的动作。名字取自宿主内置 agent 的规则表（explore 那一份），
 * `browser` 和 `skill` 是实测撞出来的：它们都是「看」的能力——浏览页面、加载一份技能说明，
 * 不改本机文件也不执行命令，调度者用它们是合理的，不该每次都弹框。
 */
const READ_ONLY_ACTIONS = ["read", "glob", "grep", "webfetch", "websearch", "question", "browser", "skill"] as const

/**
 * 顺序有意义（后面的盖前面的）：
 * 1. 只读动作放行；
 * 2. `.env` 仍然要问——和内置 agent 一致，密钥文件不该被悄悄读走；
 * 3. 动手的四个动作 deny。`subagent` 不能漏：不禁的话可以派子代理替它动手，等于绕过前三条。
 */
export const DISPATCHER_PERMISSIONS: readonly PermissionRule[] = [
  ...READ_ONLY_ACTIONS.map((action) => ({ action, resource: "*", effect: "allow" as const })),
  { action: "read", resource: "*.env", effect: "ask" },
  { action: "read", resource: "*.env.*", effect: "ask" },
  { action: "read", resource: "*.env.example", effect: "allow" },
  { action: "shell", resource: "*", effect: "deny" },
  { action: "edit", resource: "*", effect: "deny" },
  { action: "execute", resource: "*", effect: "deny" },
  { action: "subagent", resource: "*", effect: "deny" },
]

/**
 * 一份规则表是不是已经等于现在这份。启动时用它判断旧会话要不要更新：
 * 以前建的 Router 会话身上还是只有 deny 的旧规则，得补上。
 * 只比我们自己管的这几条，宿主或别的插件追加在后面的规则不算差异。
 */
export function hasDispatcherPermissions(rules: unknown): boolean {
  if (!Array.isArray(rules)) return false
  return DISPATCHER_PERMISSIONS.every((want) =>
    rules.some(
      (have) =>
        typeof have === "object" &&
        have !== null &&
        (have as PermissionRule).action === want.action &&
        (have as PermissionRule).resource === want.resource &&
        (have as PermissionRule).effect === want.effect,
    ),
  )
}

const DENIES = DISPATCHER_PERMISSIONS.filter((rule) => rule.effect === "deny")
const BEFORE_DENIES = DISPATCHER_PERMISSIONS.filter((rule) => rule.effect !== "deny")

const sameRule = (a: PermissionRule, b: PermissionRule): boolean =>
  a.action === b.action && a.resource === b.resource && a.effect === b.effect

function isRule(value: unknown): value is PermissionRule {
  if (typeof value !== "object" || value === null) return false
  const v = value as Record<string, unknown>
  return typeof v.action === "string" && typeof v.resource === "string" && typeof v.effect === "string"
}

/**
 * 给一个已有的会话补上这份规则，同时留住它身上别人加的规则——比如用户在权限框里点过
 * 「始终允许」留下的那些，不能因为我们更新一次就全没了。
 *
 * 顺序：我们的放行 → 别人加的 → 我们的 deny。deny 放最后，是因为后面的盖前面的：
 * 不管会话上积累了什么，动手的四个动作都得是禁的。
 */
export function withDispatcherPermissions(existing: unknown): PermissionRule[] {
  const extras = (Array.isArray(existing) ? existing : [])
    .filter(isRule)
    .filter((rule) => !DISPATCHER_PERMISSIONS.some((ours) => sameRule(ours, rule)))
  return [...BEFORE_DENIES, ...extras, ...DENIES]
}

/**
 * 启动时把一个已有的调度会话的规则补到最新。以前建的 Router 身上只有四条 deny，
 * 不补的话它读个文件都要问人。
 *
 * 读得到现有规则：缺了才补，补的时候留住别人加的。
 * 读不到（宿主没把规则放在会话信息里）：没法合并，只能整份重写；为了不每次启动都把用户点过的
 * 「始终允许」冲掉，记一个版本号，同一版只写一次。
 */
export async function refreshDispatcherPermissions(ctx: Ctx, sessionID: string, existing: unknown): Promise<boolean> {
  const have = (existing as { permissions?: unknown } | null)?.permissions
  if (Array.isArray(have)) {
    if (hasDispatcherPermissions(have)) return false
    await ctx.session.update({ sessionID: sessionID as never, permissions: withDispatcherPermissions(have) as never })
    return true
  }
  if ((await getPermissionsVersion(ctx.storage, sessionID)) === PERMISSIONS_VERSION) return false
  await ctx.session.update({ sessionID: sessionID as never, permissions: [...DISPATCHER_PERMISSIONS] as never })
  await savePermissionsVersion(ctx.storage, sessionID, PERMISSIONS_VERSION)
  return true
}
