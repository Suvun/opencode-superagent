import { describe, expect, it } from "vitest"

import { GUARDED_TOOLS, installDispatcherGuard, refusal, type CallerInfo } from "../src/host/guard.js"
import type { Ctx } from "../src/host/sessions.js"

type Execute = (input: unknown, context: unknown) => Promise<{ content: string }>

/** 一个有 get/update 的工具编辑器，模拟宿主里已有的内置工具。transform 可以被宿主重放。 */
function fakeTools(ids: string[]) {
  const registry = new Map<string, { execute: Execute }>()
  const calls: string[] = []
  for (const id of ids) {
    registry.set(id, {
      execute: async () => {
        calls.push(id)
        return { content: `${id} ran` }
      },
    })
  }
  const transforms: Array<(editor: unknown) => void> = []
  const editor = {
    get: (id: string) => registry.get(id),
    update: (id: string, edit: (tool: { execute: unknown }) => void) => {
      const tool = registry.get(id)
      if (tool) edit(tool as { execute: unknown })
    },
  }
  const ctx = {
    tool: {
      async transform(apply: (editor: unknown) => void) {
        transforms.push(apply)
        apply(editor)
        return { async dispose() {} }
      },
    },
  } as unknown as Ctx
  return {
    ctx,
    calls,
    replay: () => transforms.forEach((apply) => apply(editor)),
    run: (id: string, context: object) => registry.get(id)!.execute({}, context),
  }
}

const isDispatcher = (caller: CallerInfo) => caller.agent === "super-router" || caller.sessionID === "ses_router"

describe("调度会话动手的最后一道闸", () => {
  it("super-router agent 调 subagent：抛错拒绝（宿主把消息原样给模型），不执行", async () => {
    const host = fakeTools(["subagent", "shell", "read"])
    await installDispatcherGuard(host.ctx, isDispatcher)
    await expect(host.run("subagent", { sessionID: "ses_probe", agent: "super-router" })).rejects.toThrow(refusal("subagent"))
    expect(host.calls).toEqual([])
  })

  it("按会话认：Router 会话哪怕 agent 被换成 build 也拦", async () => {
    const host = fakeTools(["shell"])
    await installDispatcherGuard(host.ctx, isDispatcher)
    await expect(host.run("shell", { sessionID: "ses_router", agent: "build" })).rejects.toThrow("拒绝执行 shell")
  })

  it("普通会话和 worker 照常执行", async () => {
    const host = fakeTools(["shell", "subagent"])
    await installDispatcherGuard(host.ctx, isDispatcher)
    expect(await host.run("shell", { sessionID: "ses_worker", agent: "build" })).toEqual({ content: "shell ran" })
    expect(host.calls).toEqual(["shell"])
  })

  it("只读工具不包；宿主里没有的工具跳过", async () => {
    const host = fakeTools(["read", "shell"])
    const guard = await installDispatcherGuard(host.ctx, isDispatcher)
    expect(guard.tools()).toEqual(["shell"])
    expect(await host.run("read", { sessionID: "ses_router", agent: "super-router" })).toEqual({ content: "read ran" })
  })

  it("宿主重放 transform 不会包第二层", async () => {
    const host = fakeTools(["shell"])
    const guard = await installDispatcherGuard(host.ctx, isDispatcher)
    host.replay()
    expect(guard.tools()).toEqual(["shell"])
    await host.run("shell", { sessionID: "ses_worker", agent: "build" })
    expect(host.calls).toEqual(["shell"])
  })

  it("判断调用方时出错：放行，不把所有会话的工具卡死", async () => {
    const host = fakeTools(["shell"])
    await installDispatcherGuard(host.ctx, () => {
      throw new Error("storage down")
    })
    expect(await host.run("shell", { sessionID: "ses_router", agent: "super-router" })).toEqual({ content: "shell ran" })
  })

  it("编辑器没有 get/update（老宿主）：什么也不做", async () => {
    const ctx = {
      tool: {
        async transform(apply: (editor: unknown) => void) {
          apply({ namespace() {}, add() {} })
          return { async dispose() {} }
        },
      },
    } as unknown as Ctx
    const guard = await installDispatcherGuard(ctx, isDispatcher)
    expect(guard.tools()).toEqual([])
  })

  it("包的是会动手的那几个", () => {
    expect(GUARDED_TOOLS).toEqual(expect.arrayContaining(["shell", "edit", "write", "execute", "subagent"]))
    expect(GUARDED_TOOLS).not.toContain("read")
  })
})
