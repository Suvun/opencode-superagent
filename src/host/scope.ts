/**
 * 把插件的存储按工作区隔开。
 *
 * 宿主给插件的 `ctx.storage` 是**整个插件一份**，不是每个工作区一份——而宿主会为每个打开的
 * 目录各跑一遍 `setup`。不隔开的话，所有工作区的工单、投递队列、「谁是 Router」都记在同一处：
 * - 每个工作区的面板显示的是所有工作区的工单；
 * - 每个工作区各起一套队列、恢复扫描、空闲钩子和 Watchdog，同时作用在同一批工单上；
 * - 最糟的是 Router：后加载的工作区从存储里读到别人的 Router，把它当成自己的，
 *   再「归回当前项目」——于是那个会话被从原来的项目里挪走。实际发生过：加载一个新目录，
 *   就把另一个项目用了一天的 Router 会话搬了过来。
 *
 * 端口和 Router 的派生 id 早就是按目录算的，存储是漏掉的那一块。这里给所有键加一个
 * 由目录派生的前缀，上层代码照旧用不带前缀的键，不用知道这件事。
 */
import { createHash } from "node:crypto"

import type { Effect } from "../core/effects.js"
import type { Ticket } from "../core/types.js"
import type { Ctx } from "./sessions.js"
import type { KV } from "./store.js"

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** 工作区的标识：目录的哈希。同一个目录每次都一样，不同目录不相撞。 */
export function workspaceScope(directory: string): string {
  return createHash("sha1").update(directory).digest("hex").slice(0, 12)
}

const prefixOf = (scope: string): string => `ws/${scope}/`

const cache = new WeakMap<object, Map<string, KV>>()

/**
 * 一个只看得见自己工作区的存储。键的读写、扫描都被限制在 `ws/<scope>/` 之下。
 *
 * 同一个底层存储、同一个工作区，每次拿到的是**同一个对象**：别处拿它当「这个工作区」的身份用
 * （队列的提前触发、派单占位都按它记账），每次新建一个的话，那些账就对不上了。
 */
export function scopedStorage(kv: KV, scope: string): KV {
  let byScope = cache.get(kv)
  if (!byScope) {
    byScope = new Map()
    cache.set(kv, byScope)
  }
  const existing = byScope.get(scope)
  if (existing) return existing
  const created = createScopedStorage(kv, scope)
  byScope.set(scope, created)
  return created
}

function createScopedStorage(kv: KV, scope: string): KV {
  const prefix = prefixOf(scope)
  return {
    get: (key) => kv.get(prefix + key),
    set: (key, value) => kv.set(prefix + key, value),
    remove: (key) => kv.remove(prefix + key),
    async scan(options) {
      const page = await kv.scan({
        ...options,
        prefix: prefix + options.prefix,
        // 翻页游标是上一页最后一个键：我们给出去的是去掉前缀的，传回宿主时要加回去。
        ...(options.after !== undefined ? { after: prefix + options.after } : {}),
      })
      return {
        entries: page.entries.map((entry) => ({ key: entry.key.slice(prefix.length), value: entry.value })),
        ...(page.next !== undefined ? { next: page.next.startsWith(prefix) ? page.next.slice(prefix.length) : page.next } : {}),
      }
    },
  }
}

/**
 * 一个和宿主给的 `ctx` 一样、只是 `storage` 换成了隔离版的上下文。
 * 用 Proxy 而不是展开拷贝：`ctx` 上的东西可能是原型上的 getter，拷贝会丢。
 */
export function scopedContext(ctx: Ctx): Ctx {
  const storage = scopedStorage(ctx.storage as unknown as KV, workspaceScope(ctx.location.directory))
  return new Proxy(ctx, {
    get(target, property) {
      if (property === "storage") return storage
      return Reflect.get(target, property)
    },
  })
}

/* 旧数据：隔离之前，所有工作区的记录都混在不带前缀的键下面 */

const MIGRATED_KEY = "state/migrated"
const LEGACY_TICKETS = "ticket/"
const LEGACY_EFFECTS = "effect/"

