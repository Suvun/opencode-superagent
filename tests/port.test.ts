import { describe, expect, it } from "vitest"

import { PORT_BASE, PORT_SPAN, portForDirectory } from "../src/core/port.js"

describe("按工作区派生端口", () => {
  it("同一个目录永远得到同一个端口", () => {
    const a = portForDirectory("/Users/rio/project/me/my_note")
    const b = portForDirectory("/Users/rio/project/me/my_note")
    expect(a).toBe(b)
  })

  it("落在区间里，且不是起点以外的固定值", () => {
    for (const dir of ["/a", "/b", "/Users/rio/project/me/my_note", "/tmp"]) {
      const port = portForDirectory(dir)
      expect(port).toBeGreaterThanOrEqual(PORT_BASE)
      expect(port).toBeLessThan(PORT_BASE + PORT_SPAN)
    }
  })

  it("不同目录一般不撞（抽查常见的几个）", () => {
    const dirs = ["/Users/rio/project/me/my_note", "/Users/rio", "/tmp", "/Users/rio/project"]
    const ports = new Set(dirs.map(portForDirectory))
    expect(ports.size).toBe(dirs.length)
  })
})
