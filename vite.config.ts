import { gui } from "@opencode/plugin/gui/vite"
import { defineConfig } from "vite"

// 只构建插件的 GUI 半边：产物是宿主加载的 `./gui-experimental` 包。
// 产物提交在仓库里（从 GitHub 安装时宿主不跑构建）；SUPERAGENT_GUI_OUT 只给 tests/dist.test.ts 用，
// 让它把新构建写到临时文件去和仓库里那份比对。
export default defineConfig({
  plugins: gui(process.env.SUPERAGENT_GUI_OUT ? { outFile: process.env.SUPERAGENT_GUI_OUT } : {}),
  // 宿主的 UI 依赖（solid-js 等）由应用提供，不能打进产物。
  build: { emptyOutDir: true },
})
