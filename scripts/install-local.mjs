#!/usr/bin/env node
/**
 * 把本插件以「包」的形式装进当前工作区，让桌面端能加载侧栏面板。
 *
 * 为什么需要这一步：宿主只给 **package 源** 的插件读 `./gui-experimental` 包。
 * 用 `plugins: ["./"]` 这种目录加载时，即使包里有导出，宿主也报 `gui: false`，面板不会出现。
 * 打包成 tarball 再按 `file:` 安装，源类型变成 package，`gui: true` 才成立。
 *
 * 代价：之后改 `src/` 不会自动生效，要重跑这个脚本（它重新打包并改 opencode.json）。
 */
import { execFileSync } from "node:child_process"
import { readFileSync, readdirSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")

const run = (command, args) => {
  execFileSync(command, args, { cwd: root, stdio: "inherit" })
}

// 1. 先构建面板产物，再打包：tarball 里必须带上 dist/gui-experimental.cjs。
run("npx", ["vite", "build"])
run("pnpm", ["pack"])

// 2. 找到刚打出来的 tarball（文件名带版本号）。
const tarball = readdirSync(root)
  .filter((name) => name.startsWith("opencode-superagent-") && name.endsWith(".tgz"))
  .sort()
  .pop()
if (!tarball) {
  console.error("没找到打包产物，pnpm pack 可能失败了")
  process.exit(1)
}

// 3. `file:` 只认绝对路径，相对路径会让插件加载失败（实测）。
const target = `file:${join(root, tarball)}`
const configPath = join(root, "opencode.json")
const config = JSON.parse(readFileSync(configPath, "utf8"))
config.plugins = [target]
writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`)

console.log(`\n已写入 ${configPath}\n  plugins: ["${target}"]`)
console.log("\n接下来要重启 OpenCode 应用（不是只重启对话），侧栏才会出现面板。")
console.log("要回到「改代码立即生效」的开发态：git checkout opencode.json")
