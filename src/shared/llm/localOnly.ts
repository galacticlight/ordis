/**
 * Local-only conversation turns (confinement audit 1.8 item 2 and S6: a reply that paraphrases shared-file contents
 * was stored in history and replayed to whichever tier answered next, including Harbor).
 *
 * A message is tagged with a Symbol-keyed property. Symbol keys are copied by object spread but are never
 * serialized by JSON.stringify, so the tag cannot leak into a request body; the Harbor tier simply never receives
 * a tagged message. The local (loopback) tier still sees it, so local conversations keep their context.
 */
export const LOCAL_ONLY: unique symbol = Symbol('ordis.localOnly')

export type LocalOnlyTagged = { [LOCAL_ONLY]?: true }

export function markLocalOnly<T extends object>(message: T): T {
  const tagged: T & LocalOnlyTagged = message
  tagged[LOCAL_ONLY] = true
  return message
}

export function isLocalOnlyMessage(message: unknown): boolean {
  return Boolean(message && typeof message === 'object' && (message as LocalOnlyTagged)[LOCAL_ONLY] === true)
}

/** Drop every local-only message. Used for any message list that goes to the Harbor (cloud) tier. */
export function withoutLocalOnly<T>(messages: readonly T[]): T[] {
  return messages.filter((m) => !isLocalOnlyMessage(m))
}

/** The message list a tier may receive: Harbor never gets local-only turns, even with a loopback base URL. */
export function messagesForTier<T>(tier: 'local' | 'harbor' | 'offline', messages: T[]): T[] {
  return tier === 'harbor' ? withoutLocalOnly(messages) : messages
}

/** Gate decisions that mean the tool actually ran (its output reached the model). */
const EXECUTED = new Set(['allowed-read', 'confirmed'])

/** True if any tool in `localFileTools` ran this turn: the reply may carry file-derived text and must stay local. */
export function turnUsedLocalFiles(
  records: readonly { name: string; decision: string }[],
  localFileTools: readonly string[]
): boolean {
  const names = new Set(localFileTools)
  return records.some((r) => names.has(r.name) && EXECUTED.has(r.decision))
}
