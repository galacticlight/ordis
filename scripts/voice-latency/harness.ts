/**
 * G6 latency harness: end-of-speech -> first TTS audio, on recorded push-to-talk utterances.
 *
 *   npm run voice:latency -- --fixtures <dir> [--out <dir>] [--vad silero|energy] [--runs 1] [--whisper-model tiny.en|base.en|...]
 *                            [--tts-mode whole|sentence|both] [--baseline <earlier latency.json>]
 *
 * Per utterance (fixture format: src/shared/voice/fixtures.ts):
 *   1. "Key release" happens at the end of the WAV (the recording stops when PTT is released).
 *   2. Real Silero VAD trims; real whisper-cli transcribes (same adapters the app uses).
 *   3. Reply comes from the app's local path (canonical -> habitat -> offline precepts). Harbor
 *      (network LLM) is deliberately excluded: no network in the measured path.
 *   4. TTS is the app's synthesizeRadio (Kokoro q8, espeak-ng fallback) on the whole local reply,
 *      exactly what runChat -> speak() hands the TTS queue. "First TTS audio" = PCM ready for the
 *      OS player; the player's own start-up (afplay spawn) is NOT included.
 *      --tts-mode sentence (default for `both` second leg): the reply is split with the app's
 *      splitSentences(); sentence 1 is synthesized and "first audio" is when ITS PCM is ready;
 *      later sentences are synthesized serially behind it (as tts.ts does) and a simulated
 *      real-time player (playhead = max(ready, previous end)) reports gaps/underruns.
 *      --tts-mode whole: the pre-G6-sentence path (one utterance). `both` runs both on the SAME
 *      transcript/reply per utterance (STT/VAD run once), alternating which goes first, so the
 *      comparison is paired within one session and one load level.
 *   eos_to_audio_ms = trailing audio after VAD end-of-speech + vad + stt + reply + tts wall time.
 * Numbers are only representative when manifest.source === 'm1-recorded' on darwin-arm64.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { arch, cpus, loadavg, platform } from 'node:os'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { int16ToFloat32, parsePcm16Wav } from '../../src/shared/audio/wav'
import { parseManifest, wordErrorRate } from '../../src/shared/voice/fixtures'
import { resampleLinear, samplesToMs, VOICE_SAMPLE_RATE } from '../../src/shared/voice/pcm'
import { processUtterance } from '../../src/shared/voice/pipeline'
import { summarize } from '../../src/shared/voice/latency'
import { createEnergyVad, type VadModel } from '../../src/shared/voice/vad'
import { canonicalReply, offlineReply } from '../../src/shared/personality/engine'
import { loadPersonalityPack } from '../../src/shared/personality/pack'
import { handleHabitatTurn } from '../../src/shared/habitat/tasks'
import { createMemory } from '../../src/shared/memory/operatorMemory'
import { createSileroVad, findSileroModel } from '../../src/main/voice/sileroVad'
import { createWhisperStt, findWhisperCli, findWhisperModel } from '../../src/main/voice/whisperCpp'
import { parseVoiceInWhisperModel } from '../../src/shared/voice/whisperModels'
import { synthesizeRadio } from '../../src/main/tts'
import { splitSentences } from '../../src/shared/voice/sentences'
import { kokoroLoadedDtype, kokoroReady, preferredKokoroDtype, synthesizeKokoro, warmupKokoro } from '../../src/main/kokoro'

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : fallback
}

function localReply(text: string): { route: string; reply: string } {
  const canned = canonicalReply(text)
  if (canned) return { route: 'canonical', reply: canned }
  const habitat = handleHabitatTurn({ text, memory: createMemory(), tasks: [], now: Date.now(), voiceOutEnabled: true, hasApiKey: false })
  if (habitat.handled) return { route: 'habitat', reply: habitat.reply }
  return { route: 'offline', reply: offlineReply(text, { apiKey: '', apiBaseUrl: '', random: () => 0 }) }
}

type TtsMode = 'whole' | 'sentence'
type Pcm = { sampleRate: number; pcm: Int16Array }

function parseTtsMode(raw: string | undefined): TtsMode[] {
  if (raw === undefined || raw === 'whole') return ['whole']
  if (raw === 'sentence') return ['sentence']
  if (raw === 'both') return ['whole', 'sentence']
  throw new Error(`--tts-mode must be whole|sentence|both, got ${raw}`)
}

interface TtsOutcome {
  firstMs: number
  totalMs: number
  ok: boolean
  sentences: number
  audioMs: number
  gapTotalMs: number
  gapMaxMs: number
  underruns: number
}

/** Wall times are relative to the moment the reply text is ready (replyAt). */
async function runTts(mode: TtsMode, reply: string): Promise<TtsOutcome> {
  const t0 = performance.now()
  const parts = mode === 'whole' ? [reply] : splitSentences(reply)
  const ready: number[] = []
  const dur: number[] = []
  let ok = true
  for (const part of parts) {
    const audio: Pcm | null = await synthesizeRadio(part)
    ready.push(performance.now() - t0)
    if (!audio) {
      ok = false
      dur.push(0)
      continue
    }
    dur.push((audio.pcm.length / audio.sampleRate) * 1000)
  }
  // Simulated real-time player: starts when clip 0 is ready, each later clip starts at
  // max(its ready time, previous clip's end). A positive wait between clips is an audible gap.
  let end = (ready[0] ?? 0) + (dur[0] ?? 0)
  let gapTotal = 0
  let gapMax = 0
  let underruns = 0
  for (let i = 1; i < parts.length; i++) {
    if ((dur[i] ?? 0) === 0) continue
    const start = Math.max(ready[i] ?? 0, end)
    const gap = start - end
    if (gap > 1) {
      gapTotal += gap
      gapMax = Math.max(gapMax, gap)
      underruns += 1
    }
    end = start + (dur[i] ?? 0)
  }
  return {
    firstMs: ready[0] ?? 0,
    totalMs: ready[ready.length - 1] ?? 0,
    ok,
    sentences: parts.length,
    audioMs: dur.reduce((a, b) => a + b, 0),
    gapTotalMs: gapTotal,
    gapMaxMs: gapMax,
    underruns
  }
}

