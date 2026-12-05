/**
 * SEAM (P1): provider loopback check and descriptor used to gate file tools.
 *
 * TODO: replace with the Local Inference Engineer's signal. Their next commit on `feat/local-provider-g1`
 * (announced, SHA not yet known; do not rebase before it exists) adds an exported `isLoopback(baseUrl)` and a
 * provider descriptor `{ tier: 'local'|'harbor'|'offline', loopback }`. The names and shapes below match those
 * announcements so the swap is: delete this file's bodies and re-export theirs. Until then this is the ONLY
 * loopback check the agent code uses. Host rules mirror their branch at 0683b22 (`isLoopbackUrl` in
 * src/shared/llm/localEndpoint.ts: 127.0.0.1, localhost, [::1]; http/https; no userinfo).
 */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

export function isLoopback(baseUrl: string): boolean {
  try {
    const parsed = new URL(baseUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    if (parsed.username || parsed.password) return false
    return LOOPBACK_HOSTS.has(parsed.hostname)
  } catch {
    return false
  }
}

export interface ProviderDescriptor {
  tier: 'local' | 'harbor' | 'offline'
  loopback: boolean
}

/** Stand-in for the G1 chain's active-tier descriptor: before G1 only one provider exists, the configured base URL. */
export function describeProvider(baseUrl: string): ProviderDescriptor {
  const loopback = isLoopback(baseUrl)
  return { tier: loopback ? 'local' : 'harbor', loopback }
}
