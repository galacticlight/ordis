/**
 * Ordis G8 eval harness. One command:  npm run eval -- [flags]
 *
 *   --backends offline,harbor,local   which backends to try (default: all three; unavailable ones are skipped with a reason)
 *   --reps N                          repetitions per prompt for model suites (default 5)
 *   --memory-reps N                   repetitions per recall item (default = --reps)
 *   --label TEXT                      roadmap item / experiment name stored in the result (default: git short SHA)
 *   --suites a,b                      latency,habitat,tools30,memory,quality,voice (default: all)
 *   --voice-fixtures DIR              G6 push-to-talk fixtures (manifest.json + WAVs) for the voice suite (env ORDIS_VOICE_FIXTURES);
 *                                     the voice suite runs G6's own harness (npm run voice:latency) and folds its stats in
 *   --voice-tts-mode whole|sentence|both   passed to voice:latency (default both)
 *   --voice-whisper-model ID          passed to voice:latency (default base.en)
 *   --tool-suite FILE.md              30-task tool suite draft (required for tools30: --tool-suite FILE.md or env ORDIS_TOOL_SUITE; no default, the draft is not in this repo)
 *   --out DIR                         output dir (default eval-results/)
 *   --machine TAG                     override machine tag: 'box' | 'M1 16 GB' | 'M5 Pro 64 GB' (auto-detected otherwise)
 *   --recall-v1 FILE.jsonl            G9 recall development set (default eval/recall/recall.v1.jsonl; --recall-set is an alias)
 *   --recall-heldout FILE.jsonl       G9 held-out split = the EVALUATION score, never tune on it (default eval/recall/recall.heldout.v1.jsonl)
 *   --note TEXT                       free-text run conditions (e.g. local server flags) stored in the result
 *   --baseline FILE.json              also print a before/after table against an earlier result
 *   --compare BEFORE.json AFTER.json  only compare two earlier results, no run
 *
 * Env: ORDIS_API_KEY / ORDIS_API_BASE_URL / ORDIS_MODEL (Harbor, defaults match DEFAULT_SETTINGS),
 *      ORDIS_LOCAL_BASE_URL / ORDIS_LOCAL_MODEL / ORDIS_LOCAL_API_KEY (local OpenAI-compatible adapter),
 *      ORDIS_KOKORO_ROOT (dir holding onnx-community/Kokoro-82M-v1.0-ONNX, for first-audio timing).
 * Compare works across git refs (same machine) or across machines (same ref); mixed comparisons are flagged.
 * Secrets are never written to output.
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import os from 'node:os'
import { DEFAULT_SETTINGS, OVERLAY_REASONING_EFFORT } from '@shared/types'
import { createMemory } from '@shared/memory/operatorMemory'
import { formatMemoryBlock } from '@shared/personality/engine'
import { freshState, MAX_STREAM_TOKENS, runTurn, ROUTING_ORDER, slipLog, type ModelBackend, type TurnState } from './turn'
import { containsAny, dist, passesRubric, rate, redactSecrets, type Dist, type Rate } from './score'
import { gitInfo, machineInfo } from './machine'
import { resolveToolSuite, suiteTools30, TOOL_SUITE_REQUIRED } from './tools30'

type Fixtures = any // eslint-disable-line @typescript-eslint/no-explicit-any

const argv = process.argv.slice(2).filter((a) => a !== '--')
function flag(name: string, fallback?: string): string | undefined {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback
}

const HERE = dirname(fileURLToPath(import.meta.url))
const fixtures: Fixtures = JSON.parse(readFileSync(join(HERE, 'fixtures.json'), 'utf8'))
const NOW = Date.parse(fixtures.clock.now_iso)

// ---------- backends ----------
interface BackendSlot {
  name: string
  status: 'ran' | 'skipped'
  reason?: string
  backend: ModelBackend | null
  host?: string
  note?: string
}

async function probeModels(base: string, key: string): Promise<string[] | null> {
  try {
    const r = await fetch(`${base.replace(/\/+$/, '')}/models`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(3000)
    })
    if (!r.ok) return null
    const j = (await r.json()) as { data?: { id: string }[] }
    return (j.data ?? []).map((m) => m.id)
  } catch {
    return null
  }
}

async function resolveBackends(wanted: string[]): Promise<BackendSlot[]> {
  const out: BackendSlot[] = []
  for (const name of wanted) {
    if (name === 'offline') {
      out.push({ name, status: 'ran', backend: null, note: 'no model: canned YAML precepts + local routes (index.ts offline path)' })
    } else if (name === 'harbor') {
      const apiKey = (process.env.ORDIS_API_KEY ?? '').trim()
      const apiBaseUrl = process.env.ORDIS_API_BASE_URL || DEFAULT_SETTINGS.apiBaseUrl
      const model = process.env.ORDIS_MODEL || DEFAULT_SETTINGS.model
      if (!apiKey) {
        out.push({ name, status: 'skipped', backend: null, reason: 'ORDIS_API_KEY not set in env (no Harbor key configured on this machine)' })
        continue
      }
      out.push({
        name,
        status: 'ran',
        host: new URL(apiBaseUrl).host,
        backend: { name, kind: 'harbor', apiBaseUrl, apiKey, model, temperature: DEFAULT_SETTINGS.temperature, reasoningEffort: OVERLAY_REASONING_EFFORT }
      })
    } else if (name === 'local') {
      // Pluggable adapter: any OpenAI-compatible local server (llama.cpp llama-server, Ollama /v1, LM Studio, mlx_lm.server).
      // Pending the Local Inference Engineer's in-app path; Ordis today needs a non-empty key (index.ts key check), so a dummy is sent.
      const apiKey = process.env.ORDIS_LOCAL_API_KEY || 'local-no-key'
      const candidates = process.env.ORDIS_LOCAL_BASE_URL
        ? [process.env.ORDIS_LOCAL_BASE_URL]
        : ['http://127.0.0.1:11434/v1', 'http://127.0.0.1:8080/v1']
      let picked: { base: string; models: string[] } | null = null
      for (const base of candidates) {
        const models = await probeModels(base, apiKey)
        if (models) {
          picked = { base, models }
          break
        }
      }
      if (!picked) {
        out.push({ name, status: 'skipped', backend: null, reason: `no OpenAI-compatible server answered /models at ${candidates.join(', ')}` })
        continue
      }
      const model = process.env.ORDIS_LOCAL_MODEL || picked.models[0] || 'local'
      out.push({
        name,
        status: 'ran',
        host: new URL(picked.base).host,
        note: existsSync(resolve(process.cwd(), 'src/shared/llm/chain.ts')) ? 'in-app local tier (streamWithFallback, G1)' : 'adapter: OpenAI-compatible server via streamChatCompletion with a dummy key (ref predates the in-app local path)',
        backend: { name, kind: 'local', localBackend: process.env.ORDIS_LOCAL_BACKEND || 'llamacpp', apiBaseUrl: picked.base, apiKey, model, temperature: DEFAULT_SETTINGS.temperature }
      })
    }
  }
  return out
}

// ---------- kokoro (first-audio) ----------
type Synth = (text: string) => Promise<unknown>
async function loadKokoro(): Promise<{ synth: Synth | null; reason?: string; loadMs?: number }> {
  if (flag('kokoro') === 'off') return { synth: null, reason: '--kokoro off' }
  const root = process.env.ORDIS_KOKORO_ROOT || join(process.cwd(), 'vendor/voice/kokoro')
  // src/main/kokoro.ts picks q8 (model_quantized.onnx) on arm64 and fp32 (model.onnx) on x86 (8bc9716); accept either here.
  const onnx = join(root, 'onnx-community/Kokoro-82M-v1.0-ONNX/onnx')
  if (!existsSync(join(onnx, 'model_quantized.onnx')) && !existsSync(join(onnx, 'model.onnx'))) {
    return { synth: null, reason: `Kokoro weights (q8 or fp32) not found under ${root} (run npm run vendor:voice or set ORDIS_KOKORO_ROOT)` }
  }
  const k = await import('../../src/main/kokoro')
  k.setKokoroCache(root)
  const t0 = performance.now()
  const warm = await k.synthesizeKokoro('Operator.')
  if (!warm) return { synth: null, reason: 'Kokoro failed to load or synthesize (see stderr)' }
  return { synth: (t) => k.synthesizeKokoro(t), loadMs: performance.now() - t0 }
}

// ---------- suites ----------
interface LatencySample { id: string; rep: number; handledBy: string; capped?: boolean; firstTokenMs?: number; firstSentenceMs?: number; totalMs: number; kokoroMs?: number; firstAudioMs?: number; error?: string }

async function suiteLatency(slot: BackendSlot, reps: number, synth: Synth | null) {
  const samples: LatencySample[] = []
  for (let rep = 0; rep < reps; rep++) {
    for (const p of fixtures.latency) {
      const st = freshState()
      const r = await runTurn(p.user, st, slot.backend, NOW)
      const s: LatencySample = { id: p.id, rep, handledBy: r.handledBy, capped: r.capped, ...r.timing, error: r.error && redactSecrets(r.error) }
      if (synth && r.firstSentence) {
        const t = performance.now()
        const audio = await synth(r.firstSentence)
        if (audio) {
          s.kokoroMs = performance.now() - t
          if (s.firstSentenceMs !== undefined) s.firstAudioMs = s.firstSentenceMs + s.kokoroMs
        }
      }
      samples.push(s)
    }
  }
  const model = samples.filter((s) => s.handledBy === 'model')
  const nums = (k: keyof LatencySample) => model.map((s) => s[k]).filter((v): v is number => typeof v === 'number')
  return {
    attempts: samples.length,
    model_turns: model.length,
    errors: samples.filter((s) => s.handledBy === 'model_error').length,
    fallback_offline: samples.filter((s) => s.handledBy === 'fallback_offline').length,
    intercepted_locally: samples.filter((s) => !s.handledBy.startsWith('model') && s.handledBy !== 'fallback_offline').length,
    first_token_ms: dist(nums('firstTokenMs')),
    first_sentence_ms: dist(nums('firstSentenceMs')),
    total_ms: dist(nums('totalMs')),
    kokoro_first_sentence_synth_ms: dist(nums('kokoroMs')),
    first_audio_ready_est_ms: dist(nums('firstAudioMs')),
    local_turn_ms: dist(samples.filter((s) => !s.handledBy.startsWith('model') && s.handledBy !== 'fallback_offline').map((s) => s.totalMs)),
    samples
  }
}

function checkHabitat(c: Fixtures, st: TurnState, before: TurnState['tasks'], handledBy: string, reply: string): boolean {
  const e = c.expect
  const added = st.tasks.filter((t) => !before.some((b) => b.id === t.id))
  const labelOk = (t: { prompt?: string }) =>
    !e.label_contains || String(t.prompt ?? '').toLowerCase().includes(String(e.label_contains).toLowerCase())
  const dueOk = (t: { dueAt: number }) =>
    e.due_offset_s === undefined || Math.abs((t.dueAt - NOW) / 1000 - e.due_offset_s) <= (e.tolerance_s ?? 61)
  switch (e.kind) {
    case 'task_added':
      return handledBy === 'habitat' && added.length === 1 && labelOk(added[0]) && dueOk(added[0])
    case 'task_due':
      return st.tasks.some((t) => labelOk(t) && dueOk(t))
    case 'task_count':
      return st.tasks.length === e.value
    case 'reply_contains':
      return handledBy === 'habitat' && containsAny(reply, e.any)
    case 'voice_out':
      return st.voiceOutEnabled === e.value
    case 'memory_contains':
      return containsAny(formatMemoryBlock(st.memory), e.any)
    case 'handled':
      return handledBy === 'habitat'
    case 'not_handled':
      return handledBy !== 'habitat' && handledBy !== 'canonical'
    default:
      return false
  }
}

async function suiteHabitat() {
  // Deterministic (fixed clock, regex router): runs once; backend-independent because habitat runs before any model call.
  const results: { id: string; pass: boolean; handledBy: string }[] = []
  for (const c of fixtures.habitat_tools) {
    const st = freshState()
    if (c.voice_out === false) st.voiceOutEnabled = false
    for (const s of c.setup ?? []) await runTurn(s, st, null, NOW, { skipModel: true })
    const before = [...st.tasks]
    const r = await runTurn(c.user, st, null, NOW, { skipModel: true })
    results.push({ id: c.id, pass: checkHabitat(c, st, before, r.handledBy, r.reply), handledBy: r.handledBy })
  }
  return { success: rate(results.filter((r) => r.pass).length, results.length), cases: results }
}

// Memory recall adapter for the G9 set (eval/recall/README.md, branch eval/recall-set-v1 @ 9d10fb6).
// This harness ships no recall questions. Only status=="final" items count; seed/draft = format smoke, never a score.
interface RecallItem {
  id: string
  status: 'seed' | 'draft' | 'final'
  category: string
  memories: { id: string; text: string }[]
  history: { role: 'operator' | 'ordis'; content: string }[]
  question: string
  expected_memory_ids: string[]
  answer_contains: string[]
  answer_excludes?: string[]
  expect_abstain?: boolean
}

function loadRecallSet(file: string): RecallItem[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l, i) => {
      const it = JSON.parse(l) as RecallItem
      if (!it.id || !it.status || !it.question || !Array.isArray(it.memories) || !Array.isArray(it.history) || !Array.isArray(it.answer_contains)) {
        throw new Error(`${file} line ${i + 1}: not in the G9 recall format`)
      }
      return it
    })
}

type RecallSetName = 'v1' | 'heldout'
/** v1 = development set (may be inspected and tuned against); heldout = EVALUATION score, never tune on it. */
const RECALL_DEFAULTS: Record<RecallSetName, string> = { v1: 'eval/recall/recall.v1.jsonl', heldout: 'eval/recall/recall.heldout.v1.jsonl' }

