import { defineConfig } from "vitest/config"

// 测试和面板构建是两件事：这里刻意不加载 vite.config.ts 里的 gui() 插件，
// 否则 vitest 会被带到浏览器环境（要 jsdom）而跑不起来。
export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
  },
})
