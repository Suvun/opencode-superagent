/**
 * The Router session: fixed, derived id; created once, reused forever.
 *
 * Same idea as DSH's `masterId = orchestrator-${key(stateDir)}` — the id is
 * derived from the workspace, so "does it exist" needs no registry.
 */
import { createHash } from "node:crypto"

import { ROUTER_AGENT_ID } from "../prompts.js"
import type { Ctx } from "./sessions.js"

export const ROUTER_TITLE = "⚡ Super Router"

export function routerSessionID(directory: string): string {
  const digest = createHash("sha1").update(directory).digest("hex").slice(0, 12)
  return `ses_superagent_router_${digest}`
}

/** Router 结构上不能动手。和 agent 上的权限两处都设，互为兜底。 */
const ROUTER_PERMISSIONS: Array<{ action: string; resource: string; effect: "allow" | "deny" | "ask" }> = [
  { action: "shell", resource: "*", effect: "deny" },
  { action: "edit", resource: "*", effect: "deny" },
  { action: "execute", resource: "*", effect: "deny" },
]

/**
 * Return the Router session id, creating the session if it is missing.
 * Never throws: if creation fails the id is still returned so callers can
 * report the problem instead of failing the whole plugin.
 */
export async function ensureRouter(ctx: Ctx): Promise<string> {
  const id = routerSessionID(ctx.location.directory)

  try {
    const existing = await ctx.session.get({ sessionID: id as never })
    if (existing.title !== ROUTER_TITLE) {
      await ctx.session.update({ sessionID: id as never, title: ROUTER_TITLE })
    }
    // The UI can pick the default agent for a session it opens; put ours back.
    await ctx.session.switchAgent({ sessionID: id as never, agent: ROUTER_AGENT_ID as never }).catch(() => {})
    return id
  } catch {
    // not found — create it below
  }

  await ctx.session.create({
    id: id as never,
    title: ROUTER_TITLE,
    agent: ROUTER_AGENT_ID as never,
    permissions: ROUTER_PERMISSIONS as never,
  })
  return id
}
