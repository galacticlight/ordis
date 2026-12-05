/**
 * G6 latency harness: end-of-speech -> first TTS audio, on recorded push-to-talk utterances.
 *
 *   npm run voice:latency -- --fixtures <dir> [--out <dir>] [--vad silero|energy] [--runs 1] [--whisper-model tiny.en|base.en|...]
 *
 * Per utterance (fixture format: src/shared/voice/fixtures.ts):
 *   1. "Key release" happens at the end of the WAV (the recording stops when PTT is released).
 *   2. Real Silero VAD trims; real whisper-cli transcribes (same adapters the app uses).
 *   3. Reply comes from the app's local path (canonical -> habitat -> offline precepts). Harbor
 *      (network LLM) is deliberately excluded: no network in the measured path.
 *   4. TTS is the app's synthesizeRadio (Kokoro q8, espeak-ng fallback) on the whole local reply,
 *      exactly what runChat -> speak() hands the TTS queue. "First TTS audio" = PCM ready for the
 *      OS player; the player's own start-up (afplay spawn) is NOT included.
 *   eos_to_audio_ms = trailing audio after VAD end-of-speech + vad + stt + reply + tts wall time.
 * Numbers are only representative when manifest.source === 'm1-recorded' on darwin-arm64.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { arch, cpus, platform } from 'node:os'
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
import { kokoroReady, synthesizeKokoro, warmupKokoro } from '../../src/main/kokoro'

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

async function main(): Promise<void> {
  const fixtures = resolve(arg('fixtures') ?? '')
  const out = resolve(arg('out', join(fixtures, 'results'))!)
  const runs = Number(arg('runs', '1'))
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
  const ttsEngine = kokoroReady() ? 'kokoro-q8' : 'espeak-ng'
  const first = manifest.utterances[0]!
  await stt(int16ToFloat32(parsePcm16Wav(readFileSync(join(fixtures, first.file))).pcm).subarray(0, VOICE_SAMPLE_RATE))

  const rows: Array<Record<string, string | number>> = []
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
      const audio = await synthesizeRadio(reply)
      const audioAt = performance.now()
      rows.push({
        id: u.id,
        run,
        status: audio ? 'ok' : 'no-audio',
        audio_ms: Math.round(samplesToMs(pcm.length)),
        trailing_ms: Math.round(m.releaseAt - m.endOfSpeechAt),
        vad_ms: Math.round(m.vadDoneAt - m.releaseAt),
        stt_ms: Math.round(m.sttDoneAt - m.vadDoneAt),
        reply_ms: Math.round(replyAt - m.sttDoneAt),
        tts_ms: Math.round(audioAt - replyAt),
        release_to_audio_ms: Math.round(audioAt - m.releaseAt),
        eos_to_audio_ms: Math.round(audioAt - m.endOfSpeechAt),
        wer: Number(wordErrorRate(u.text, result.text).toFixed(3)),
        route,
        heard: result.text
      })
    }
  }

  const ok = rows.filter((r) => r.status === 'ok')
  const representative = manifest.source === 'm1-recorded' && platform() === 'darwin' && arch() === 'arm64'
  const label = representative ? 'M1-representative' : 'NON-REPRESENTATIVE (box-measured, non-M1 and/or synthetic audio)'
  const stats = Object.fromEntries(
    ['eos_to_audio_ms', 'release_to_audio_ms', 'trailing_ms', 'vad_ms', 'stt_ms', 'tts_ms', 'wer'].map((k) => [k, summarize(ok.map((r) => Number(r[k])))])
  )
  const env = {
    label,
    source: manifest.source,
    device: manifest.device ?? null,
    platform: platform(),
    arch: arch(),
    cpu: cpus()[0]?.model ?? 'unknown',
    cpuCount: cpus().length,
    whisperModelId: modelId,
    whisperModel: model.split('/').pop(),
    vad: vadKind,
    tts: ttsEngine,
    runs,
    utterances: manifest.utterances.length,
    ok: ok.length,
    at: new Date().toISOString()
  }
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, 'latency.json'), JSON.stringify({ env, stats, rows }, null, 2))
  const fmt = (s: { n: number; median: number; p90: number; min: number; max: number }): string =>
    `n=${s.n} median=${s.median} p90=${s.p90} min=${s.min} max=${s.max}`
  const md = [
    `# Voice-in latency: ${label}`,
    '',
    '```',
    JSON.stringify(env, null, 2),
    '```',
    '',
    '| metric | summary (ms; wer as fraction) |',
    '|---|---|',
    ...Object.entries(stats).map(([k, s]) => `| ${k} | ${fmt(s)} |`),
    '',
    '| id | status | trailing | vad | stt | reply | tts | eos->audio | wer | route |',
    '|---|---|---|---|---|---|---|---|---|---|',
    ...rows.map((r) => `| ${r.id} | ${r.status} | ${r.trailing_ms ?? ''} | ${r.vad_ms ?? ''} | ${r.stt_ms ?? ''} | ${r.reply_ms ?? ''} | ${r.tts_ms ?? ''} | ${r.eos_to_audio_ms ?? ''} | ${r.wer ?? ''} | ${r.route ?? ''} |`)
  ].join('\n')
  writeFileSync(join(out, 'latency.md'), md + '\n')
  console.log(md)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
