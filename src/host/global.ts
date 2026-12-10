/**
 * 全局只有一个 Router：所有打开的项目共用一个调度者，像 dsh-world 的「家」。
 *
 * 插件是全局装的，宿主为每个打开的项目各跑一遍 setup，但这些实例共用同一份模块
 * （2026-12-10 真机探针验证过，见 docs/api-notes.md）。所以用模块级状态选出一个「当家」的实例，
 * 由它管只能有一份的东西：Router 会话、投递队列、重启恢复、Watchdog、状态监听、HTTP 服务。
 *
 * 为什么不是谁都跑一份：
 * - 事件订阅是全局的，每个实例都收到所有项目的执行事件，各跑一份状态监听就会各处理一遍；
 * - 队列、Watchdog 作用在同一份全局存储上，跑几份就投几遍、催几遍；
 * - 端口只有一个。
 *
 * 钩子（空闲、重试、工具改写）是按项目触发的，不在这里：每个实例都装，各管各项目里的会话。
 *
 * 当家的实例被卸载（项目关了、插件重新加载）时，从还在的实例里挑一个接手。
 */

export type Stop = () => Promise<void>

interface Member {
  readonly directory: string
  readonly start: () => Promise<Stop>
}

interface Leader {
  readonly member: Member
  /** start 还没跑完时是 undefined。 */
  stop?: Stop
  /** start 正在跑：卸载要等它跑完再停，不然停的是半截。 */
  starting?: Promise<void>
}

const members = new Set<Member>()
let leader: Leader | undefined

function promote(member: Member): void {
  const current: Leader = { member }
  leader = current
  current.starting = member
    .start()
    .then((stop) => {
      current.stop = stop
    })
    .catch((error) => {
      console.error(`[superagent] ${member.directory} 接手全局调度失败：`, error instanceof Error ? error.message : String(error))
    })
    .finally(() => {
      delete current.starting
    })
}

/**
 * 一个项目的实例加入。没有当家的就由它当家（立刻开始 start，不等它跑完就返回）。
 * 返回离开的函数：插件清理时调用。
 */
export function joinGlobal(
  directory: string,
  start: () => Promise<Stop>,
): { leave: Stop; ready: () => Promise<void>; leading: boolean } {
  const member: Member = { directory, start }
  members.add(member)
  const leading = !leader
  if (leading) promote(member)

  const leave = async (): Promise<void> => {
    members.delete(member)
    if (leader?.member !== member) return
    const current = leader
    leader = undefined
    await current.starting
    await current.stop?.().catch((error: unknown) => {
      console.error("[superagent] 停下全局调度时出错：", error instanceof Error ? error.message : String(error))
    })
    // 还有别的项目开着：交给最早加入的那个。
    const next = members.values().next().value as Member | undefined
    if (next && !leader) promote(next)
  }
  const ready = async (): Promise<void> => {
    await leader?.starting
  }
  return { leave, ready, leading }
}

/** 现在是哪个项目的实例在当家。没有就是 undefined。health 里展示。 */
export function leaderDirectory(): string | undefined {
  return leader?.member.directory
}

/** 测试用：清掉模块级状态，免得上一个测试的实例还占着当家的位置。 */
export function resetGlobal(): void {
  members.clear()
  leader = undefined
}
