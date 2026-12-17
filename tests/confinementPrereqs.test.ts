import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { confirmCaption, elideMiddle, MAX_CONFIRM_SUMMARY, visibleConfirmText } from '@shared/agent/confirmUi'
import { IPC_SENDER_POLICY, isAllowedSender, isTrustedEvent, type SenderEvent, type SenderWindow } from '../src/main/ipcSender'
import { checkApiBaseUrl, sanitizeApiBaseUrl } from '@shared/llm/apiBaseUrl'
import { HARBOR_BASE_URL_REFUSED, streamWithFallback, type ChainEvent, type ChainOptions } from '@shared/llm/chain'
import { AUDIT_FILE_MODE, auditLine, createAuditLog } from '../src/main/auditLog'
import { isLocalOnlyMessage, LOCAL_ONLY, markLocalOnly, messagesForTier, turnUsedLocalFiles, withoutLocalOnly } from '@shared/llm/localOnly'
import { composeMessages } from '@shared/personality/engine'
import { parseHistoryJson, serializeHistoryJson } from '@shared/memory/chatHistory'
import { DEFAULT_MEMORY, type ChatMessage } from '@shared/types'
import { createFileTools, FILE_TOOL_NAMES } from '../src/main/fileTools'
import { runAgentTurn } from '@shared/agent/turn'
import { buildToolRegistry } from '@shared/agent/toolset'

const root = process.cwd()
const main = readFileSync(join(root, 'src/main/index.ts'), 'utf8')
const memory = { ...DEFAULT_MEMORY, likes: [], dislikes: [], notes: [], facts: {} }

