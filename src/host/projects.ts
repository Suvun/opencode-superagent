/**
 * 已知项目：Router 派单时要说清 worker 去哪个项目干活。
 *
 * 插件是全局装的，用户在 OpenCode 里打开过的每个项目都会跑一遍 setup。setup 时登记一下，
 * Router 就能列出「用户用过哪些项目」，按名字或路径挑一个。家目录本身不登记：那是 Router 住的地方。
 */
import { statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, resolve } from "node:path"

import type { KV } from "./store.js"

const PREFIX = "project/"

export interface KnownProject {
  readonly directory: string
  readonly name: string
  /** 最近一次加载的时间（毫秒）。 */
  readonly seenAt: number
}

const keyOf = (directory: string): string => PREFIX + encodeURIComponent(directory)

/**
 * 这个目录能不能当项目登记。宿主重启时会给每个有会话的目录都加载一个实例，
 * 其中包括用户主目录（在那里随手开的对话）：把 worker 派到整个主目录里不是项目，不登记。
 * Router 住的家目录也不算。
 */
export function isProjectDirectory(
  directory: string,
  home: string,
  user = homedir(),
  platform: NodeJS.Platform = process.platform,
): boolean {
  const dir = resolve(directory)
  // 根目录：POSIX 的 /，Windows 每个盘的 C:\ 都是。
  if (dirname(dir) === dir) return false
  // Windows 的路径不分大小写：c:\users\me 和 C:\Users\me 是同一个目录。
  const same = (a: string, b: string): boolean =>
    platform === "win32" ? a.toLowerCase() === resolve(b).toLowerCase() : a === resolve(b)
  return !same(dir, user) && !same(dir, home)
}

export async function rememberProject(kv: KV, directory: string, now = Date.now()): Promise<void> {
  const project: KnownProject = { directory, name: basename(directory) || directory, seenAt: now }
  await kv.set(keyOf(directory), project as never)
}

const isDirectory = (path: string): boolean => {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/** 最近用过的在前。已经不在磁盘上的目录（删掉的、临时的）不列。 */
export async function listProjects(kv: KV, exists: (path: string) => boolean = isDirectory): Promise<KnownProject[]> {
  const out: KnownProject[] = []
  let after: string | undefined
  for (let page = 0; page < 100; page += 1) {
    const result = await kv.scan({ prefix: PREFIX, ...(after !== undefined ? { after } : {}) })
    for (const entry of result.entries) {
      const value = entry.value as Partial<KnownProject> | null
      if (value && typeof value.directory === "string" && exists(value.directory)) {
        out.push({ directory: value.directory, name: value.name ?? basename(value.directory), seenAt: value.seenAt ?? 0 })
      }
    }
    if (result.next === undefined || result.entries.length === 0) break
    after = result.next
  }
  return out.sort((a, b) => b.seenAt - a.seenAt)
}

export type ProjectChoice =
  | { readonly ok: true; readonly directory: string }
  | { readonly ok: false; readonly reason: string }


const describeKnown = (known: readonly KnownProject[]): string =>
  known.length === 0 ? "（还没有登记过任何项目）" : known.map((p) => `${p.name}（${p.directory}）`).join("、")

/**
 * 把 Router 给的项目（绝对路径，或已知项目的名字）落到一个目录上。
 *
 * 没给：只登记过一个项目就用它；否则不猜，让 Router 去判断或者问人——派错项目的 worker
 * 会在别人的代码里动手，比多问一句代价大得多。
 */
export function chooseProject(raw: string, known: readonly KnownProject[], exists: (path: string) => boolean = isDirectory): ProjectChoice {
  const wanted = raw.trim()
  if (!wanted) {
    if (known.length === 1) return { ok: true, directory: known[0]!.directory }
    return {
      ok: false,
      reason:
        `没有指定项目。已知项目：${describeKnown(known)}。` +
        "从用户的话或之前的工单判断是哪个，用 project 写名字或绝对路径；判断不了就先问用户。",
    }
  }
  if (isAbsolute(wanted)) {
    const directory = resolve(wanted)
    if (!exists(directory)) return { ok: false, reason: `目录 ${directory} 不存在或不是目录。` }
    return { ok: true, directory }
  }
  const byName = known.filter((p) => p.name === wanted)
  if (byName.length === 1) return { ok: true, directory: byName[0]!.directory }
  if (byName.length > 1) {
    return { ok: false, reason: `有 ${byName.length} 个项目都叫 ${wanted}：${describeKnown(byName)}。用绝对路径指定。` }
  }
  return { ok: false, reason: `不认识项目「${wanted}」。已知项目：${describeKnown(known)}。也可以直接写绝对路径。` }
}
