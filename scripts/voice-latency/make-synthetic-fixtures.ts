/**
 * Build a NON-REPRESENTATIVE fixture set from Kokoro TTS (am_puck, no radio filter) so the harness
 * can run without a microphone. Real latency needs 20 utterances recorded on the Mac Mini M1.
 *
 *   npm run voice:synthetic-fixtures -- --out <dir> [--lead-ms 250] [--tail-ms 350]
 *     [--kokoro-root <dir containing onnx-community/...>] [--dtype q8|fp32]
 *
 * Each utterance is sanity-checked (finite, plausible peak) and peak-normalised to -3 dBFS.
 * On the x64 box the vendored q8 Kokoro produced non-finite / 1e36 samples, so box fixtures
 * were generated with --dtype fp32 (see the G6 plan note).
 *
 * tail-ms simulates the Operator releasing the key a little after the last word.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { float32ToInt16, writePcm16Wav } from '../../src/shared/audio/wav'
import { FIXTURE_FORMAT, type FixtureManifest } from '../../src/shared/voice/fixtures'
import { concatFloat32, resampleLinear, VOICE_SAMPLE_RATE } from '../../src/shared/voice/pcm'
import { KOKORO_MODEL_ID, kokoroLocalModelRoots } from '../../src/main/kokoro'

export const SYNTHETIC_UTTERANCES = [
  'Set a timer for five minutes.',
  'Remind me in ten minutes to stretch.',
  'What timers are running?',
  'Cancel the timer.',
  'Remember that I like green tea.',
  'What do you remember about me?',
  'What can you do?',
  'Mute yourself.',
  'Unmute.',
  'Every weekday at nine remind me to check the foundry.',
  'How is the ship doing today?',
  'Tell me something interesting about the stars.',
  'Good morning, Ordis.',
  'Note that I work nights this week.',
  'Set a timer for ninety seconds.',
  'List reminders.',
  'What time is it in the habitat?',
  'Cancel the stretch reminder.',
  'Thank you, that will be all.',
  'Are you listening to me?'
]

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1]! : fallback
}

function noise(samples: number, level = 0.002): Float32Array {
  const out = new Float32Array(samples)
  for (let i = 0; i < samples; i++) out[i] = (Math.random() * 2 - 1) * level
  return out
}

async function main(): Promise<void> {
  const out = resolve(arg('out', 'voice-fixtures-synthetic'))
  const lead = Math.round((Number(arg('lead-ms', '250')) / 1000) * VOICE_SAMPLE_RATE)
  const tail = Math.round((Number(arg('tail-ms', '350')) / 1000) * VOICE_SAMPLE_RATE)
  const hf = (await import('@huggingface/transformers')) as unknown as { env: Record<string, unknown> }
  const root = arg('kokoro-root', '') || kokoroLocalModelRoots().find(Boolean)!
  const dtype = arg('dtype', 'q8') as 'q8' | 'fp32'
  hf.env.allowLocalModels = true
  hf.env.allowRemoteModels = false
  hf.env.localModelPath = root.endsWith('/') ? root : `${root}/`
  const { KokoroTTS } = await import('kokoro-js')
  const tts = await KokoroTTS.from_pretrained(KOKORO_MODEL_ID, { dtype, device: 'cpu' })
  mkdirSync(out, { recursive: true })
  const manifest: FixtureManifest = {
    format: FIXTURE_FORMAT,
    source: `synthetic-kokoro-${dtype}-am_puck`,
    device: 'none (TTS-generated; not a microphone recording)',
    utterances: []
  }
  for (const [i, text] of SYNTHETIC_UTTERANCES.entries()) {
    const id = `u${String(i + 1).padStart(2, '0')}`
    const raw = (await tts.generate(text, { voice: 'am_puck', speed: 1 })) as unknown as { audio: Float32Array; sampling_rate: number }
    let peak = 0
    for (const v of raw.audio) {
      if (!Number.isFinite(v)) throw new Error(`${id}: Kokoro returned non-finite samples (try --dtype fp32)`)
      peak = Math.max(peak, Math.abs(v))
    }
    if (peak === 0 || peak > 4) throw new Error(`${id}: implausible Kokoro peak ${peak} (try --dtype fp32)`)
    const gain = 0.708 / peak // -3 dBFS
    const speech = resampleLinear(raw.audio.map((v) => v * gain), raw.sampling_rate, VOICE_SAMPLE_RATE)
    const pcm = concatFloat32([noise(lead), speech, noise(tail)])
    writeFileSync(join(out, `${id}.wav`), writePcm16Wav(float32ToInt16(pcm), VOICE_SAMPLE_RATE))
    manifest.utterances.push({ id, file: `${id}.wav`, text })
    console.log(`${id} ${(pcm.length / VOICE_SAMPLE_RATE).toFixed(2)} s  ${text}`)
  }
  writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
