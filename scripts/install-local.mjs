#!/usr/bin/env node
/**
 * 把本插件以「包」的形式装进若干工作区，让桌面端能加载侧栏面板。
 *
 * 为什么必须是包：宿主只给 **package 源** 的插件读 `./gui-experimental`。
 * 用 `plugins: ["./"]` 这种目录加载时，即使包里有导出，宿主也报 `gui: false`，面板不会出现。
 *
 * 为什么 tarball 名字带时间戳：宿主按 **target 路径**缓存解包结果，不按内容。
 * 同名同版本重打，它不会重新解包——改完代码「重装了」其实还是第一次那份（真踩过：
 * 缓存里连后来新加的文件都没有）。target 一变，缓存键就跟着变。
 *
 * 用法：
 *   pnpm run install:gui                                 只装当前仓库
 *   pnpm run install:gui -- <目录> [<目录>…]             给指定工作区装（同一份包）
 *
 * 装完要重启 OpenCode 应用（不是重启对话），面板才会出现。
 */
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const dirArgs = process.argv.slice(2).filter((arg) => arg !== "--")
const targets = dirArgs.length > 0 ? dirArgs.map((dir) => resolve(dir)) : [root]

const run = (command, args) => {
  execFileSync(command, args, { cwd: root, stdio: "inherit" })
}

// 1. 先构建面板产物，再打包：tarball 里必须带上 dist/gui-experimental.cjs。
run("npx", ["vite", "build"])
run("pnpm", ["pack"])

// 2. 换成带时间戳的名字，让宿主认成新包。
const packed = readdirSync(root)
  .filter((name) => name.startsWith("opencode-superagent-") && name.endsWith(".tgz") && !/-\d{14}\.tgz$/.test(name))
  .sort()
  .pop()
if (!packed) {
  console.error("没找到打包产物，pnpm pack 可能失败了")
  process.exit(1)
}
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version
const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)
const tarball = `opencode-superagent-${version}-${stamp}.tgz`
renameSync(join(root, packed), join(root, tarball))

// 3. `file:` 只认绝对路径，相对路径会让插件加载失败（实测）。
const target = `file:${join(root, tarball)}`

for (const dir of targets) {
  if (!existsSync(dir)) {
    console.error(`跳过 ${dir}：目录不存在`)
    continue
  }
  const configPath = join(dir, "opencode.json")
  const config = existsSync(configPath)
    ? JSON.parse(readFileSync(configPath, "utf8"))
    : { $schema: "https://opencode.ai/config.json" }
  config.plugins = [target]
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`)
  console.log(`已写入 ${configPath}`)
}

console.log(`\n包：${target}`)
console.log("接下来要重启 OpenCode 应用（不是只重启对话），侧栏才会出现面板。")
console.log("要回到「改代码立即生效」的开发态：git checkout opencode.json")