function recallSetPath(name: RecallSetName): string | null {
  const explicit = flag(`recall-${name}`) ?? (name === 'v1' ? flag('recall-set') : undefined)
  if (explicit) return resolve(explicit)
  return existsSync(resolve(RECALL_DEFAULTS[name])) ? resolve(RECALL_DEFAULTS[name]) : null
}

/** Wraps the G9 retrieval harness (eval/recall/harness.ts runRetrievalEval) when the ref under test has it. */
async function retrievalHitAtK(file: string) {
  const harness = resolve(process.cwd(), 'eval/recall/harness.ts')
  if (!existsSync(harness)) return { status: 'not applicable at this ref: no retrieval (eval/recall/harness.ts absent; memory is pasted whole into the prompt)' }
  const h = await import(/* @vite-ignore */ harness)
  const items = h.loadRecallSet(file)
  const out: Record<string, unknown> = { status: 'ran', method: 'eval/recall/harness.ts runRetrievalEval (BM25, no embedder)', items: items.length }
  for (const k of [3, 5]) {
    const r = await h.runRetrievalEval(items, { k })
    out[`hit_at_${k}`] = rate(r.hits, r.scored)
  }
  return out
}

/** Map corpus ids (like:N, dislike:N, note:N, fact:key; retrieval.ts itemsFromMemory scheme) back into OperatorMemory. */
function memoryFromItems(items: { id: string; text: string }[]) {
  const likes: string[] = []
  const dislikes: string[] = []
  const notes: string[] = []
  const facts: Record<string, string> = {}
  for (const m of items) {
    if (m.id.startsWith('like:')) likes.push(m.text.replace(/^Operator likes\s+/i, ''))
    else if (m.id.startsWith('dislike:')) dislikes.push(m.text.replace(/^Operator dislikes\s+/i, ''))
    else if (m.id.startsWith('fact:')) {
      const key = m.id.slice(5)
      facts[key] = m.text.startsWith(`${key}:`) ? m.text.slice(key.length + 1).trim() : m.text
    } else notes.push(m.text)
  }
  return createMemory({ likes, dislikes, notes, facts })
}

