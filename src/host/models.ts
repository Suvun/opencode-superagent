/**
 * Model refs come from plugin options as `"provider/model"` strings.
 * Kept separate so it can be unit-tested without a host.
 */

export interface ModelRef {
  readonly providerID: string
  readonly id: string
}

export function parseModelRef(value: unknown): ModelRef | undefined {
  if (typeof value !== "string") return undefined
  const at = value.indexOf("/")
  if (at <= 0 || at === value.length - 1) return undefined
  return { providerID: value.slice(0, at), id: value.slice(at + 1) }
}
