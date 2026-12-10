/**
 * 给插件的存储加一层前缀。
 *
 * 宿主给插件的 `ctx.storage` 是**整个插件一份**，不分项目。现在全局只有一个调度者，
 * 工单、队列、「谁是 Router」本来就该全局一份——但不能直接用不带前缀的键：
 * - 更早的版本（按项目隔离之前）把记录写在不带前缀的键下，没被任何项目认领的还留在那里；
 * - 按项目隔离的版本写在 `ws/<目录哈希>/` 下。
 * 新的全局记录放在 `ws/global/` 下，和这两批旧记录互不相干：旧工单不会突然冒出来，
 * 也不会被当成现在的工单去恢复、去催。旧记录不迁移，见 README。
 */
import type { Ctx } from "./sessions.js"
import type { KV } from "./store.js"

const prefixOf = (scope: string): string => `ws/${scope}/`

const cache = new WeakMap<object, Map<string, KV>>()

/**
 * 一个加了前缀的存储。键的读写、扫描都被限制在 `ws/<scope>/` 之下。
 *
 * 同一个底层存储、同一个前缀，每次拿到的是**同一个对象**：别处拿它当身份用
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

/** 全局记录用的前缀名。 */
export const GLOBAL_SCOPE = "global"

/**
 * 一个和宿主给的 `ctx` 一样、只是 `storage` 换成了加前缀版的上下文。所有项目的实例拿到的是同一个存储对象。
 * 用 Proxy 而不是展开拷贝：`ctx` 上的东西可能是原型上的 getter，拷贝会丢。
 */
export function globalContext(ctx: Ctx): Ctx {
  const storage = scopedStorage(ctx.storage as unknown as KV, GLOBAL_SCOPE)
  return new Proxy(ctx, {
    get(target, property) {
      if (property === "storage") return storage
      return Reflect.get(target, property)
    },
  })
}
