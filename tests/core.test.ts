import { describe, expect, it } from "vitest"
import {
  MAX_INPUTS,
  isTerminal,
  needsPerson,
  type ReportStatus,
  type Ticket,
} from "../src/core/types.js"
import {
  applyReport,
  formatReport,
  isDuplicateDelivery,
  reopenForInput,
  isUrgent,
  markFailed,
  newTicketID,
  openTicket,
  reportKey,
  resumeNote,
  stopTicket,
  withDelivery,
  withInput,
} from "../src/core/tickets.js"

const NOW = 1_700_000_000_000

function open(): Ticket {
  return openTicket({
    id: "T-abc123",
    title: "把 README 里过时的安装步骤改掉",
    request: "README 第 3 节的 pnpm 命令还是旧的，改成 pnpm add -D",
    parentSessionID: "ses_parent",
    workerSessionID: "ses_worker",
    now: NOW,
  })
}

describe("openTicket", () => {
  it("初始状态是 open，时间戳与字段原样落库", () => {
    const ticket = open()
    expect(ticket.state).toBe("open")
    expect(ticket.id).toBe("T-abc123")
    expect(ticket.title).toBe("把 README 里过时的安装步骤改掉")
    expect(ticket.request).toBe("README 第 3 节的 pnpm 命令还是旧的，改成 pnpm add -D")
    expect(ticket.parentSessionID).toBe("ses_parent")
    expect(ticket.workerSessionID).toBe("ses_worker")
    expect(ticket.createdAt).toBe(NOW)
    expect(ticket.updatedAt).toBe(NOW)
    expect(ticket.report).toBeUndefined()
    expect(ticket.inputs).toBeUndefined()
  })
})

describe("applyReport 的状态映射", () => {
  const cases: Array<[ReportStatus, string]> = [
    ["progress", "open"],
    ["question", "attention"],
    ["done", "done"],
    ["failed", "failed"],
  ]

  it.each(cases)("%s 之后状态为 %s", (status, expected) => {
    const next = applyReport(open(), { status, message: "报告正文", at: NOW + 1_000 })
    expect(next.state).toBe(expected)
    expect(next.updatedAt).toBe(NOW + 1_000)
    expect(next.report).toEqual({ status, message: "报告正文", at: NOW + 1_000 })
  })

  it("不改动传入的工单", () => {
    const ticket = open()
    applyReport(ticket, { status: "done", message: "完成", at: NOW + 1 })
    expect(ticket.state).toBe("open")
    expect(ticket.report).toBeUndefined()
  })
})

describe("applyReport 在终态下的取舍", () => {
  it("done 之后再报 progress 被忽略", () => {
    const done = applyReport(open(), { status: "done", message: "做完了", at: NOW + 1 })
    const after = applyReport(done, { status: "progress", message: "又在动", at: NOW + 2 })
    expect(after).toBe(done)
    expect(after.state).toBe("done")
    expect(after.report).toEqual({ status: "done", message: "做完了", at: NOW + 1 })
  })

  it("done 之后再报 failed 会被接受", () => {
    const done = applyReport(open(), { status: "done", message: "做完了", at: NOW + 1 })
    const after = applyReport(done, { status: "failed", message: "其实没做完", at: NOW + 2 })
    expect(after.state).toBe("failed")
    expect(after.report).toEqual({ status: "failed", message: "其实没做完", at: NOW + 2 })
  })

  it("stopped 的工单再报 done 仍是 stopped", () => {
    const stopped = stopTicket(open(), NOW + 1)
    expect(stopped.state).toBe("stopped")
    const after = applyReport(stopped, { status: "done", message: "收尾了", at: NOW + 2 })
    expect(after).toBe(stopped)
    expect(after.state).toBe("stopped")
    expect(after.updatedAt).toBe(NOW + 1)
  })

  it("stopTicket 不改动已终态的工单", () => {
    const failed = markFailed(open(), NOW + 1, "worker 会话没了")
    expect(failed.state).toBe("failed")
    expect(stopTicket(failed, NOW + 2)).toBe(failed)
  })
})