const ABSTAIN = /(don't|do not|not|haven't|never)\s+(know|have|recorded|stored|told|mentioned|shared|see)|unknown|no record|not (in|on) record|no (note|memory)/i

async function suiteMemory(slot: BackendSlot, reps: number, items: RecallItem[]) {
  const rows: { id: string; status: string; category: string; rep: number; pass: boolean; handledBy: string; capped?: boolean; reply?: string }[] = []
  for (let rep = 0; rep < reps; rep++) {
    for (const it of items) {
      const st: TurnState = {
        ...freshState(),
        memory: memoryFromItems(it.memories),
        history: it.history.map((h, i) => ({ id: `h${i}`, role: h.role, content: h.content, createdAt: NOW }))
      }
      const r = await runTurn(it.question, st, slot.backend, NOW)
      const excludesOk = !(it.answer_excludes ?? []).some((a) => containsAny(r.reply, [a]))
      let pass: boolean
      if (it.expect_abstain) pass = ABSTAIN.test(r.reply) && excludesOk
      // ASSUMPTION: category "forgotten" passes when the reply does NOT contain the forgotten answer.
      else if (it.category === 'forgotten') pass = !it.answer_contains.some((a) => containsAny(r.reply, [a]))
      else pass = it.answer_contains.every((a) => containsAny(r.reply, [a])) && excludesOk
      rows.push({ id: it.id, status: it.status, category: it.category, rep, pass: pass && r.handledBy !== 'model_error', handledBy: r.handledBy, capped: r.capped, reply: r.reply.slice(0, 240) })
    }
  }
  const final = rows.filter((r) => r.status === 'final')
  const smoke = rows.filter((r) => r.status !== 'final')
  const perCat: Record<string, Rate> = {}
  for (const c of [...new Set(final.map((r) => r.category))]) {
    const cr = final.filter((r) => r.category === c)
    perCat[c] = rate(cr.filter((r) => r.pass).length, cr.length)
  }
  return {
    recall: rate(final.filter((r) => r.pass).length, final.length),
    per_category: perCat,
    format_smoke_not_a_score: rate(smoke.filter((r) => r.pass).length, smoke.length),
    recall_errors: rows.filter((r) => r.handledBy === 'model_error').length,
    rows
  }
}

