import { checkApiBaseUrl } from '../shared/llm/apiBaseUrl'
import type { AuditLog } from './auditLog'

/**
 * The `apiBaseUrl` step of `settings:save`, pulled out of index.ts so a test can run it (PR #20 QA L-4: a source-text
 * test let `if (false)` around this check survive).
 * - `patch` not a string: the current value stays.
 * - empty or blank: the default (empty means "use the default").
 * - anything else must pass checkApiBaseUrl (the Harbor key is sent there); a refusal is audited, then thrown, and
 *   nothing is assigned.
 */
export function resolveApiBaseUrlPatch(patch: unknown, current: string, fallback: string, audit: AuditLog): string {
  if (typeof patch !== 'string') return current
  const check = checkApiBaseUrl(patch.trim() || fallback)
  if (!check.ok) {
    audit.record({ kind: 'settings-rejected', field: 'apiBaseUrl', reason: check.reason })
    throw new Error(`Harbor base URL refused: ${check.reason}.`)
  }
  return check.url
}