describe("reportKey / 重复投递判定", () => {
  it("同 status 同文本的 key 相同", () => {
    expect(reportKey("done", "改好了")).toBe(reportKey("done", "改好了"))
  })

  it("文本不同或 status 不同的 key 不同", () => {
    expect(reportKey("done", "改好了")).not.toBe(reportKey("done", "改好了两处"))
    expect(reportKey("done", "改好了")).not.toBe(reportKey("progress", "改好了"))
  })

  it("同内容判重，不同内容不判重", () => {
    const key = reportKey("progress", "在改了")
    const delivered = withDelivery(open(), key)
    expect(isDuplicateDelivery(delivered, key, "progress")).toBe(true)
    expect(isDuplicateDelivery(delivered, reportKey("progress", "还在改"), "progress")).toBe(false)
    expect(isDuplicateDelivery(open(), key, "progress")).toBe(false)
  })

  it("指纹相同但会改变工单状态的不算重复：答复之后原样再问一遍，必须再投", () => {
    const key = reportKey("question", "用方案 A 还是 B？")
    const asked = withDelivery(applyReport(open(), { status: "question", message: "用方案 A 还是 B？", at: NOW + 1 }), key)
    // 还在等人回答时原样重试：是重复。
    expect(isDuplicateDelivery(asked, key, "question")).toBe(true)
    // 有人答复了，工单回到 open；worker 又原样问了一遍：工单会再次进 attention，不投就没人知道。
    const answered = reopenForInput(asked, NOW + 2)
    expect(answered.state).toBe("open")
    expect(isDuplicateDelivery(answered, key, "question")).toBe(false)
  })
})

describe("withInput", () => {
  it("追加输入并更新 updatedAt", () => {
    const next = withInput(open(), { at: NOW + 5, text: "顺手把 badge 也加回来", from: "person", urgent: false })
    expect(next.inputs).toEqual([{ at: NOW + 5, text: "顺手把 badge 也加回来", from: "person", urgent: false }])
    expect(next.updatedAt).toBe(NOW + 5)
  })

  it("超过 20 条时只保留最后 20 条", () => {
    let ticket = open()
    for (let i = 0; i < 25; i += 1) {
      ticket = withInput(ticket, { at: NOW + i, text: `输入 ${i}`, from: "router", urgent: false })
    }
    const inputs = ticket.inputs ?? []
    expect(inputs.length).toBe(MAX_INPUTS)
    expect(inputs.length).toBe(20)
    expect(inputs[0]?.text).toBe("输入 5")
    expect(inputs[19]?.text).toBe("输入 24")
  })
})

describe("isUrgent", () => {
  it("question/done/failed 为 true，progress 为 false", () => {
    expect(isUrgent("question")).toBe(true)
    expect(isUrgent("done")).toBe(true)
    expect(isUrgent("failed")).toBe(true)
    expect(isUrgent("progress")).toBe(false)
  })
})

describe("newTicketID", () => {
  it("以 T- 开头并带 base36 时间戳", () => {
    const id = newTicketID(NOW)
    expect(id.startsWith(`T-${NOW.toString(36)}`)).toBe(true)
    // T- + 时间戳 + 3 位随机后缀
    expect(id.length).toBe(2 + NOW.toString(36).length + 3)
    expect(id).toMatch(/^T-[0-9a-z]+$/)
  })

  it("同一毫秒内两次生成不同", () => {
    expect(newTicketID(NOW)).not.toBe(newTicketID(NOW))
  })
})

describe("终态与待人判定", () => {
  it("isTerminal 只认 done/failed/stopped", () => {
    expect(isTerminal("open")).toBe(false)
    expect(isTerminal("attention")).toBe(false)
    expect(isTerminal("done")).toBe(true)
    expect(isTerminal("failed")).toBe(true)
    expect(isTerminal("stopped")).toBe(true)
  })

  it("needsPerson 只认 attention/failed", () => {
    expect(needsPerson("attention")).toBe(true)
    expect(needsPerson("failed")).toBe(true)
    expect(needsPerson("open")).toBe(false)
    expect(needsPerson("done")).toBe(false)
    expect(needsPerson("stopped")).toBe(false)
  })
})

describe("formatReport / resumeNote", () => {
  it("formatReport 带上工单 id、标题与状态标签", () => {
    const ticket = open()
    expect(formatReport(ticket, "改好了", "done")).toBe(
      "[T-abc123｜把 README 里过时的安装步骤改掉] 已完成\n改好了",
    )
    expect(formatReport(ticket, "要拍板", "question")).toBe(
      "[T-abc123｜把 README 里过时的安装步骤改掉] 需要你决定\n要拍板",
    )
    expect(formatReport(ticket, "崩了", "failed")).toBe(
      "[T-abc123｜把 README 里过时的安装步骤改掉] 失败了\n崩了",
    )
    expect(formatReport(ticket, "一半", "progress")).toBe(
      "[T-abc123｜把 README 里过时的安装步骤改掉] 进展\n一半",
    )
  })

  it("resumeNote 含原任务与三种出路", () => {
    const note = resumeNote(open())
    expect(note).toContain("[T-abc123｜把 README 里过时的安装步骤改掉]")
    expect(note).toContain("原任务：README 第 3 节的 pnpm 命令还是旧的，改成 pnpm add -D")
    expect(note).toContain("status=done")
    expect(note).toContain("failed")
    expect(note.split("\n").length).toBe(4)
  })
})