async function scanEverything(kv: KV, prefix: string): Promise<Array<{ key: string; value: unknown }>> {
  const out: Array<{ key: string; value: unknown }> = []
  let after: string | undefined
  // 上限只是防宿主的翻页出毛病时转不出来。
  for (let page = 0; page < 1_000; page += 1) {
    const result = await kv.scan({ prefix, ...(after !== undefined ? { after } : {}) })
    out.push(...result.entries)
    if (result.next === undefined || result.entries.length === 0) break
    after = result.next
  }
  return out
}

/** 这个会话是不是这个工作区的。查不到（会话没了、宿主出错）就当不是：宁可留着不动，不认错主人。 */
async function belongsHere(ctx: Ctx, sessionID: string): Promise<boolean> {
  try {
    const session = (await ctx.session.get({ sessionID: sessionID as never })) as {
      location?: { directory?: unknown }
    }
    return session.location?.directory === ctx.location.directory
  } catch {
    return false
  }
}

/**
 * 把混在一起的旧记录里属于这个工作区的那部分认领过来。每个工作区只做一次。
 *
 * 怎么认：工单看它的 worker 会话在哪个目录；不属于任何工单的排队消息看它要投给的会话在哪个目录。
 * 认不出来的留在原处不动——它们以后不会再被任何工作区读到，也就不会再互相干扰。
 * 「谁是 Router」的旧记录不认领：那正是出问题的地方，每个工作区从自己的派生 id 重新开始。
 *
 * `raw` 是宿主给的没隔离的存储，`ctx.storage` 是隔离后的。
 */
export async function claimLegacyRecords(ctx: Ctx, raw: KV): Promise<{ tickets: number; effects: number }> {
  const scoped = ctx.storage as unknown as KV

  // 旧的指针每次启动都删，不只是第一次：只要它还在，任何地方加载到隔离之前的旧版本插件
  // （旧分支、旧工作树、别的仓库里没更新的配置），那份旧代码就会读到它、把它指向的会话
  // 「归回」自己的项目。实际发生过第二次：一个工作树里提交着旧配置，宿主在那里跑起旧版本，
  // 又把别的项目的 Router 搬走了。删掉之后旧版本只会去找它自己目录派生的 Router。
  for (const key of ["state/router", "state/watchdog"]) {
    await raw.remove(key).catch((error) => {
      console.error(`[superagent] 没能删掉旧的 ${key}：`, describe(error))
    })
  }
  if ((await scoped.get(MIGRATED_KEY)) === true) return { tickets: 0, effects: 0 }

  let tickets = 0
  let effects = 0
  const mine = new Set<string>()

  for (const entry of await scanEverything(raw, LEGACY_TICKETS)) {
    const ticket = entry.value as Partial<Ticket> | null
    if (!ticket || typeof ticket.id !== "string" || typeof ticket.workerSessionID !== "string") continue
    if (!(await belongsHere(ctx, ticket.workerSessionID))) continue
    try {
      // 先写后删：中途失败最多留下一份重复的旧记录，不会丢工单。
      await scoped.set(entry.key, entry.value)
      await raw.remove(entry.key)
      mine.add(ticket.id)
      tickets += 1
    } catch (error) {
      console.error(`[superagent] 认领旧工单 ${ticket.id} 失败：`, describe(error))
    }
  }

  for (const entry of await scanEverything(raw, LEGACY_EFFECTS)) {
    const effect = entry.value as Partial<Effect> | null
    if (!effect || typeof effect.id !== "string" || typeof effect.sessionID !== "string") continue
    const owned = effect.ticketID !== undefined ? mine.has(effect.ticketID) : await belongsHere(ctx, effect.sessionID)
    if (!owned) continue
    try {
      await scoped.set(entry.key, entry.value)
      await raw.remove(entry.key)
      effects += 1
    } catch (error) {
      console.error(`[superagent] 认领旧的排队消息 ${effect.id} 失败：`, describe(error))
    }
  }

  // 以前暂停过就接着暂停：停着是人的决定，不能因为换了存储位置就悄悄恢复。
  if ((await raw.get("state/paused")) === true) await scoped.set("state/paused", true)

  await scoped.set(MIGRATED_KEY, true)
  return { tickets, effects }
}