async function main(): Promise<void> {
  const fixtures = resolve(arg('fixtures') ?? '')
  const out = resolve(arg('out', join(fixtures, 'results'))!)
  const runs = Number(arg('runs', '1'))
  const modes = parseTtsMode(arg('tts-mode'))
  const loadStart = loadavg().map((v) => Number(v.toFixed(2)))
  const baselinePath = arg('baseline')
  const manifest = parseManifest(readFileSync(join(fixtures, 'manifest.json'), 'utf8'))
  loadPersonalityPack(join(process.cwd(), 'personality'))

  const modelId = parseVoiceInWhisperModel(arg('whisper-model') ?? undefined)
  const bin = findWhisperCli()
  const model = findWhisperModel(undefined, undefined, modelId)
  if (!bin || !model) throw new Error(`whisper-cli or ggml-${modelId} not found (ORDIS_WHISPER_CLI / ORDIS_WHISPER_MODEL or vendor/voice/voice-in)`)
  const stt = createWhisperStt({ bin, model, timeoutMs: 60_000 })
  let vad: VadModel
  const vadKind = arg('vad', 'silero')
  if (vadKind === 'energy') vad = createEnergyVad()
  else {
    const silero = findSileroModel()
    if (!silero) throw new Error('silero_vad.onnx not found (ORDIS_SILERO_VAD or vendor/voice/voice-in)')
    vad = await createSileroVad(silero)
  }

  // Warm-up, like the app (Kokoro warms at launch). Not timed.
  warmupKokoro()
  await synthesizeKokoro('Warming the vocalizer.') // awaits the model load, like a warmed app
  await synthesizeRadio('Warming the vocalizer.')
  const ttsEngine = kokoroReady() ? `kokoro-${kokoroLoadedDtype() ?? preferredKokoroDtype()}` : 'espeak-ng'
  const first = manifest.utterances[0]!
  await stt(int16ToFloat32(parsePcm16Wav(readFileSync(join(fixtures, first.file))).pcm).subarray(0, VOICE_SAMPLE_RATE))

  const rows: Array<Record<string, string | number>> = []
  let measured = 0
  for (let run = 0; run < runs; run++) {
    for (const u of manifest.utterances) {
      const wav = parsePcm16Wav(readFileSync(join(fixtures, u.file)))
      const pcm = resampleLinear(int16ToFloat32(wav.pcm), wav.sampleRate, VOICE_SAMPLE_RATE)
      const releaseAt = performance.now()
      const result = await processUtterance(pcm, releaseAt, { vad, stt, now: () => performance.now() })
      if (result.kind !== 'transcript') {
        rows.push({ id: u.id, run, status: `no-speech:${result.reason}` })
        continue
      }
      const m = result.marks
      const { route, reply } = localReply(result.text)
      const replyAt = performance.now()
      const order = modes.length === 2 && measured++ % 2 === 1 ? [...modes].reverse() : modes
      for (const mode of order) {
        const tts = await runTts(mode, reply)
        const audioAt = replyAt + tts.firstMs
        rows.push({
          id: u.id,
          run,
          mode,
          status: tts.ok ? 'ok' : 'no-audio',
          audio_ms: Math.round(samplesToMs(pcm.length)),
          trailing_ms: Math.round(m.releaseAt - m.endOfSpeechAt),
          vad_ms: Math.round(m.vadDoneAt - m.releaseAt),
          stt_ms: Math.round(m.sttDoneAt - m.vadDoneAt),
          reply_ms: Math.round(replyAt - m.sttDoneAt),
          tts_ms: Math.round(tts.firstMs),
          tts_total_ms: Math.round(tts.totalMs),
          sentences: tts.sentences,
          reply_audio_ms: Math.round(tts.audioMs),
          gap_total_ms: Math.round(tts.gapTotalMs),
          gap_max_ms: Math.round(tts.gapMaxMs),
          underruns: tts.underruns,
          release_to_audio_ms: Math.round(audioAt - m.releaseAt),
          eos_to_audio_ms: Math.round(audioAt - m.endOfSpeechAt),
          wer: Number(wordErrorRate(u.text, result.text).toFixed(3)),
          load1: Number(loadavg()[0]!.toFixed(2)),
          route,
          heard: result.text
        })
      }
    }
  }

  const okRows = rows.filter((r) => r.status === 'ok')
  const representative = manifest.source === 'm1-recorded' && platform() === 'darwin' && arch() === 'arm64'
  const label = representative ? 'M1-representative' : 'NON-REPRESENTATIVE (box-measured, non-M1 and/or synthetic audio)'
  const keys = ['eos_to_audio_ms', 'release_to_audio_ms', 'trailing_ms', 'vad_ms', 'stt_ms', 'tts_ms', 'tts_total_ms', 'sentences', 'reply_audio_ms', 'gap_total_ms', 'gap_max_ms', 'wer']
  const statsFor = (list: typeof rows): Record<string, ReturnType<typeof summarize>> =>
    Object.fromEntries(keys.map((k) => [k, summarize(list.map((r) => Number(r[k])))]))
  const stats = Object.fromEntries(modes.map((mode) => [mode, statsFor(okRows.filter((r) => r.mode === mode))]))
  const underrunRows = Object.fromEntries(
    modes.map((mode) => [mode, okRows.filter((r) => r.mode === mode && Number(r.underruns) > 0).length])
  )
  const loadEnd = loadavg().map((v) => Number(v.toFixed(2)))
  const env = {
    label,
    source: manifest.source,
    device: manifest.device ?? null,
    platform: platform(),
    arch: arch(),
    cpu: cpus()[0]?.model ?? 'unknown',
    cpuCount: cpus().length,
    loadAverageStart: loadStart,
    loadAverageEnd: loadEnd,
    loadAverageNote: 'os.loadavg() [1m,5m,15m]; per-row load1 is in latency.json',
    whisperModelId: modelId,
    whisperModel: model.split('/').pop(),
    vad: vadKind,
    tts: ttsEngine,
    ttsModes: modes,
    ttsPlayerModel: 'simulated real-time playhead (no audio device); gaps = wait for a not-yet-synthesized sentence',
    runs,
    utterances: manifest.utterances.length,
    ok: okRows.length,
    utterancesWithUnderrun: underrunRows,
    at: new Date().toISOString()
  }
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, 'latency.json'), JSON.stringify({ env, stats, rows }, null, 2))
  const fmt = (s: { n: number; median: number; p90: number; min: number; max: number }): string =>
    `n=${s.n} median=${s.median} p90=${s.p90} min=${s.min} max=${s.max}`
  const lines = [
    `# Voice-in latency: ${label}`,
    '',
    '```',
    JSON.stringify(env, null, 2),
    '```',
    ''
  ]
  for (const mode of modes) {
    lines.push(`## tts-mode: ${mode}`, '', '| metric | summary (ms; wer as fraction; sentences as count) |', '|---|---|')
    for (const [k, v] of Object.entries(stats[mode]!)) lines.push(`| ${k} | ${fmt(v)} |`)
    lines.push('')
  }
  if (baselinePath) {
    const base = JSON.parse(readFileSync(resolve(baselinePath), 'utf8')) as {
      env: { loadAverageStart?: number[]; loadAverageEnd?: number[]; whisperModelId?: string; at?: string }
      stats: Record<string, { median: number; p90: number }>
    }
    lines.push(`## Earlier run (${baselinePath}, whole-reply TTS, different session; NOT paired)`, '', '| metric | earlier median | earlier p90 |', '|---|---|---|')
    for (const k of ['eos_to_audio_ms', 'stt_ms', 'tts_ms'] as const) {
      const b = base.stats[k]
      if (b) lines.push(`| ${k} | ${b.median} | ${b.p90} |`)
    }
    lines.push('')
  }
  lines.push(
    '| id | mode | status | trailing | vad | stt | reply | tts(first) | tts(total) | sentences | gap_total | eos->audio | wer | load1 | route |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
    ...rows.map(
      (r) =>
        `| ${r.id} | ${r.mode ?? ''} | ${r.status} | ${r.trailing_ms ?? ''} | ${r.vad_ms ?? ''} | ${r.stt_ms ?? ''} | ${r.reply_ms ?? ''} | ${r.tts_ms ?? ''} | ${r.tts_total_ms ?? ''} | ${r.sentences ?? ''} | ${r.gap_total_ms ?? ''} | ${r.eos_to_audio_ms ?? ''} | ${r.wer ?? ''} | ${r.load1 ?? ''} | ${r.route ?? ''} |`
    )
  )
  const md = lines.join('\n')
  writeFileSync(join(out, 'latency.md'), md + '\n')
  console.log(md)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
