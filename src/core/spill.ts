/**
 * Inline & Spill, the small version: put a bounded summary in the Router's
 * context and keep the full text behind an id it can fetch.
 */

export interface Spilled {
  readonly text: string
  readonly spilled: boolean
}

export function spill(text: string, limit: number, hint: string): Spilled {
  if (limit <= 0 || text.length <= limit) return { text, spilled: false }
  // Cut on a line boundary when one is near, so the summary does not end mid-word.
  const head = text.slice(0, limit)
  const cut = head.lastIndexOf("\n")
  const kept = cut > limit * 0.6 ? head.slice(0, cut) : head
  return { text: `${kept}\n…（已截断，全文 ${text.length} 字：${hint}）`, spilled: true }
}
