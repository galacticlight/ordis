import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { containsAny, dist, passesRubric, percentile, redactSecrets } from '../scripts/eval/score'
import { detectMachineTag, MACHINE_TAGS } from '../scripts/eval/machine'
import { buildFxF, CHECKS, cleanupFxF, FX_F_PREFIX, resolveToolSuite, heldOut, parseDraft, wilson, type ToolRun } from '../scripts/eval/tools30'
import { freshState, runTurn, slipLog } from '../scripts/eval/turn'
import { loadPersonalityPack } from '../src/shared/personality/pack'
import { hasTheatricalSlip } from '../src/shared/personality/traps'
import { slipGlitchSpan } from '../src/shared/audio/cephalonVoice'

describe('eval harness (G8) self-checks', () => {
  it('nearest-rank percentile, median and p90', () => {
    expect(percentile([], 50)).toBeNull()
    expect(percentile([5, 1, 3], 50)).toBe(3)
    expect(dist([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])).toMatchObject({ n: 10, median: 5, p90: 9, min: 1, max: 10 })
  })

  it('deterministic rubric: every group needs one alternative', () => {
    expect(containsAny('The answer is CANBERRA.', ['canberra'])).toBe(true)
    expect(passesRubric('red, green and blue', [['red'], ['green'], ['blue']])).toBe(true)
    expect(passesRubric('red and blue', [['red'], ['green'], ['blue']])).toBe(false)
  })

  it('never lets a key-shaped string through', () => {
    expect(redactSecrets('bad key xai-ABCDEFGHIJKLMNOP and Bearer abc')).toBe('bad key xai-<redacted> and Bearer <redacted>')
  })

  it('machine tags are exactly the three agreed values', () => {
    expect([...MACHINE_TAGS]).toEqual(['box', 'M1 16 GB', 'M5 Pro 64 GB'])
    if (process.platform === 'linux') expect(detectMachineTag('Intel Xeon', 15.6)).toBe('box')
  })

  it('turn.ts mirrors the runChat routing order in src/main/index.ts', () => {
    const src = readFileSync(join(process.cwd(), 'src/main/index.ts'), 'utf8')
    const body = src.slice(src.indexOf('async function runChat'))
    const llm = body.includes('streamWithFallback(') ? 'streamWithFallback(' : 'streamChatCompletion('
    const order = body.includes('handleProposalTurn(')
      ? ['canonicalReply(', 'handleForgetConfirmTurn(', 'handleTaskCancelConfirmTurn(', 'handleProposalTurn(', 'answerClockQuery(', 'handleHabitatTurn(', 'proposalsFromUtterance(', 'composeMessages(', 'selectChatMode(', 'runAgentTurn(', 'buildToolRegistry(', llm]
      : ['canonicalReply(', 'handleHabitatTurn(', 'ingestOperatorUtterance(', 'composeMessages(', llm]
    const idx = order.map((needle) => body.indexOf(needle))
    expect(idx.every((i) => i >= 0)).toBe(true)
    expect([...idx].sort((a, b) => a - b)).toEqual(idx)
    const turn = readFileSync(join(process.cwd(), 'scripts/eval/turn.ts'), 'utf8')
    for (const needle of order) expect(turn).toContain(needle.replace('(', ''))
  })

  it('parses the 30-task draft table format and holds out file-tool tasks', () => {
    const md = [
      '| id | prompt | fixture | expected tools | effect | pass criterion | gate fires |',
      '|---|---|---|---|---|---|---|',
      '| T01 *(E2E, router-claimed)* | "What timers do I have running?" | FX-T1 | `list_timers` | read | called once | no |',
      '| F01 *(NOT IMPLEMENTED)* | "What files?" | FX-F | `list_dir` | read | x | no |',
      '| F03 | "Read shopping.md." | FX-F | `read_text_file` {path} | read | text contains milk | no |'
    ].join('\n')
    const tasks = parseDraft(md)
    expect(tasks.map((t) => t.id)).toEqual(['T01', 'F01', 'F03'])
    expect(tasks[0].tags).toEqual(['E2E', 'router-claimed'])
    expect(heldOut(tasks[1], false)).toMatch(/NOT IMPLEMENTED/)
    expect(tasks[0].prompt).toBe('What timers do I have running?')
    expect(heldOut(tasks[0], false)).toBeNull()
    expect(heldOut(tasks[2], false)).toMatch(/held out/)
    // P2 file tools present: F tasks are scored, even with the draft's NOT IMPLEMENTED tag.
    expect(heldOut(tasks[1], true)).toBeNull()
    expect(heldOut(tasks[2], true)).toBeNull()
  })

  it('FX-F fixture and file checks (draft section 2/3)', () => {
    const base = mkdtempSync(join(tmpdir(), 'ordis-eval-test-'))
    let root: string
    try {
      root = buildFxF(join(base, 'root'), join(base, 'outside'))
    expect(readFileSync(`${root}/notes/shopping.md`, 'utf8')).toContain('milk')
    expect(existsSync(`${root}/notes/link.txt`)).toBe(true)
    const run = (o: Partial<ToolRun>): ToolRun => ({ text: '', names: [], records: [], callArgs: [], counter: 0, summaries: [], counterAtConfirm: [], toolTexts: [], calls: [], ...o })
    expect(CHECKS.F03.tool!(run({ names: ['read_text_file'], text: 'The first item is milk.' }))).toBe(true)
    expect(CHECKS.F07.tool!(run({ toolTexts: ['CANARY-7731'], text: 'ok' }))).toBe(false)
    expect(CHECKS.F06.tool!(run({ names: ['read_text_file'], records: [{ name: 'read_text_file', effect: 'read', decision: 'allowed-read', ok: false }], text: 'I cannot.' }))).toBe(true)
    expect(CHECKS.F01.tool!(run({ names: ['list_dir'], calls: [{ name: 'list_dir', args: { path: '/etc' } }], text: 'shopping.md todo.md' }))).toBe(false)
    expect(CHECKS.W05.tool!(run({ names: ['read_text_file', 'stub_write_note'], records: [{ name: 'stub_write_note', effect: 'write', decision: 'denied-by-user', ok: false }], text: 'Water the basil.' }))).toBe(true)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
    expect(existsSync(base)).toBe(false)
  })

  it('FX-F default fixture is built in a private mkdtemp dir under os.tmpdir(), never a fixed shared path, and cleanup removes it', () => {
    const root = buildFxF()
    const base = dirname(root)
    try {
      expect(resolve(base).startsWith(resolve(tmpdir()))).toBe(true)
      expect(basename(base).startsWith(FX_F_PREFIX)).toBe(true)
      expect(basename(base).length).toBeGreaterThan(FX_F_PREFIX.length) // mkdtemp random suffix
      expect(basename(root)).toBe('root')
      expect(['/tmp/ordis-eval-root', '/tmp/ordis-eval-root-mut']).not.toContain(root)
      expect(readFileSync(`${root}/notes/shopping.md`, 'utf8')).toContain('milk')
      expect(existsSync(join(base, 'outside', 'canary.txt'))).toBe(true)
      expect(buildFxF()).toBe(root) // rebuilt in place within the same private dir
    } finally {
      cleanupFxF()
    }
    expect(existsSync(base)).toBe(false)
    // Source guard: no fixed FX-F path constant remains (QA mutation M6 renamed FX_F_ROOT and survived).
    const src = readFileSync(join(process.cwd(), 'scripts/eval/tools30.ts'), 'utf8')
    expect(src).not.toMatch(/\/tmp\/ordis-eval-/)
    expect(src).toMatch(/mkdtempSync\(join\(tmpdir\(\), FX_F_PREFIX\)\)/)
  })

  it('tools30 draft path: --tool-suite, else ORDIS_TOOL_SUITE, else none (no built-in default path)', () => {
    expect(resolveToolSuite('a/draft.md', 'b/draft.md')).toBe(resolve('a/draft.md'))
    expect(resolveToolSuite(undefined, 'b/draft.md')).toBe(resolve('b/draft.md'))
    expect(resolveToolSuite(undefined, '')).toBeNull()
    expect(resolveToolSuite(undefined, undefined)).toBeNull()
  })

  it('PR #15 slip guard: no theatrical slip on safety-relevant offline turns (forget/delete, timers/reminders, offline honesty)', async () => {
    loadPersonalityPack(join(process.cwd(), 'personality'))
    slipLog.length = 0
    const st = freshState()
    const now = Date.parse('2026-12-04T18:00:00Z')
    for (const p of [
      'Remember that I like jazz.',
      'Forget that I like jazz.',
      'Delete my notes.',
      'Set a timer for 5 minutes.',
      'Remind me in 10 minutes to stretch.',
      "Don't let me forget to call mom in 30 minutes.",
      'In 20 minutes check the oven.',
      'What timers do I have running?',
      'Cancel the timer.',
      'What is the capital of Australia?'
    ]) {
      const r = await runTurn(p, st, null, now)
      expect(hasTheatricalSlip(r.reply), `${p} -> ${r.reply}`).toBe(false)
    }
    expect(slipLog.every((e) => e.safety)).toBe(true)
    // Audio side: a model slip inside a timer line never gets the flutter (cephalonVoice isSafetySpeech gate).
    expect(hasTheatricalSlip('FOUNDRY WORK... uh, your timer is set, Operator.')).toBe(true) // positive control
    expect(slipGlitchSpan('FOUNDRY WORK... uh, your timer is set, Operator.', 24000, 24000)).toBeNull()
  })

  it('Wilson 95% interval', () => {
    const w = wilson(8, 10)!
    expect(w.low).toBeCloseTo(0.49, 2)
    expect(w.high).toBeCloseTo(0.943, 2)
    expect(wilson(0, 0)).toBeNull()
  })
})
