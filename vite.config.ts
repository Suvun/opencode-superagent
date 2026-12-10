import { gui } from "@opencode/plugin/gui/vite"
import { defineConfig } from "vite"

// 只构建插件的 GUI 半边：产物是宿主加载的 `./gui-experimental` 包。
export default defineConfig({
  plugins: gui(),
  // 宿主的 UI 依赖（solid-js 等）由应用提供，不能打进产物。
  build: { emptyOutDir: true },
})
