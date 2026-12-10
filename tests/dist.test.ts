import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

// 从 GitHub 安装时宿主不跑构建，桌面那一半直接读仓库里的 dist/gui-experimental.cjs。
// 改了 src/gui*.tsx 却没重新构建，装出来的就是旧面板，所以这里重建一份逐字节比对。
describe("仓库里的面板产物", () => {
  it("和当前源码构建出来的一致（不一致就跑 pnpm build:gui 再提交）", () => {
    const root = join(import.meta.dirname, "..")
    const out = mkdtempSync(join(tmpdir(), "superagent-dist-"))
    try {
      execFileSync(process.execPath, [join(root, "node_modules/vite/bin/vite.js"), "build", "--logLevel", "error"], {
        cwd: root,
        stdio: "pipe",
        env: { ...process.env, SUPERAGENT_GUI_OUT: join(out, "gui-experimental.cjs") },
      })
      const built = readFileSync(join(out, "gui-experimental.cjs"), "utf8")
      const committed = readFileSync(join(root, "dist/gui-experimental.cjs"), "utf8")
      expect(committed === built, "dist/gui-experimental.cjs 过期了：跑 pnpm build:gui 后一起提交").toBe(true)
    } finally {
      rmSync(out, { recursive: true, force: true })
    }
  }, 60_000)
})
