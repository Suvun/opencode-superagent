/**
 * The Router session.
 *
 * 全局只有一个 Router，住在固定的「家」目录里（默认 `~/.local/share/opencode-superagent`），
 * 不属于任何项目，像 dsh-world 的家会话。worker 由它派到各个项目里干活。
 *
 * 第一次启动时用一个由家目录派生的固定 id（和 DSH 的 `masterId = orchestrator-${key(stateDir)}`
 * 同一个思路：不需要登记就知道该找谁）。之后「谁是 Router」是存储里的一个指针，可以换：
 * 新建一个（`createRouter`），或者接管一个已有的会话（`adoptRouter`），再用 `replaceRouter`
 * 把指针和在途的消息一起挪过去。指针丢了就退回派生 id，所以最坏情况和以前一样。
 */
import { createHash } from "node:crypto"
import { mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import { newEffect, effectID } from "../core/effects.js"
import { handoffNote, switchRouter } from "../core/routing.js"
import { ROUTER_AGENT_ID } from "../prompts.js"
import type { ModelRef } from "./models.js"
import {
  cloneRules,
  DISPATCHER_PERMISSIONS,
  refreshDispatcherPermissions,
  withDispatcherPermissions,
} from "./permissions.js"
import { enqueue } from "./queue.js"
import type { Ctx } from "./sessions.js"
import {
  findByWorkerSession,
  getRouterRecord,
  isWatchdogSession,
  listEffects,
  listTickets,
  saveEffect,
  saveRouterRecord,
} from "./store.js"

export const ROUTER_TITLE = "⚡ Super Router"

/** 最近一次启动时 Router 权限规则的检查结果，health 里展示。 */
export const ROUTER_PERMISSIONS_KEY = "state/router-permissions"
/** 被换下来的 Router 改成这个标题，免得界面里有两个一模一样的。 */
export const RETIRED_ROUTER_TITLE = "⚡ Super Router（已停用）"

/** 默认的家目录。可以用插件选项 `home` 改。 */
export function defaultHome(): string {
  return join(homedir(), ".local", "share", "opencode-superagent")
}

export function routerSessionID(directory: string): string {
  const digest = createHash("sha1").update(directory).digest("hex").slice(0, 12)
  return `ses_superagent_router_${digest}`
}

/**
 * Router 结构上不能动手：shell / edit / Code Mode / subagent 直接 deny，只读的动作放行。
 * 规则本身和「为什么不能只写 deny」见 `permissions.ts`。
 *
 * 这里没有照抄 DSH 的「允许 shell、只拦 sleep」——DSH 的 Router 靠工具白名单
 * （`mainTools` 里一个 shell 都没有）实现，那个 `noWait` 只是 preset 生效前的兜底。
 * opencode 的 agent 没有工具白名单字段，权限 deny 才等价的手段。
 */
const ROUTER_PERMISSIONS = [...DISPATCHER_PERMISSIONS]

/**
 * Router 不在家目录里就挪回去。
 *
 * 用户可能把它挪进了某个项目，或者它是旧版本在项目里建的。不挪的话它挂在那个项目下，
 * 只有打开那个项目时侧栏里才看得到。尽力而为：挪不动只记日志，Router 本身照常工作。
 */
async function rehomeRouter(ctx: Ctx, id: string, existing: unknown, home: string): Promise<void> {
  const have = (existing as { location?: { directory?: unknown } }).location?.directory
  if (typeof have !== "string" || have === home) return
  try {
    await ctx.session.move({ sessionID: id as never, directory: home as never })
  } catch (error) {
    console.error(
      `[superagent] 没能把 ${ROUTER_TITLE} 挪回家目录 ${home}：`,
      error instanceof Error ? error.message : String(error),
      `可以直接按 id 打开：opencode run -s ${id} --agent ${ROUTER_AGENT_ID}`,
    )
  }
}

export interface EnsureRouterOptions {
  readonly model?: ModelRef
  /** 家目录，Router 建在这里。不给就用默认的。 */
  readonly home?: string
}

const homeOf = (options: EnsureRouterOptions): string => options.home ?? defaultHome()

/** 建会话前先把家目录建出来：宿主给不存在的目录建会话会怎样没验证过，不赌。 */
function ensureHomeDirectory(home: string): void {
  try {
    mkdirSync(home, { recursive: true })
  } catch (error) {
    console.error(`[superagent] 建不了家目录 ${home}：`, error instanceof Error ? error.message : String(error))
  }
}

/**
 * Return the Router session id, creating the session if it is missing.
 * Never throws on a missing session: if creation fails the id is still
 * returned so callers can report the problem instead of failing the plugin.
 *
 * 顺序：存储里指向的会话还在就用它；不在（被删了、存储丢了）就退回派生 id，有就复用、没有就建。
 */
export async function ensureRouter(ctx: Ctx, options: EnsureRouterOptions = {}): Promise<string> {
  const model = options.model
  const record = await getRouterRecord(ctx.storage).catch(() => undefined)
  const home = homeOf(options)
  const derived = routerSessionID(home)
  ensureHomeDirectory(home)

  const tend = async (id: string): Promise<boolean> => {
    try {
      const existing = await ctx.session.get({ sessionID: id as never })
      if (existing.title !== ROUTER_TITLE) {
        await ctx.session.update({ sessionID: id as never, title: ROUTER_TITLE })
      }
      // The UI can pick the default agent for a session it opens; put ours back.
      await ctx.session.switchAgent({ sessionID: id as never, agent: ROUTER_AGENT_ID as never }).catch(() => {})
      await rehomeRouter(ctx, id, existing, home).catch(() => {})
      // 旧版本建的 Router 身上只有 deny，读个文件都要问人：补上只读的放行。失败不影响它继续当 Router。
      // 结果落盘，health 里看得到：插件的日志在真实宿主上不落盘，出了问题没处查。
      const result = await refreshDispatcherPermissions(ctx, id, existing).catch((error: unknown) => ({
        outcome: "error" as const,
        error: error instanceof Error ? error.message : String(error),
      }))
      await ctx.storage.set(ROUTER_PERMISSIONS_KEY, { at: Date.now(), sessionID: id, ...result } as never).catch(() => {})
      if (result.outcome === "error" || result.outcome === "not-applied") {
        console.error("[superagent] 没能更新 Router 的权限规则：", JSON.stringify(result))
      }
      if (model) {
        // Keep the Router on the cheap model across restarts.
        await ctx.session.switchModel({ sessionID: id as never, model: model as never }).catch(() => {})
      }
      return true
    } catch {
      return false
    }
  }

  let id: string | undefined
  if (record && (await tend(record.current))) id = record.current
  // 派生 id 被换下来过就不再捡回来：那是用户明确不要了的。
  if (!id && !(record?.retired.includes(derived) ?? false) && (await tend(derived))) id = derived
  if (!id) {
    if (record?.retired.includes(derived)) {
      // 当前 Router 没了，而派生 id 已经停用：建一个全新的，id 让宿主给。
      id = await createRouter(ctx, options)
    } else {
      await ctx.session.create({
        id: derived as never,
        title: ROUTER_TITLE,
        agent: ROUTER_AGENT_ID as never,
        location: { directory: home } as never,
        permissions: cloneRules(ROUTER_PERMISSIONS) as never,
        ...(model ? { model: model as never } : {}),
      })
      id = derived
    }
  }

  if (record?.current !== id) {
    await saveRouterRecord(ctx.storage, switchRouter(record, id)).catch((error) => {
      console.error("[superagent] 没能记下当前的 Router：", error instanceof Error ? error.message : String(error))
    })
  }
  return id
}

/** 建一个全新的 Router 会话，id 由宿主生成（派生 id 只有一个，已经被用掉了）。只建不切换。 */
export async function createRouter(ctx: Ctx, options: EnsureRouterOptions = {}): Promise<string> {
  const home = homeOf(options)
  ensureHomeDirectory(home)
  const created = await ctx.session.create({
    title: ROUTER_TITLE,
    agent: ROUTER_AGENT_ID as never,
    location: { directory: home } as never,
    permissions: cloneRules(ROUTER_PERMISSIONS) as never,
    ...(options.model ? { model: options.model as never } : {}),
  })
  return created.id as string
}

/**
 * 旧版本每个项目一个 Router，id 由项目目录派生。改成全局一个之后，这些会话还在各自的项目里：
 * 标成已停用并记进「换下来的 Router」，有人在里面调调度工具时会被指到现在的 Router。
 * 会话本身不删，历史还在。每个项目的实例加载时检查自己目录派生的那一个。
 */
export async function retireProjectRouter(ctx: Ctx, directory: string, home: string): Promise<boolean> {
  if (directory === home) return false
  const legacy = routerSessionID(directory)
  const record = await getRouterRecord(ctx.storage)
  if (record?.current === legacy || record?.retired.includes(legacy)) return false
  try {
    await ctx.session.get({ sessionID: legacy as never })
  } catch {
    return false
  }
  await ctx.session.update({ sessionID: legacy as never, title: RETIRED_ROUTER_TITLE }).catch(() => {})
  // 指针可能还没有（全局 Router 还没建好）：只记换下来的，current 先留空，ensureRouter 会补上。
  await saveRouterRecord(ctx.storage, {
    current: record?.current ?? "",
    retired: [...(record?.retired ?? []), legacy],
  })
  return true
}

export type AdoptRefusal = "missing" | "worker" | "watchdog"

/**
 * 把一个已有的会话变成 Router 的样子：标题、agent、权限、模型。只改会话，不切换指针。
 *
 * worker 会话不能接管：它手上有工单，变成 Router 之后既是派单方又是干活方，
 * 而且它的 shell / 文件权限会被收掉，那张工单就做不下去了。
 */
export async function adoptRouter(
  ctx: Ctx,
  sessionID: string,
  options: EnsureRouterOptions = {},
): Promise<{ ok: true } | { ok: false; reason: AdoptRefusal }> {
  let existing: unknown
  try {
    existing = await ctx.session.get({ sessionID: sessionID as never })
  } catch {
    return { ok: false, reason: "missing" }
  }
  if (await findByWorkerSession(ctx.storage, sessionID)) return { ok: false, reason: "worker" }
  // Watchdog 是被信号叫醒的，没有人在跟它说话；把它设成 Router，人的话和工单的汇报就都进了一个定时自言自语的会话。
  if (await isWatchdogSession(ctx.storage, sessionID)) return { ok: false, reason: "watchdog" }

  // 权限必须落到会话上：只切 agent 的话，用户在界面里把 agent 切走，这个会话就又能动手了。
  await ctx.session.update({
    sessionID: sessionID as never,
    title: ROUTER_TITLE,
    // 留住这个会话上已有的规则（用户点过的「始终允许」），我们的 deny 排在最后盖住一切。
    permissions: withDispatcherPermissions((existing as { permissions?: unknown } | null)?.permissions) as never,
  })
  await ctx.session.switchAgent({ sessionID: sessionID as never, agent: ROUTER_AGENT_ID as never })
  if (options.model) {
    await ctx.session.switchModel({ sessionID: sessionID as never, model: options.model as never }).catch(() => {})
  }
  return { ok: true }
}

/**
 * 把 Router 指针切到 `next`，并把在途的东西一起带过去：
 * - 还没送到旧 Router 的消息（含死信）改投给新的，不然它们会送进一个没人看的会话；
 * - 给新 Router 一条交接说明，列出手上还没结束的工单；
 * - 旧会话改个标题，界面里分得清。会话本身不删，历史还在。
 *
 * 指针先落盘，其余都是尽力而为：指针切过去了，之后的汇报就已经走对了。
 */
export async function replaceRouter(ctx: Ctx, next: string): Promise<{ previous?: string }> {
  const record = await getRouterRecord(ctx.storage)
  const previous = record?.current
  if (previous === next) return { previous }

  await saveRouterRecord(ctx.storage, switchRouter(record, next))

  if (previous) {
    try {
      for (const effect of await listEffects(ctx.storage)) {
        if (effect.sessionID === previous) await saveEffect(ctx.storage, { ...effect, sessionID: next })
      }
    } catch (error) {
      console.error("[superagent] 没能把在途的消息改投给新 Router：", error instanceof Error ? error.message : String(error))
    }
    await ctx.session.update({ sessionID: previous as never, title: RETIRED_ROUTER_TITLE }).catch(() => {})
  }

  try {
    const now = Date.now()
    await enqueue(
      ctx.storage,
      newEffect({
        id: effectID("handoff", "router", now),
        // notice：只把说明放进它的上下文，不叫醒它——没有人在等它回话。
        kind: "notice",
        sessionID: next,
        text: handoffNote({ ...(previous ? { previous } : {}), tickets: await listTickets(ctx.storage) }),
        now,
      }),
    )
  } catch (error) {
    console.error("[superagent] 没能给新 Router 留交接说明：", error instanceof Error ? error.message : String(error))
  }
  return previous ? { previous } : {}
}
