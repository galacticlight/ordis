import { isLoopbackUrl } from './localEndpoint'

/**
 * Harbor base URL validation (confinement audit 1.7: `apiBaseUrl` was a free-form string from `settings:save`
 * with no scheme/host check, and the xAI key is sent to whatever it names).
 *
 * Accepted: `https:` to any public host name, or `http:` only to loopback (127.0.0.1, localhost, [::1]).
 * Refused: every other scheme (file:, javascript:, data:, ftp:, ...), user:pass@ credentials, query or fragment,
 * the unspecified addresses 0.0.0.0 / [::], link-local 169.254.0.0/16 and [fe80::] (cloud metadata endpoints),
 * empty host, control characters or whitespace inside, and anything over 2048 characters.
 */
export type ApiBaseUrlCheck = { ok: true; url: string } | { ok: false; reason: string }

export const MAX_API_BASE_URL_LENGTH = 2048

function blockedHost(hostname: string): boolean {
  const h = hostname.toLowerCase()
  if (h === '0.0.0.0' || h === '[::]' || h === '[::0]') return true
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(h)) return true
  if (/^\[fe[89ab][0-9a-f]?:/.test(h)) return true
  // IPv4-mapped IPv6 hides an IPv4 target from the checks above.
  if (h.startsWith('[::ffff:')) return true
  return false
}

export function checkApiBaseUrl(raw: unknown): ApiBaseUrlCheck {
  if (typeof raw !== 'string') return { ok: false, reason: 'not a string' }
  const text = raw.trim()
  if (!text) return { ok: false, reason: 'empty' }
  if (text.length > MAX_API_BASE_URL_LENGTH) return { ok: false, reason: 'too long' }
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001F\u007F]/.test(text)) return { ok: false, reason: 'contains whitespace or control characters' }
  let parsed: URL
  try {
    parsed = new URL(text)
  } catch {
    return { ok: false, reason: 'not a valid URL' }
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, reason: `scheme ${parsed.protocol} is not allowed (use https)` }
  }
  if (parsed.username || parsed.password) return { ok: false, reason: 'credentials in the URL are not allowed' }
  if (parsed.search || parsed.hash || text.includes('?') || text.includes('#')) {
    return { ok: false, reason: 'query or fragment is not allowed' }
  }
  if (!parsed.hostname) return { ok: false, reason: 'no host' }
  if (blockedHost(parsed.hostname)) return { ok: false, reason: 'unspecified, link-local or IPv4-mapped host is not allowed' }
  if (parsed.protocol === 'http:' && !isLoopbackUrl(text)) {
    return { ok: false, reason: 'http is allowed only for 127.0.0.1, localhost or [::1]; use https' }
  }
  return { ok: true, url: text.replace(/\/+$/, '') }
}

export function isValidApiBaseUrl(raw: unknown): boolean {
  return checkApiBaseUrl(raw).ok
}

/** Load-time repair: a stored or env value that fails the check is replaced by `fallback` (never used as-is). */
export function sanitizeApiBaseUrl(raw: unknown, fallback: string): { url: string; reason: string | null } {
  const check = checkApiBaseUrl(raw)
  return check.ok ? { url: check.url, reason: null } : { url: fallback, reason: check.reason }
}