/** Body of one ipcMain handler in index.ts, up to the next handler. */
function handlerBody(channel: string): string {
  const start = main.search(new RegExp(`ipcMain\\.(handle|on)\\('${channel}'`))
  expect(start, channel).toBeGreaterThan(-1)
  const rest = main.slice(start + 10)
  const next = rest.search(/ipcMain\.(handle|on)\(/)
  return main.slice(start, next === -1 ? undefined : start + 10 + next)
}

// 1. Confirm text beyond 90 chars (REPORT.md 1.4: "prompt text is the summary truncated to 90 characters"; S3)
describe('prereq 1: confirm prompt shows the full action and target', () => {
  const longPath = 'notes/' + 'project-alpha/'.repeat(12) + 'final-report-2026.md'

  it('a summary far past 90 characters is shown whole, with the tool name', () => {
    const summary = `Write 2 KB to ${longPath}`
    expect(summary.length).toBeGreaterThan(150)
    const caption = confirmCaption(summary, 'write_text_file')
    expect(caption).toContain(longPath)
    expect(caption.startsWith('Confirm (write_text_file): Write 2 KB to notes/')).toBe(true)
    expect(caption.endsWith('Enter = yes, Esc = no.')).toBe(true)
    expect(caption).not.toContain('…')
  })

  it('up to MAX_CONFIRM_SUMMARY characters are never shortened', () => {
    const exact = 'a'.repeat(MAX_CONFIRM_SUMMARY)
    expect(elideMiddle(exact)).toBe(exact)
    expect(confirmCaption(exact)).toContain(exact)
  })

  it('a pathological summary is cut from the middle with an explicit count; head (action) and tail (target) stay', () => {
    const huge = 'DELETE-' + 'x'.repeat(5000) + '-/Users/op/secret-target.txt'
    const out = elideMiddle(huge)
    expect(out.length).toBeLessThanOrEqual(MAX_CONFIRM_SUMMARY)
    expect(out.startsWith('DELETE-')).toBe(true)
    expect(out.endsWith('-/Users/op/secret-target.txt')).toBe(true)
    const hidden = Number(/\[(\d+) characters hidden\]/.exec(out)?.[1])
    // The count is exact: everything that is not shown (the marker is not part of the text).
    const marker = / … \[\d+ characters hidden\] … /.exec(out)![0]
    expect(hidden).toBe(huge.length - (out.length - marker.length))
  })

  it('attack: bidi override / zero-width / control characters are shown as visible markers, not rendered', () => {
    expect(visibleConfirmText('read invoice\u202Etxt.exe')).toBe('read invoice[U+202E]txt.exe')
    expect(confirmCaption('a\u200Bb\u0007c\u2066d')).toContain('a[U+200B]b[U+0007]c[U+2066]d')
    expect(confirmCaption('x', 'evil\u202Etool')).toContain('Confirm (evil[U+202E]tool)')
    expect(visibleConfirmText('line1\nline2\r\n\tline3')).toBe('line1 line2 line3')
  })

  it('the overlay passes the tool name through (static wiring)', () => {
    const overlay = readFileSync(join(root, 'src/renderer/src/overlay.ts'), 'utf8')
    expect(overlay).toContain('writeCaption(confirmCaption(prompt.summary, prompt.toolName))')
  })
})

// 2. Sender checks on the 9 IPC channels (REPORT.md 1.3: channels 1, 2, 8, 12-17 had no sender check)
describe('prereq 2: sender checks on the 9 previously unchecked IPC channels', () => {
  const NINE = [
    'settings:get', 'settings:save', 'settings:test', 'chat:send', 'overlay:set-interactive',
    'overlay:hit-hover', 'overlay:open-settings', 'overlay:ready', 'app:quit'
  ]
  const win = (destroyed = false): SenderWindow & { webContents: object } => ({ isDestroyed: () => destroyed, webContents: {} })
  const topFrame = { parent: null }
  const ev = (sender: unknown, frame: { parent: unknown } | null | undefined = topFrame): SenderEvent =>
    frame === undefined ? { sender } : { sender, senderFrame: frame }

  it('the policy covers exactly the 9 channels the audit listed', () => {
    expect(Object.keys(IPC_SENDER_POLICY).sort()).toEqual([...NINE].sort())
  })

  it('each channel is limited to the window whose renderer actually calls it', () => {
    const overlay = win()
    const settings = win()
    const windows = { overlay, settings }
    const expected: Record<string, [boolean, boolean]> = {
      'settings:get': [true, true],
      'settings:save': [false, true],
      'settings:test': [false, true],
      'chat:send': [true, false],
      'overlay:set-interactive': [true, false],
      'overlay:hit-hover': [true, false],
      'overlay:open-settings': [true, false],
      'overlay:ready': [true, false],
      'app:quit': [true, true]
    }
    for (const [channel, [o, s]] of Object.entries(expected)) {
      expect(isAllowedSender(channel, ev(overlay.webContents), windows), `${channel} from overlay`).toBe(o)
      expect(isAllowedSender(channel, ev(settings.webContents), windows), `${channel} from settings`).toBe(s)
    }
  })

  it('attack: a foreign WebContents, a sub-frame, a gone frame or a destroyed window is refused on every channel', () => {
    const overlay = win()
    const settings = win()
    const windows = { overlay, settings }
    for (const channel of NINE) {
      expect(isAllowedSender(channel, ev({}), windows)).toBe(false)
      expect(isAllowedSender(channel, ev(undefined), windows)).toBe(false)
      expect(isAllowedSender(channel, ev(overlay.webContents, { parent: topFrame }), windows)).toBe(false)
      expect(isAllowedSender(channel, ev(settings.webContents, { parent: topFrame }), windows)).toBe(false)
      expect(isAllowedSender(channel, ev(overlay.webContents, null), windows)).toBe(false)
      expect(isAllowedSender(channel, ev(settings.webContents, null), windows)).toBe(false)
    }
    const deadOverlay = win(true)
    expect(isAllowedSender('chat:send', ev(deadOverlay.webContents), { overlay: deadOverlay, settings })).toBe(false)
    expect(isAllowedSender('chat:send', ev(undefined), { overlay: null, settings: null })).toBe(false)
    expect(isAllowedSender('not:a-channel', ev(overlay.webContents), windows)).toBe(false)
  })

  it('an inherited Object.prototype name is an unknown channel: false, never a throw (PR #20 QA N-1)', () => {
    const overlay = win()
    const windows = { overlay, settings: win() }
    for (const channel of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf']) {
      expect(() => isAllowedSender(channel, ev(overlay.webContents), windows), channel).not.toThrow()
      expect(isAllowedSender(channel, ev(overlay.webContents), windows), channel).toBe(false)
    }
  })

  it('isTrustedEvent: a throwing senderFrame getter is refused; a missing senderFrame is refused (fail closed)', () => {
    const w = win()
    const throwing = {
      sender: w.webContents,
      get senderFrame(): { parent: unknown } {
        throw new Error('frame gone')
      }
    }
    expect(isTrustedEvent(throwing, w)).toBe(false)
    expect(isTrustedEvent(ev(w.webContents, { parent: null }), w)).toBe(true)
    // Fail closed (PR #20 QA N-2): an event with no senderFrame property at all is refused.
    expect(isTrustedEvent({ sender: w.webContents }, w)).toBe(false)
    expect(isTrustedEvent({ sender: w.webContents, senderFrame: undefined }, w)).toBe(false)
  })

  for (const channel of NINE) {
    it(`index.ts: ${channel} checks allowed() before doing anything`, () => {
      const body = handlerBody(channel)
      expect(body).not.toMatch(/\(_e\b|\(\)\s*(:[^=]+)?=>/)
      const check = body.indexOf(`allowed('${channel}', e)`)
      expect(check).toBeGreaterThan(-1)
      const effects = ['toPublicSettings(', 'persist()', 'runChat(', 'setInteractive(', 'applyClickThrough(', 'openSettings()', 'greeting()', 'app.quit()', 'probeLocal(', 'health(']
      for (const effect of effects) {
        const at = body.indexOf(effect)
        if (at !== -1) expect(check, `${channel}: ${effect}`).toBeLessThan(at)
      }
    })
  }

  it('index.ts: every one of the 21 ipcMain channels now has a sender check', () => {
    const channels = [...main.matchAll(/ipcMain\.(?:handle|on)\('([^']+)'/g)].map((m) => m[1])
    expect(channels.length).toBe(21)
    for (const channel of channels) {
      expect(handlerBody(channel), channel).toMatch(/allowed\('|fromSettings\(e(vent)?\)|fromOverlay\(e\)|isTrustedEvent\(event, overlay\)/)
    }
  })
})

// 4. apiBaseUrl validation (REPORT.md 1.7: "apiBaseUrl is a free-form string set by settings:save with no scheme/host validation")
describe('prereq 4: Harbor apiBaseUrl validation', () => {
  it('accepts https hosts and http loopback', () => {
    for (const ok of [
      'https://api.x.ai/v1', 'https://api.openai.com/v1/', 'https://example.com:8443/openai/v1',
      'http://127.0.0.1:9931/v1', 'http://localhost:11434/v1', 'http://[::1]:8080/v1', '  https://api.x.ai/v1  '
    ]) {
      expect(checkApiBaseUrl(ok), ok).toMatchObject({ ok: true })
    }
    expect(checkApiBaseUrl('https://api.x.ai/v1///')).toEqual({ ok: true, url: 'https://api.x.ai/v1' })
  })

  it('attack: refuses non-http schemes, plain http off-machine, credentials, query/fragment, metadata and odd hosts', () => {
    for (const bad of [
      'file:///etc/passwd', 'javascript:alert(1)', 'data:text/plain,hi', 'ftp://api.x.ai/v1', 'ws://api.x.ai/v1',
      'http://api.x.ai/v1', 'http://192.168.1.10:8080/v1', 'http://localhost.evil.com/v1', 'http://127.0.0.1.nip.io/v1',
      'https://user:pass@api.x.ai/v1', 'https://token@api.x.ai/v1', 'https://api.x.ai/v1?redirect=http://evil',
      'https://api.x.ai/v1#frag', 'https://169.254.169.254/latest', 'https://0.0.0.0/v1', 'https://[::]/v1',
      'https://[fe80::1]/v1', 'https://[::ffff:169.254.169.254]/v1', 'https://api.x.ai/v1\nHost: evil',
      'https://api .x.ai', 'not a url', '', '   ', 'https://' + 'a'.repeat(2050) + '.com'
    ]) {
      expect(checkApiBaseUrl(bad).ok, JSON.stringify(bad)).toBe(false)
    }
    expect(checkApiBaseUrl(42).ok).toBe(false)
    expect(checkApiBaseUrl(undefined).ok).toBe(false)
  })

  it('load-time repair replaces a bad stored value with the default', () => {
    const bad = sanitizeApiBaseUrl('file:///etc/passwd', 'https://api.x.ai/v1')
    expect(bad.url).toBe('https://api.x.ai/v1')
    expect(bad.reason).toBeTruthy()
    expect(sanitizeApiBaseUrl('https://api.openai.com/v1', 'https://api.x.ai/v1')).toEqual({ url: 'https://api.openai.com/v1', reason: null })
  })

  it('use-time: the chain never sends the key to an invalid base URL and records why Harbor was skipped', async () => {
    let called = 0
    const events: ChainEvent[] = []
    for await (const event of streamWithFallback({
      local: { enabled: false, backend: 'llamacpp', baseUrl: '', model: '' },
      harbor: { apiBaseUrl: 'http://evil.example/v1', apiKey: 'sk-secret', model: 'm' },
      temperature: 0.5,
      messages: [{ role: 'user', content: 'hi' }],
      stream: () => {
        called++
        return (async function* () {
          yield 'never'
        })()
      }
    })) events.push(event)
    expect(called).toBe(0)
    const tier = events.find((e) => e.type === 'tier') as Extract<ChainEvent, { type: 'tier' }>
    expect(tier.tier).toBe('offline')
    expect(tier.skipped[0].tier).toBe('harbor')
    expect(tier.skipped[0].reason.startsWith(HARBOR_BASE_URL_REFUSED)).toBe(true)
  })

  it('index.ts: settings:save routes apiBaseUrl through resolveApiBaseUrlPatch (behaviour: settingsPatch tests below), and settings:test refuses before health()', () => {
    const save = handlerBody('settings:save')
    expect(save).not.toContain('next.apiBaseUrl = patch.apiBaseUrl')
    expect(save).toContain('next.apiBaseUrl = resolveApiBaseUrlPatch(patch.apiBaseUrl, next.apiBaseUrl, DEFAULT_SETTINGS.apiBaseUrl, audit)')
    const test = handlerBody('settings:test')
    expect(test.indexOf('checkApiBaseUrl(')).toBeGreaterThan(-1)
    expect(test.indexOf('checkApiBaseUrl(')).toBeLessThan(test.indexOf('health('))
  })
})

// 5. onRecord audit log (REPORT.md 1.4: "index.ts never passes onRecord ... There is no persisted audit log today"; S4)
describe('prereq 5: durable audit log wired to onRecord', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })
  const tmp = (): string => {
    const d = mkdtempSync(join(tmpdir(), 'ordis-audit-'))
    dirs.push(d)
    return d
  }
  const toolEvent = { kind: 'tool' as const, name: 'read_text_file', effect: 'read', decision: 'allowed-read', ok: true, ms: 4, tier: 'local' }

  it('appends one JSON object per line with a timestamp, file mode 0600', () => {
    const file = join(tmp(), 'audit.jsonl')
    const log = createAuditLog({ file, now: () => Date.UTC(2026, 11, 12, 12, 0, 0) })
    log.record(toolEvent)
    log.record({ kind: 'ipc-sender-rejected', channel: 'settings:save' })
    const lines = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
    expect(lines).toEqual([
      { ts: '2026-12-12T12:00:00.000Z', ...toolEvent },
      { ts: '2026-12-12T12:00:00.000Z', kind: 'ipc-sender-rejected', channel: 'settings:save' }
    ])
    expect(statSync(file).mode & 0o777).toBe(AUDIT_FILE_MODE)
  })

  it('tightens an existing 0644 log to 0600 on the next write', () => {
    const file = join(tmp(), 'audit.jsonl')
    writeFileSync(file, '')
    chmodSync(file, 0o644)
    createAuditLog({ file }).record(toolEvent)
    expect(statSync(file).mode & 0o777).toBe(0o600)
  })

  it('is bounded: rotates to audit.jsonl.1 past maxBytes (one generation)', () => {
    const file = join(tmp(), 'audit.jsonl')
    const log = createAuditLog({ file, maxBytes: 400 })
    for (let i = 0; i < 20; i++) log.record(toolEvent)
    expect(statSync(file).size).toBeLessThanOrEqual(400)
    expect(existsSync(file + '.1')).toBe(true)
    expect(statSync(file + '.1').size).toBeLessThanOrEqual(400)
    expect(existsSync(file + '.2')).toBe(false)
  })

  it('fault: never throws when the folder is missing; reports through onError (and survives a throwing reporter)', () => {
    const errors: string[] = []
    const log = createAuditLog({ file: join(tmp(), 'missing', 'dir', 'audit.jsonl'), onError: (m) => errors.push(m) })
    expect(() => log.record(toolEvent)).not.toThrow()
    expect(errors.length).toBe(1)
    const throwingReporter = createAuditLog({
      file: join(tmp(), 'nope', 'audit.jsonl'),
      onError: () => {
        throw new Error('x')
      }
    })
    expect(() => throwingReporter.record(toolEvent)).not.toThrow()
  })

  it('attack: a newline-laden or huge field cannot forge extra lines and is length-capped', () => {
    const line = auditLine({ kind: 'settings-rejected', field: 'apiBaseUrl', reason: 'x\n{"kind":"forged"}' + 'y'.repeat(500) }, 0)
    expect(line.split('\n').length).toBe(2)
    expect((JSON.parse(line) as { reason: string }).reason.length).toBeLessThanOrEqual(201)
  })

  it('index.ts: runAgentTurn gets onRecord = toolRecordSink(audit, ...) (behaviour: toolRecordSink tests); log created before IPC', () => {
    const start = main.indexOf('await runAgentTurn(')
    const call = main.slice(start, main.indexOf('} else {', start))
    // XDE-19: the context visualizer observes records through the optional 4th argument; the audit wiring is unchanged.
    expect(call).toMatch(/onRecord: toolRecordSink\(audit, toolRecords, \(\) => tier(?:, \(record\) => vizTap\.tool\(record\))?\)/)
    const ready = main.indexOf("audit = createAuditLog({ file: join(app.getPath('userData'), 'audit.jsonl')")
    expect(ready).toBeGreaterThan(-1)
    expect(ready).toBeLessThan(main.indexOf('    registerIpc()'))
  })
})

// 6. File-derived replies never replay to cloud history (REPORT.md 1.8 item 2: "Indirect path: yes, one hop"; S6)
describe('prereq 6: file-derived replies stay out of Harbor history', () => {
  const SECRET = 'PAYROLL-ROW-7731'
  const history: ChatMessage[] = [
    { id: 'o1', role: 'operator', content: 'what is in budget.csv', createdAt: 1 },
    { id: 'r1', role: 'ordis', content: `The file lists ${SECRET}.`, createdAt: 2, localOnly: true },
    { id: 'o2', role: 'operator', content: 'thanks', createdAt: 3 },
    { id: 'r2', role: 'ordis', content: 'At your service.', createdAt: 4 }
  ]

  it('the tag survives object spread but never appears in JSON (cannot leak into a request body)', () => {
    const m = markLocalOnly({ role: 'assistant', content: 'x' })
    expect(isLocalOnlyMessage(m)).toBe(true)
    expect(isLocalOnlyMessage({ ...m })).toBe(true)
    expect(JSON.stringify(m)).toBe('{"role":"assistant","content":"x"}')
    expect(isLocalOnlyMessage({ role: 'assistant', content: 'x', localOnly: true })).toBe(false)
    expect((m as { [LOCAL_ONLY]?: true })[LOCAL_ONLY]).toBe(true)
  })

  it('composeMessages tags local-only history; Harbor gets it filtered, local keeps it', () => {
    const msgs = composeMessages(memory, history, 'and the total?')
    expect(msgs.some((m) => m.content.includes(SECRET))).toBe(true)
    expect(withoutLocalOnly(msgs).some((m) => m.content.includes(SECRET))).toBe(false)
    expect(messagesForTier('harbor', msgs).some((m) => m.content.includes(SECRET))).toBe(false)
    expect(messagesForTier('local', msgs)).toBe(msgs)
    expect(messagesForTier('harbor', msgs).map((m) => m.content)).toContain('At your service.')
  })

  it('history.json round-trips the flag; unflagged or non-boolean entries stay unflagged', () => {
    const back = parseHistoryJson(serializeHistoryJson(history))
    expect(back.find((m) => m.id === 'r1')?.localOnly).toBe(true)
    expect(back.find((m) => m.id === 'r2')?.localOnly).toBeUndefined()
    const odd = parseHistoryJson(JSON.stringify([{ id: 'x', role: 'ordis', content: 'c', createdAt: 1, localOnly: 'yes' }]))
    expect(odd[0].localOnly).toBeUndefined()
  })

  it('turnUsedLocalFiles: only file tools that actually ran count', () => {
    const names = FILE_TOOL_NAMES
    expect(turnUsedLocalFiles([{ name: 'read_text_file', decision: 'allowed-read' }], names)).toBe(true)
    expect(turnUsedLocalFiles([{ name: 'search_files', decision: 'confirmed' }], names)).toBe(true)
    expect(turnUsedLocalFiles([{ name: 'list_timers', decision: 'allowed-read' }], names)).toBe(false)
    expect(turnUsedLocalFiles([{ name: 'read_text_file', decision: 'denied-bad-args' }], names)).toBe(false)
    expect(turnUsedLocalFiles([], names)).toBe(false)
  })

  it('FILE_TOOL_NAMES matches what createFileTools actually builds (no drift)', () => {
    const d = mkdtempSync(join(tmpdir(), 'ordis-root-'))
    try {
      mkdirSync(join(d, 'sub'))
      expect(createFileTools({ roots: [join(d, 'sub')] }).map((t) => t.name).sort()).toEqual([...FILE_TOOL_NAMES].sort())
    } finally {
      rmSync(d, { recursive: true, force: true })
    }
  })

  // Wire level: a real HTTP mock on 127.0.0.1 records the JSON body each tier receives. No external egress.
  let server: Server | null = null
  const stop = async (): Promise<void> => {
    const s = server
    server = null
    if (!s) return
    s.closeAllConnections()
    await new Promise<void>((r) => s.close(() => r()))
  }
  afterEach(stop)
  async function mock(): Promise<{ baseUrl: string; bodies: string[] }> {
    const bodies: string[] = []
    const s = createServer((req, res) => {
      let raw = ''
      req.on('data', (d) => (raw += d))
      req.on('end', () => {
        if (req.url?.endsWith('/models')) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ data: [{ id: 'm' }] }))
          return
        }
        bodies.push(raw)
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        const frame = JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] })
        res.end('data: ' + frame + '\n\ndata: [DONE]\n\n')
      })
    })
    server = s
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
    return { baseUrl: 'http://127.0.0.1:' + String((s.address() as { port: number }).port) + '/v1', bodies }
  }
  type Chain = Omit<ChainOptions, 'messages' | 'stream'>
  const harbor = (baseUrl: string): Chain => ({
    local: { enabled: false, backend: 'llamacpp', baseUrl: '', model: '' },
    harbor: { apiBaseUrl: baseUrl, apiKey: 'sk-test', model: 'm' },
    temperature: 0.5
  })
  const local = (baseUrl: string): Chain => ({
    local: { enabled: true, backend: 'llamacpp', baseUrl, model: '' },
    harbor: { apiBaseUrl: 'https://api.x.ai/v1', apiKey: '', model: 'm' },
    temperature: 0.5
  })

  it('plain chat path: the Harbor request body omits the local-only turn; the local request body keeps it', async () => {
    const msgs = composeMessages(memory, history, 'and the total?')
    const h = await mock()
    for await (const event of streamWithFallback({ ...harbor(h.baseUrl), messages: msgs })) void event
    expect(h.bodies.length).toBe(1)
    expect(h.bodies[0]).not.toContain(SECRET)
    expect(h.bodies[0]).toContain('At your service.')
    expect(h.bodies[0]).not.toContain('localOnly')
    await stop()
    const l = await mock()
    for await (const event of streamWithFallback({ ...local(l.baseUrl), messages: msgs })) void event
    expect(l.bodies.length).toBe(1)
    expect(l.bodies[0]).toContain(SECRET)
  })

  it('agent path (runAgentTurn): the Harbor request body omits the local-only turn', async () => {
    const msgs = composeMessages(memory, history, 'and the total?')
    const h = await mock()
    await runAgentTurn({
      chain: harbor(h.baseUrl),
      messages: msgs,
      buildRegistry: (provider) => buildToolRegistry({ snapshot: () => [], now: () => 0, provider }),
      onText: () => undefined
    })
    expect(h.bodies.length).toBe(1)
    expect(h.bodies[0]).not.toContain(SECRET)
    expect(h.bodies[0]).toContain('At your service.')
  })

  it('index.ts: the reply is stored localOnly when a file tool ran this turn', () => {
    expect(main).toContain('if (turnUsedLocalFiles(toolRecords, FILE_TOOL_NAMES)) reply.localOnly = true')
    // toolRecords is filled by toolRecordSink (tested in toolRecordSink: records every run).
    expect(main).toContain('toolRecordSink(audit, toolRecords, () => tier')
  })
})
