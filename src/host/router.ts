/**
 * The Router session: fixed, derived id; created once, reused forever.
 *
 * Same idea as DSH's `masterId = orchestrator-${key(stateDir)}` — the id is
 * derived from the workspace, so "does it exist" needs no registry.
 */
import { createHash } from "node:crypto"

import { ROUTER_AGENT_ID } from "../prompts.js"
import type { ModelRef } from "./models.js"
import type { Ctx } from "./sessions.js"

export const ROUTER_TITLE = "⚡ Super Router"

export function routerSessionID(directory: string): string {
  const digest = createHash("sha1").update(directory).digest("hex").slice(0, 12)
  return `ses_superagent_router_${digest}`
}

/**
 * Router 结构上不能动手：shell / edit / Code Mode 三个动作直接 deny。
 *
 * 这里没有照抄 DSH 的「允许 shell、只拦 sleep」——DSH 的 Router 靠工具白名单
 * （`mainTools` 里一个 shell 都没有）实现，那个 `noWait` 只是 preset 生效前的兜底。
 * opencode 的 agent 没有工具白名单字段，权限 deny 才等价的手段。
 */
const ROUTER_PERMISSIONS: Array<{ action: string; resource: string; effect: "allow" | "deny" | "ask" }> = [
  { action: "shell", resource: "*", effect: "deny" },
  { action: "edit", resource: "*", effect: "deny" },
  { action: "execute", resource: "*", effect: "deny" },
  // 不禁 subagent 的话，Router 可以派子代理替它动手，等于绕过上面三条。
  { action: "subagent", resource: "*", effect: "deny" },
]

export interface EnsureRouterOptions {
  readonly model?: ModelRef
}

/**
 * Return the Router session id, creating the session if it is missing.
 * Never throws on a missing session: if creation fails the id is still
 * returned so callers can report the problem instead of failing the plugin.
 */
export async function ensureRouter(ctx: Ctx, options: EnsureRouterOptions = {}): Promise<string> {
  const id = routerSessionID(ctx.location.directory)
  const model = options.model

  let exists = false
  try {
    const existing = await ctx.session.get({ sessionID: id as never })
    exists = true
    if (existing.title !== ROUTER_TITLE) {
      await ctx.session.update({ sessionID: id as never, title: ROUTER_TITLE })
    }
    // The UI can pick the default agent for a session it opens; put ours back.
    await ctx.session.switchAgent({ sessionID: id as never, agent: ROUTER_AGENT_ID as never }).catch(() => {})
  } catch {
    exists = false
  }

  if (!exists) {
    await ctx.session.create({
      id: id as never,
      title: ROUTER_TITLE,
      agent: ROUTER_AGENT_ID as never,
      permissions: ROUTER_PERMISSIONS as never,
      ...(model ? { model: model as never } : {}),
    })
    return id
  }

  if (model) {
    // Keep the Router on the cheap model across restarts.
    await ctx.session.switchModel({ sessionID: id as never, model: model as never }).catch(() => {})
  }
  return id
}