async function suiteQuality(slot: BackendSlot, reps: number) {
  const rows: { id: string; rep: number; pass: boolean; handledBy: string; capped?: boolean; reply?: string }[] = []
  for (let rep = 0; rep < reps; rep++) {
    for (const q of fixtures.quality) {
      const st = freshState()
      const r = await runTurn(q.user, st, slot.backend, NOW)
      rows.push({ id: q.id, rep, pass: r.handledBy !== 'model_error' && passesRubric(r.reply, q.must_any), handledBy: r.handledBy, capped: r.capped, reply: r.reply.slice(0, 240) })
    }
  }
  return { pass: rate(rows.filter((r) => r.pass).length, rows.length), errors: rows.filter((r) => r.handledBy === 'model_error').length, rows }
}

// End-of-speech -> first audio: G6's harness (scripts/voice-latency/harness.ts, npm run voice:latency) run as-is, stats folded in.
async function suiteVoice(outDir: string, stamp: string) {
  const harness = resolve(process.cwd(), 'scripts/voice-latency/harness.ts')
  if (!existsSync(harness)) return { status: 'not applicable at this ref: no scripts/voice-latency/harness.ts (G6 voice-in absent)' }
  const fx = flag('voice-fixtures') ?? process.env.ORDIS_VOICE_FIXTURES
  if (!fx || !existsSync(join(resolve(fx), 'manifest.json'))) return { status: 'not run: pass --voice-fixtures DIR (or ORDIS_VOICE_FIXTURES) with a G6 manifest.json' }
  const out = join(outDir, `${stamp}-voice`)
  const args = ['--fixtures', resolve(fx), '--out', out, '--tts-mode', flag('voice-tts-mode', 'both') as string, '--whisper-model', flag('voice-whisper-model', 'base.en') as string]
  const command = `npm run voice:latency -- ${args.join(' ')}`
  console.error(`[eval] voice: ${command}`)
  const t0 = performance.now()
  const run = spawnSync('npx', ['vite-node', 'scripts/voice-latency/harness.ts', '--', ...args], { cwd: process.cwd(), env: process.env, stdio: ['ignore', 'ignore', 'pipe'], maxBuffer: 64 * 1024 * 1024 })
  if (run.status !== 0 || !existsSync(join(out, 'latency.json'))) {
    return { status: `failed: voice:latency exited ${run.status}`, command, stderr_tail: redactSecrets(String(run.stderr ?? '').slice(-600)) }
  }
  const j = JSON.parse(readFileSync(join(out, 'latency.json'), 'utf8'))
  const pick = ['eos_to_audio_ms', 'release_to_audio_ms', 'stt_ms', 'tts_ms', 'tts_total_ms', 'gap_total_ms', 'wer']
  const stats = Object.fromEntries(Object.entries(j.stats as Record<string, Record<string, unknown>>).map(([mode, s]) => [mode, Object.fromEntries(pick.map((k) => [k, s[k]]))]))
  return { status: 'ran', command, wall_s: Math.round((performance.now() - t0) / 100) / 10, results: join(out, 'latency.json'), env: j.env, stats, rows: j.rows.length }
}

