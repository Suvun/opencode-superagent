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

import { realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { Ctx } from "./sessions.js"
import { getPermissionsVersion, savePermissionsVersion } from "./store.js"

/** 规则表每改一次加一。读不到会话现有规则时，靠它判断要不要重写。 */
export const PERMISSIONS_VERSION = 5

export interface PermissionRule {
  readonly action: string
  readonly resource: string
  readonly effect: "allow" | "deny" | "ask"
}

/**
 * 交给宿主之前先拷一份。宿主会**就地改**传进去的规则数组（把全局配置里的规则追加在后面），
 * 而插件模块在所有工作区之间是同一份——直接传模块里的常量，每加载一个工作区规则表就长一截，
 * 之后用这个常量建的会话也带着那些追加进来的规则。实际见过 Watchdog 的规则表里同一组规则重复了四遍。
 */
export function cloneRules(rules: readonly PermissionRule[]): PermissionRule[] {
  return rules.map((rule) => ({ ...rule }))
}

/**
 * 只读、不改变任何东西的动作。名字取自宿主内置 agent 的规则表（explore 那一份）。
 *
 * `browser` 和 `skill` 不在里面，是故意的。会话上的规则排在全局配置的规则**后面**，
 * 所以这里写一条 `skill * allow`，就把用户在全局配置里写的「skill 全禁、只放行这几个」整个盖掉；
 * 写 `browser * allow`，就把用户全局禁掉的浏览器工具又放开了。上一版加过这两条，实测 Router 的工具
 * 从 38 个变成了 81 个。这两类动作用户已经在全局表过态，我们不该替他改主意——不写，就按他的全局规则走。
 */
const READ_ONLY_ACTIONS = ["read", "glob", "grep", "webfetch", "websearch", "question"] as const

/**
 * 桌面端附件的存放处：`<系统临时目录>/opencode/uploads/<每次一个随机目录>/`，在项目目录之外。
 * 读项目外的文件除了 `read` 还要 `external_directory`；不放行的话，用户给 Router 附一个文件，
 * Router 一读就弹「访问项目目录之外的文件」。点「始终允许」也没用：只记住了那一次的随机目录。
 *
 * 只放行这一个目录，不照抄内置只读 agent 的 `external_directory * allow`：Router 能不问人联网，
 * 再能不问人读整个磁盘（`~/.ssh` 之类），一段恶意网页就能让它读了再发出去。
 *
 * 路径写两种：`os.tmpdir()` 给的 `/var/folders/...` 和它的真实路径 `/private/var/folders/...`
 * （宿主弹框里显示的是后者）。宿主自己给附加目录写规则时也是两种都写。
 */
export function uploadDirectories(base: string = tmpdir()): string[] {
  const dirs = [join(base, "opencode", "uploads")]
  try {
    dirs.push(join(realpathSync(base), "opencode", "uploads"))
  } catch {
    // 临时目录读不到真实路径：只用原样的。
  }
  return [...new Set(dirs)]
}

const UPLOAD_RULES: readonly PermissionRule[] = uploadDirectories().map((dir) => ({
  action: "external_directory",
  resource: join(dir, "*"),
  effect: "allow" as const,
}))

/**
 * 以前的版本写进过会话、现在不该再留着的规则。补规则时顺手拿掉。
 *
 * `browser * allow` 不在这里：它是桌面端内置浏览器的开关留下的。给某个会话打开浏览器，
 * 宿主就往这个会话的规则末尾加 `browser * allow` 和 `skill browser allow`，关掉时再拿走；
 * 判定浏览器权限时宿主又会忽略会话上的这条、只看开关。我们去删它，开关一重连就加回来，
 * 两边每次启动来回改（2026-12-10 真机上见到）。要不要让 Router 用浏览器，归那个开关管。
 */
const RETIRED_RULES: readonly PermissionRule[] = [{ action: "skill", resource: "*", effect: "allow" }]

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
  ...UPLOAD_RULES,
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
  // 身上还带着该拿掉的旧规则，也算需要更新。
  const stale = rules.some(
    (have) => isRule(have) && RETIRED_RULES.some((retired) => sameRule(retired, have)),
  )
  if (stale) return false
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
    .filter((rule) => !RETIRED_RULES.some((retired) => sameRule(retired, rule)))
  return cloneRules([...BEFORE_DENIES, ...extras, ...DENIES])
}

/**
 * 启动时把一个已有的调度会话的规则补到最新。以前建的 Router 身上只有四条 deny，
 * 不补的话它读个文件都要问人。
 *
 * 读得到现有规则：缺了才补，补的时候留住别人加的。
 * 读不到（宿主没把规则放在会话信息里）：没法合并，只能整份重写；为了不每次启动都把用户点过的
 * 「始终允许」冲掉，记一个版本号，同一版只写一次。
 */
export type RefreshOutcome =
  /** 已经是最新的，没动。 */
  | { readonly outcome: "unchanged" }
  /** 写了，读回来确认生效了。 */
  | { readonly outcome: "updated" }
  /** 宿主不给现有规则，按版本号整份重写了（读回来也看不到，没法确认）。 */
  | { readonly outcome: "rewritten" }
  /** 写了，但读回来还是旧的：宿主没接受，或者又被别的东西改回去了。附上读回来的规则。 */
  | { readonly outcome: "not-applied"; readonly found: readonly string[] }

const describeRules = (rules: unknown): string[] =>
  (Array.isArray(rules) ? rules : []).filter(isRule).map((rule) => `${rule.action} ${rule.resource} ${rule.effect}`)

/**
 * 写完之后再读一次确认。真实宿主上见过「启动时该更新却一直没变」的情况（2026-12-10），
 * 插件的日志又不落盘，所以结果要能从 health 里看到，而不是只信 update 没抛错。
 */
export async function refreshDispatcherPermissions(ctx: Ctx, sessionID: string, existing: unknown): Promise<RefreshOutcome> {
  const have = (existing as { permissions?: unknown } | null)?.permissions
  if (Array.isArray(have)) {
    if (hasDispatcherPermissions(have)) return { outcome: "unchanged" }
    await ctx.session.update({ sessionID: sessionID as never, permissions: withDispatcherPermissions(have) as never })
    const after = (await ctx.session.get({ sessionID: sessionID as never })) as { permissions?: unknown }
    if (Array.isArray(after.permissions) && !hasDispatcherPermissions(after.permissions)) {
      return { outcome: "not-applied", found: describeRules(after.permissions) }
    }
    return { outcome: "updated" }
  }
  if ((await getPermissionsVersion(ctx.storage, sessionID)) === PERMISSIONS_VERSION) return { outcome: "unchanged" }
  await ctx.session.update({ sessionID: sessionID as never, permissions: cloneRules(DISPATCHER_PERMISSIONS) as never })
  await savePermissionsVersion(ctx.storage, sessionID, PERMISSIONS_VERSION)
  return { outcome: "rewritten" }
}
