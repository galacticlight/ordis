/**
 * Privacy: never follow HTTP redirects on a model-endpoint fetch.
 * A 3xx from loopback would otherwise POST the conversation to a second origin (QA F1).
 * Use `redirect: 'error'` on every such fetch. Node's fetch then rejects with
 * TypeError "fetch failed" / cause "unexpected redirect" and does not contact Location.
 */
export const NO_REDIRECT = { redirect: 'error' } as const satisfies Pick<RequestInit, 'redirect'>

/** Canonical local-tier skip reason when a probe or chat POST redirects. */
export const LOCAL_REDIRECT_ERROR = 'local redirect refused'

/** Harbor is skipped for this turn so a hostile loopback service cannot trigger cloud egress. */
export const LOCAL_REDIRECT_BLOCKED = 'local redirect refused; Harbor skipped for this turn'

export function isRedirectFailure(error: unknown): boolean {
  let current: unknown = error
  for (let i = 0; i < 5 && current; i += 1) {
    if (current instanceof Error && /redirect/i.test(current.message)) return true
    current = current instanceof Error ? current.cause : undefined
  }
  return false
}