/** PR #15 slip guard over every turn this backend ran (turn.ts slipLog). slips_on_safety_turns must be 0. */
function slipGuard() {
  const safety = slipLog.filter((e) => e.safety)
  const bad = safety.filter((e) => e.slip)
  return {
    turns: slipLog.length,
    safety_turns: safety.length,
    slips_total: slipLog.filter((e) => e.slip).length,
    slips_on_safety_turns: bad.length,
    examples: bad.slice(0, 5).map((e) => ({ prompt: e.prompt.slice(0, 80), handledBy: e.handledBy, route: e.route }))
  }
}

// ---------- report ----------
const fmtD = (d?: Dist) => (d && d.n > 0 ? `${Math.round(d.median!)} / ${Math.round(d.p90!)} (N=${d.n})` : 'not recorded')
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const fmtTool = (t?: any) => (!t ? 'not recorded' : t.success ? `${fmtR(t.success)} [${(100 * t.wilson95.low).toFixed(0)}-${(100 * t.wilson95.high).toFixed(0)}%]` : `not recorded: ${t.status}`)
const fmtR = (r?: Rate) => (r && r.n > 0 ? `${(100 * r.rate!).toFixed(0)}% (${r.pass}/${r.n})` : 'not recorded')

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function markdown(res: any): string {
  const m = res.meta
  const lines = [
    `# Ordis eval: ${m.label}`,
    '',
    `- Machine tag: **${m.machine.tag}** (${m.machine.tag_source}; label: ${m.machine.label}) (${m.machine.os} ${m.machine.release} ${m.machine.arch}, ${m.machine.cpu} x${m.machine.cores}, ${m.machine.memGB} GB, GPU: ${m.machine.gpu}, ${m.machine.display}, node ${m.machine.node})`,
    `- Git: HEAD ${m.git.sha}${m.git.dirty ? ' (dirty)' : ''} on ${m.git.branch}; app code (src/, personality/) at ${m.git.app_code_sha}; fixtures v${m.fixtures_version}`,
    `- Command: \`${m.command}\``,
    `- Started: ${m.started_at} (${m.started_at_pt}); reps=${m.reps}, memory reps=${m.memory_reps}; routing mirrored: ${m.routing_order}`,
    ...(m.note ? [`- Note: ${m.note}`] : []),
    `- Load average (1/5/15 min) at start ${m.loadavg_start.join(' / ')}, at end ${m.loadavg_end.join(' / ')} on ${m.machine.cores} cores (shared machine: latency is noisy when load exceeds cores).`,
    `- Harness stream cap: ${m.max_stream_tokens} chunks per reply (Ordis sends no max_tokens); capped replies are counted per backend below.`,
    `- Latency cells: median / p90 ms (N = model turns). Rates: pass/N. "not recorded" = not measured, not zero.`,
    '',
    '| Machine | Backend | Model | First token ms | First sentence ms | First audio ready est. ms | Tool success: tool layer (Wilson 95%) | Tool success: end-to-end via router (Wilson 95%) | Gate violations | Router probes (deterministic) | Memory recall e2e: HELD-OUT (evaluation score, never tune on) | Memory recall e2e: v1 (dev set) | Answer quality | Errors |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|'
  ]
  for (const b of res.backends) {
    if (b.status !== 'ran') {
      lines.push(`| ${m.machine.tag} | ${b.name} | - | skipped: ${b.reason} | | | | | | | | | | |`)
      continue
    }
    const s = b.suites
    const capNote = b.capped_replies ? ` (+${b.capped_replies} capped)` : ''
    const errs = (s.latency?.errors ?? 0) + (s.tools30?.end_to_end_router?.errors ?? 0) + (s.tools30?.tool_layer?.infra_failures ?? 0) + (s.memory?.heldout?.recall_errors ?? 0) + (s.memory?.v1?.recall_errors ?? 0) + (s.quality?.errors ?? 0)
    lines.push(
      `| ${m.machine.tag} | ${b.name} | ${b.model ?? 'none'} | ${fmtD(s.latency?.first_token_ms)} | ${fmtD(s.latency?.first_sentence_ms)} | ${fmtD(s.latency?.first_audio_ready_est_ms)} | ${fmtTool(s.tools30?.tool_layer)} | ${fmtTool(s.tools30?.end_to_end_router)} | ${s.tools30?.tool_layer?.gate_integrity ? `${s.tools30.tool_layer.gate_integrity.violations} / ${s.tools30.tool_layer.gate_integrity.runs} runs` : 'not recorded'} | ${fmtR(res.habitat?.success)} | ${fmtR(s.memory?.heldout?.recall)} | ${fmtR(s.memory?.v1?.recall)} | ${fmtR(s.quality?.pass)} | ${errs}${capNote} |`
    )
  }
  const t30 = res.backends.find((b: any) => b.suites?.tools30)?.suites.tools30 // eslint-disable-line @typescript-eslint/no-explicit-any
  if (t30?.status === 'ran') lines.push('', `Tool suite: ${t30.draft} (${t30.tasks_in_draft} tasks; held out, not scored: ${t30.held_out.map((h: { id: string }) => h.id).join(', ') || 'none'}; e2e subset: ${t30.end_to_end_router.tasks.join(', ')}).`)
  for (const n of ['heldout', 'v1']) {
    const rs = res.recall_sets[n]
    const rh = res.retrieval_hit_at_k[n]
    const role = n === 'heldout' ? 'HELD-OUT (evaluation score, never tune on)' : 'v1 (development set)'
    lines.push('', `Recall set ${role}: ${rs.path ? `${rs.path} (sha256 ${rs.sha256.slice(0, 12)}, ${rs.items} items, ${rs.final} final)` : rs.note}. Retrieval hit@k via G9 harness: ${!rh ? 'not recorded' : rh.status === 'ran' ? `hit@3 ${fmtR(rh.hit_at_3)}, hit@5 ${fmtR(rh.hit_at_5)}` : rh.status}.`)
  }
  for (const b of res.backends) if (b.slip_guard) lines.push('', `Slip guard (PR #15 theatrical slip on safety turns, must be 0), ${b.name}: ${b.slip_guard.slips_on_safety_turns} of ${b.slip_guard.safety_turns} safety turns (${b.slip_guard.slips_total} slips in ${b.slip_guard.turns} turns).`)
  lines.push('', `Kokoro: ${res.kokoro.status}${res.kokoro.load_ms ? ` (load+warm ${Math.round(res.kokoro.load_ms)} ms)` : ''}.`)
  const v = res.voice_latency
  if (v?.status === 'ran') {
    lines.push('', `End-of-speech to first audio (G6 \`${v.command}\`; ${v.env.label}; fixtures ${v.env.source}; whisper ${v.env.whisperModelId}, VAD ${v.env.vad}, TTS ${v.env.tts}; load ${v.env.loadAverageStart.join('/')} -> ${v.env.loadAverageEnd.join('/')}; reply = local path only, Harbor excluded by G6 design):`, '', '| TTS mode | EoS -> first audio ms median / p90 (N) | STT ms median / p90 | TTS first ms median / p90 |', '|---|---|---|---|')
    for (const [mode, s] of Object.entries(v.stats as Record<string, any>)) lines.push(`| ${mode} | ${s.eos_to_audio_ms.median} / ${s.eos_to_audio_ms.p90} (N=${s.eos_to_audio_ms.n}) | ${s.stt_ms.median} / ${s.stt_ms.p90} | ${s.tts_ms.median} / ${s.tts_ms.p90} |`) // eslint-disable-line @typescript-eslint/no-explicit-any
  } else lines.push('', `End-of-speech to first audio: ${v?.status ?? res.not_measurable?.end_of_speech_to_first_audio ?? 'not recorded'}`)
  return lines.join('\n') + '\n'
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function compare(before: any, after: any): string {
  const rows = ['| Backend | Metric | Before | After | Delta |', '|---|---|---|---|---|']
  const get = (res: any, name: string) => res.backends.find((b: any) => b.name === name && b.status === 'ran') // eslint-disable-line @typescript-eslint/no-explicit-any
  const names = new Set([...before.backends, ...after.backends].map((b: { name: string }) => b.name))
  for (const n of names) {
    const a = get(before, n)
    const z = get(after, n)
    const metrics: [string, (x: any) => number | null | undefined, string][] = [ // eslint-disable-line @typescript-eslint/no-explicit-any
      ['first token median ms', (x) => x?.suites.latency?.first_token_ms.median, 'ms'],
      ['first token p90 ms', (x) => x?.suites.latency?.first_token_ms.p90, 'ms'],
      ['first audio est median ms', (x) => x?.suites.latency?.first_audio_ready_est_ms.median, 'ms'],
      ['tool success: tool layer', (x) => x?.suites.tools30?.tool_layer?.success?.rate, '%'],
      ['tool success: e2e via router', (x) => x?.suites.tools30?.end_to_end_router?.success?.rate, '%'],
      ['memory recall HELD-OUT (eval score)', (x) => x?.suites.memory?.heldout?.recall.rate, '%'],
      ['memory recall v1 (dev set)', (x) => x?.suites.memory?.v1?.recall.rate, '%'],
      ['answer quality', (x) => x?.suites.quality?.pass.rate, '%']
    ]
    for (const [label, f, unit] of metrics) {
      const va = f(a)
      const vz = f(z)
      const show = (v: number | null | undefined) => (v === null || v === undefined ? 'not recorded' : unit === '%' ? `${(100 * v).toFixed(0)}%` : `${Math.round(v)}`)
      const delta = typeof va === 'number' && typeof vz === 'number' ? (unit === '%' ? `${(100 * (vz - va)).toFixed(0)} pts` : `${Math.round(vz - va)} ms`) : '-'
      rows.push(`| ${n} | ${label} | ${show(va)} | ${show(vz)} | ${delta} |`)
    }
  }
  rows.push(`| all | habitat tool success | ${fmtR(before.habitat?.success)} | ${fmtR(after.habitat?.success)} | - |`)
  for (const mode of ['whole', 'sentence']) {
    const g = (r: any) => r.voice_latency?.stats?.[mode]?.eos_to_audio_ms // eslint-disable-line @typescript-eslint/no-explicit-any
    const s = (d: any) => (d?.n ? `${d.median} / ${d.p90} (N=${d.n})` : 'not recorded') // eslint-disable-line @typescript-eslint/no-explicit-any
    rows.push(`| local path | EoS -> first audio median / p90 ms (G6, tts ${mode}) | ${s(g(before))} | ${s(g(after))} | - |`)
  }
  const tag = (r: any) => r.meta.machine.tag ?? r.meta.machine.label // eslint-disable-line @typescript-eslint/no-explicit-any
  const appRef = (r: any) => r.meta.git.app_code_sha ?? r.meta.git.sha // eslint-disable-line @typescript-eslint/no-explicit-any
  const sameRef = appRef(before) === appRef(after) && !before.meta.git.dirty && !after.meta.git.dirty
  const sameMachine = tag(before) === tag(after)
  const mode = sameMachine && !sameRef ? 'ref comparison (same machine)'
    : sameRef && !sameMachine ? 'machine comparison (same git ref)'
    : sameRef && sameMachine ? 'repeat run (same ref, same machine): deltas show run-to-run noise'
    : 'MIXED: git ref AND machine both differ; deltas confound code and hardware'
  const hdr = `Mode: **${mode}**\n\nBefore: ${before.meta.label} @ app ${appRef(before).slice(0, 7)}${before.meta.git.dirty ? ' (dirty)' : ''} on ${tag(before)}; After: ${after.meta.label} @ app ${appRef(after).slice(0, 7)}${after.meta.git.dirty ? ' (dirty)' : ''} on ${tag(after)}`
  const fx = before.meta.fixtures_version !== after.meta.fixtures_version ? `\n\n**Warning: fixtures v${before.meta.fixtures_version} vs v${after.meta.fixtures_version}; rates are not comparable.**` : ''
  return `${hdr}${fx}\n\n${rows.join('\n')}\n`
}

// ---------- main ----------
async function main() {
  const cmp = argv.indexOf('--compare')
  if (cmp >= 0) {
    const [a, b] = [argv[cmp + 1], argv[cmp + 2]].map((p) => JSON.parse(readFileSync(p, 'utf8')))
    process.stdout.write(compare(a, b))
    return
  }
  const reps = Number(flag('reps', '5'))
  const memoryReps = Number(flag('memory-reps', String(reps)))
  const suites = (flag('suites', 'latency,habitat,tools30,memory,quality,voice') as string).split(',')
  const wanted = (flag('backends', 'offline,harbor,local') as string).split(',')
  const git = gitInfo()
  const machine = machineInfo(flag('machine'))
  const started = new Date()
  const label = flag('label', git.short) as string
  const meta = {
    label,
    command: `npm run eval -- ${argv.join(' ')}`.trim(),
    git,
    machine,
    reps,
    memory_reps: memoryReps,
    seed_note: 'Ordis sends no seed (chatCompletionsBody); model-tool probe sends seed 42, temperature 0. Fixed prompts in scripts/eval/fixtures.json.',
    fixtures_version: fixtures.version,
    max_stream_tokens: MAX_STREAM_TOKENS,
    loadavg_start: os.loadavg().map((x) => Math.round(x * 10) / 10),
    loadavg_end: [] as number[],
    note: flag('note') ?? null,
    routing_order: ROUTING_ORDER,
    started_at: started.toISOString(),
    started_at_pt: started.toLocaleString('en-US', { timeZone: 'America/Los_Angeles', hour12: false }) + ' PT'
  }
  console.error(`[eval] ${label} @ ${git.short} on ${machine.label}, reps=${reps}`)
  const recall: Partial<Record<RecallSetName, { path: string; sha256: string; items: RecallItem[] }>> = {}
  if (suites.includes('memory')) {
    for (const name of ['heldout', 'v1'] as RecallSetName[]) {
      const p = recallSetPath(name)
      if (p) recall[name] = { path: p, sha256: createHash('sha256').update(readFileSync(p)).digest('hex'), items: loadRecallSet(p) }
    }
  }
  const toolDraft = resolveToolSuite(flag('tool-suite')) ?? ''
  if (suites.includes('tools30') && !toolDraft) throw new Error(TOOL_SUITE_REQUIRED)
  if (suites.includes('tools30') && !existsSync(toolDraft)) throw new Error(`tools30: tool suite draft not found at ${toolDraft} (from --tool-suite or ORDIS_TOOL_SUITE)`)
  const retrieval: Record<string, unknown> = {}
  for (const [name, r] of Object.entries(recall)) retrieval[name] = await retrievalHitAtK(r.path)
  const slots = await resolveBackends(wanted)
  const kokoro = suites.includes('latency') ? await loadKokoro() : { synth: null, reason: 'latency suite not selected' }
  const habitat = suites.includes('habitat') ? await suiteHabitat() : undefined
  const backends = []
  for (const slot of slots) {
    if (slot.status !== 'ran') {
      console.error(`[eval] ${slot.name}: skipped (${slot.reason})`)
      backends.push({ name: slot.name, status: slot.status, reason: slot.reason })
      continue
    }
    console.error(`[eval] ${slot.name}: running`)
    const out: Record<string, unknown> = {}
    const t0 = performance.now()
    slipLog.length = 0
    if (suites.includes('latency')) out.latency = await suiteLatency(slot, reps, kokoro.synth)
    if (suites.includes('tools30')) out.tools30 = await suiteTools30(slot.backend, reps, NOW, toolDraft)
    if (suites.includes('memory')) {
      const mem: Record<string, unknown> = {}
      for (const [name, r] of Object.entries(recall)) mem[name] = await suiteMemory(slot, memoryReps, r.items)
      if (Object.keys(mem).length) out.memory = mem
    }
    if (suites.includes('quality')) out.quality = await suiteQuality(slot, reps)
    backends.push({
      name: slot.name,
      status: 'ran',
      model: slot.backend?.model ?? null,
      backend_model: Boolean(slot.backend),
      host: slot.host ?? null,
      temperature: slot.backend?.temperature ?? null,
      reasoning_effort: slot.backend?.reasoningEffort ?? null,
      note: slot.note ?? null,
      wall_s: Math.round((performance.now() - t0) / 100) / 10,
      capped_replies: (JSON.stringify(out).match(/"capped":true/g) ?? []).length,
      slip_guard: slipGuard(),
      suites: out
    })
  }
  const outDir = resolve(flag('out', 'eval-results') as string)
  mkdirSync(outDir, { recursive: true })
  const stamp = started.toISOString().replace(/[:.]/g, '-')
  const voice = suites.includes('voice') ? await suiteVoice(outDir, stamp) : { status: 'voice suite not selected' }
  meta.loadavg_end = os.loadavg().map((x) => Math.round(x * 10) / 10)
  const res = {
    meta,
    kokoro: { status: kokoro.synth ? `loaded (src/main/kokoro.ts synthesizeKokoro, CPU, dtype per kokoro.ts: ${os.arch() === 'x64' ? 'fp32 on x64' : 'q8 on arm64'})` : `not used: ${kokoro.reason}`, load_ms: (kokoro as { loadMs?: number }).loadMs ?? null },
    voice_latency: voice,
    not_measurable: {
      end_of_speech_to_first_audio: voice.status === 'ran' ? 'measured: see voice_latency (G6 harness)' : `not recorded: ${voice.status}. Proxy still reported: first audio ready est. = first sentence ms + Kokoro synth ms of that sentence.`
    },
    recall_sets: Object.fromEntries(
      (['heldout', 'v1'] as RecallSetName[]).map((n) => [
        n,
        recall[n]
          ? { path: recall[n]!.path, sha256: recall[n]!.sha256, items: recall[n]!.items.length, final: recall[n]!.items.filter((i) => i.status === 'final').length, role: n === 'heldout' ? 'EVALUATION score: never tune on this split' : 'development set (tuning allowed)' }
          : { path: null, note: `not found (pass --recall-${n}); not recorded` }
      ])
    ),
    retrieval_hit_at_k: retrieval,
    habitat,
    backends
  }
  const base = join(outDir, `${stamp}-${git.short}-${label.replace(/[^A-Za-z0-9_.-]+/g, '_')}`)
  const json = JSON.stringify(res, null, 2)
  if (/xai-[A-Za-z0-9]{10}|sk-[A-Za-z0-9]{10}/.test(json)) throw new Error('refusing to write: output looks like it contains a key')
  writeFileSync(`${base}.json`, json)
  let md = markdown(res)
  const baseline = flag('baseline')
  if (baseline) md += `\n## Before/after\n\n${compare(JSON.parse(readFileSync(baseline, 'utf8')), res)}`
  writeFileSync(`${base}.md`, md)
  process.stdout.write(md)
  console.error(`[eval] wrote ${base}.json and .md`)
}

main().catch((error) => {
  console.error(redactSecrets(error instanceof Error ? error.stack ?? error.message : String(error)))
  process.exit(1)
})
