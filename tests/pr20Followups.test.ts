import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ToolRunRecord } from '@shared/agent/executor'
import { createToolExecutor } from '@shared/agent/executor'
import { ToolRegistry } from '@shared/agent/registry'
import { confirmCaption, elideMiddle, MAX_CONFIRM_SUMMARY, visibleConfirmText } from '@shared/agent/confirmUi'
import { DEFAULT_SETTINGS } from '@shared/types'
import { createAuditLog, toolAuditEvent, toolRecordSink, UNKNOWN_TOOL_AUDIT_NAME, type AuditEvent, type AuditLog } from '../src/main/auditLog'
import { resolveApiBaseUrlPatch } from '../src/main/settingsPatch'

// Follow-ups from /workspace/ordis-qa/RESULTS-merge-gate-pr20.md (PR #20 merge gate): L-1, L-2, L-3, L-4, L-5.

const record = (over: Partial<ToolRunRecord> = {}): ToolRunRecord => ({
  callId: 'c1', name: 'list_timers', effect: 'read', decision: 'allowed-read', ok: true, ms: 3, ...over
})
const memoryAudit = (): AuditLog & { events: AuditEvent[] } => {
  const events: AuditEvent[] = []
  return { events, record: (e) => void events.push(e) }
}

describe('L-1: a model-invented tool name never reaches the audit log', () => {
  const SECRET = 'API_KEY=sk-live-123 contents of secret.txt: hunter2'

  it('toolAuditEvent keeps a registry name and replaces an unknown one', () => {
    expect(toolAuditEvent(record(), 'local')).toEqual({
      kind: 'tool', name: 'list_timers', effect: 'read', decision: 'allowed-read', ok: true, ms: 3, tier: 'local'
    })
    const unknown = toolAuditEvent(record({ name: SECRET, effect: 'unknown', decision: 'denied-unknown-tool', ok: false }), null)
    expect(unknown.name).toBe(UNKNOWN_TOOL_AUDIT_NAME)
    expect(unknown).toMatchObject({ effect: 'unknown', decision: 'denied-unknown-tool', ok: false, tier: null })
    expect(JSON.stringify(unknown)).not.toContain('hunter2')
  })

  it('end to end: the real executor denies an unknown tool and the file on disk holds no model text', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ordis-l1-'))
    try {
      const file = join(dir, 'audit.jsonl')
      const audit = createAuditLog({ file })
      const executor = createToolExecutor({ registry: new ToolRegistry() })
      const sink = toolRecordSink(audit, [], () => 'local')
      const outcome = await executor.run({ id: 'x', name: SECRET, argumentsRaw: '{}', args: {} })
      expect(outcome.record.decision).toBe('denied-unknown-tool')
      sink(outcome.record)
      const raw = readFileSync(file, 'utf8')
      expect(raw).not.toContain('hunter2')
      expect(raw).not.toContain('sk-live')
      expect(JSON.parse(raw.trim())).toMatchObject({ kind: 'tool', name: '<unknown>', decision: 'denied-unknown-tool' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('L-5: onRecord writes one audit event per tool run (behaviour, not source text)', () => {
  it('toolRecordSink keeps the record for the turn and appends exactly one tool event with the current tier', () => {
    const audit = memoryAudit()
    const kept: ToolRunRecord[] = []
    let tier: string | null = null
    const sink = toolRecordSink(audit, kept, () => tier)
    tier = 'local'
    sink(record({ name: 'read_text_file' }))
    tier = 'harbor'
    sink(record({ callId: 'c2', name: 'list_reminders', ms: 9 }))
    expect(kept.map((r) => r.callId)).toEqual(['c1', 'c2'])
    expect(audit.events).toEqual([
      { kind: 'tool', name: 'read_text_file', effect: 'read', decision: 'allowed-read', ok: true, ms: 3, tier: 'local' },
      { kind: 'tool', name: 'list_reminders', effect: 'read', decision: 'allowed-read', ok: true, ms: 9, tier: 'harbor' }
    ])
  })

  it('the event carries metadata only: no call id, args or content', () => {
    const audit = memoryAudit()
    toolRecordSink(audit, [], () => null)({ ...record(), args: { path: '/etc/passwd' }, content: 'root:x:0:0' } as ToolRunRecord)
    expect(Object.keys(audit.events[0]).sort()).toEqual(['decision', 'effect', 'kind', 'ms', 'name', 'ok', 'tier'])
  })
})

describe('L-4: settings:save apiBaseUrl step (behaviour, not source text)', () => {
  const FALLBACK = DEFAULT_SETTINGS.apiBaseUrl
  const CURRENT = 'https://api.x.ai/v1'

  it('refuses a bad URL: throws, audits settings-rejected, returns nothing to assign', () => {
    for (const bad of ['http://evil.example/v1', 'file:///etc/passwd', 'https://user:pw@api.x.ai/v1', 'ftp://x/v1', 'not a url']) {
      const audit = memoryAudit()
      expect(() => resolveApiBaseUrlPatch(bad, CURRENT, FALLBACK, audit), bad).toThrow(/^Harbor base URL refused: /)
      expect(audit.events, bad).toHaveLength(1)
      expect(audit.events[0]).toMatchObject({ kind: 'settings-rejected', field: 'apiBaseUrl' })
    }
  })

  it('accepts a good URL (normalised), uses the default for blank, and keeps the current value for a non-string', () => {
    const audit = memoryAudit()
    expect(resolveApiBaseUrlPatch('https://api.x.ai/v1///', CURRENT, FALLBACK, audit)).toBe('https://api.x.ai/v1')
    expect(resolveApiBaseUrlPatch('  ', 'https://other.example/v1', FALLBACK, audit)).toBe(FALLBACK)
    expect(resolveApiBaseUrlPatch(undefined, CURRENT, FALLBACK, audit)).toBe(CURRENT)
    expect(resolveApiBaseUrlPatch(42, CURRENT, FALLBACK, audit)).toBe(CURRENT)
    expect(audit.events).toEqual([])
  })
})

describe('L-2: U+061C ARABIC LETTER MARK is made visible like the other bidi controls', () => {
  it('visibleConfirmText marks U+061C', () => {
    expect(visibleConfirmText('read a\u061Cb')).toBe('read a[U+061C]b')
    expect(confirmCaption('x\u061Cy', 'tool\u061C')).toContain('Confirm (tool[U+061C]): x[U+061C]y')
  })

  it('all 12 Unicode Bidi_Control characters are escaped', () => {
    const bidi = ['\u061C', '\u200E', '\u200F', '\u202A', '\u202B', '\u202C', '\u202D', '\u202E', '\u2066', '\u2067', '\u2068', '\u2069']
    for (const ch of bidi) {
      const hex = ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')
      expect(visibleConfirmText(`a${ch}b`), hex).toBe(`a[U+${hex}]b`)
    }
  })
})

describe('L-3: the "[N characters hidden]" count is exact', () => {
  const hiddenOf = (out: string): number => Number(/\[(\d+) characters hidden\]/.exec(out)![1])
  const markerOf = (out: string): string => / … \[\d+ characters hidden\] … /.exec(out)![0]

  it('QA probe: a 1504-character summary reports what is really hidden, not 504', () => {
    const text = 'a'.repeat(1504)
    const out = elideMiddle(text)
    const shown = out.length - markerOf(out).length
    expect(hiddenOf(out)).toBe(text.length - shown)
    expect(hiddenOf(out)).not.toBe(504)
    expect(out.length).toBeLessThanOrEqual(MAX_CONFIRM_SUMMARY)
  })

  it('exact for every length around the digit boundaries, and the result stays within max', () => {
    for (const len of [1001, 1002, 1100, 1500, 1504, 1999, 2000, 2001, 9999, 10_000, 10_001, 99_999, 100_000, 100_001]) {
      const text = Array.from({ length: len }, (_, i) => String.fromCharCode(97 + (i % 26))).join('')
      const out = elideMiddle(text)
      const marker = markerOf(out)
      const head = out.slice(0, out.indexOf(marker))
      const tail = out.slice(out.indexOf(marker) + marker.length)
      expect(text.startsWith(head) && text.endsWith(tail), String(len)).toBe(true)
      expect(hiddenOf(out), String(len)).toBe(len - head.length - tail.length)
      expect(out.length, String(len)).toBeLessThanOrEqual(MAX_CONFIRM_SUMMARY)
    }
  })

  it('a text at the limit is returned whole, one over is elided', () => {
    expect(elideMiddle('b'.repeat(MAX_CONFIRM_SUMMARY))).toBe('b'.repeat(MAX_CONFIRM_SUMMARY))
    expect(elideMiddle('b'.repeat(MAX_CONFIRM_SUMMARY + 1))).toContain('characters hidden')
  })

  it('QA N-6: a surrogate pair is never split at either cut', () => {
    for (let pad = 0; pad < 4; pad++) {
      const text = 'x'.repeat(pad) + '😀'.repeat(900)
      const out = elideMiddle(text)
      expect(out).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/)
      expect(out).not.toMatch(/(?<![\ud800-\udbff])[\udc00-\udfff]/)
      const marker = markerOf(out)
      const head = out.slice(0, out.indexOf(marker))
      const tail = out.slice(out.indexOf(marker) + marker.length)
      expect(hiddenOf(out)).toBe(text.length - head.length - tail.length)
    }
  })
})
