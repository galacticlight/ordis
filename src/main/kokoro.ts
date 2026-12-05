import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_RADIO, modulateRadio } from '../shared/audio/radioFilter'
import { float32ToInt16 } from '../shared/audio/wav'

export const KOKORO_MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX'
export const KOKORO_VOICES = ['am_michael', 'am_puck'] as const
export type KokoroVoice = (typeof KOKORO_VOICES)[number]
export const KOKORO_VOICE: KokoroVoice = 'am_michael'
export const KOKORO_DEVICE = 'cpu' as const
export const KOKORO_DTYPES = ['q8', 'fp32'] as const
export type KokoroDtype = (typeof KOKORO_DTYPES)[number]

/**
 * Raw-output sanity gate, applied before the radio filter clamps samples.
 *
 * Thresholds are grounded in Principal QA's 2026-12-04 x64 box measurements
 * (ordis-qa/kokoro-q8-nan/RESULTS.md §3 F1–F2, §5 rec 1, §6; harness TH):
 * - Healthy raw RMS 0.056–0.061 (edge texts 0.048–0.062). Healthy main-path
 *   (post-filter) RMS 0.035–0.039. The AMX int8 failure mode is NaN/Inf or
 *   raw RMS 1e21–1e33 (peaks around 1e32–1e35).
 * - This gate inspects raw samples, so a tight band around the main-path
 *   range 0.035–0.039 would reject healthy raw clips (~0.058). The adopted
 *   band [0.01, 0.35] is QA's raw harness / recommendation band: about 3.5×
 *   below the lowest healthy main-path RMS (0.035) and 4.8× below the lowest
 *   healthy raw edge RMS (0.048), and about 5.6× above the highest healthy
 *   raw RMS (0.062). It is far below the failure mode. QA noted the M1 may
 *   need recalibration of RMS bounds (RESULTS.md §6).
 * - Peak: reject if |x| > 1.5 before clamping. Healthy raw |peak| ≤ 0.73
 *   (am_puck up to 0.99). QA's harness used 1.5 because "raw model output may
 *   slightly exceed 1.0"; a 1.0 product cap false-rejected healthy clips, and
 *   on darwin-arm64 (q8 only) that would drop straight to espeak-ng.
 */
export const KOKORO_SANITY_RMS_MIN = 0.01
export const KOKORO_SANITY_RMS_MAX = 0.35
export const KOKORO_SANITY_PEAK_MAX = 1.5
export const KOKORO_SELF_TEST_PHRASE = 'Ordis online.'
export const KOKORO_SELF_TEST_CACHE = 'sanity-self-test.json'

export type KokoroSanityReason = 'non-finite' | 'peak' | 'rms'

export type KokoroSanityResult = {
  ok: boolean
  reason?: KokoroSanityReason
  nonFinite: number
  peak: number
  rms: number | null
}

type TtsResult = { sampleRate: number; pcm: Int16Array }

type KokoroHandle = {
  generate: (
    text: string,
    options: { voice: KokoroVoice; speed: number }
  ) => Promise<{ audio?: Float32Array; sampling_rate?: number }>
}

type TransformersEnv = {
  cacheDir?: string
  allowRemoteModels: boolean
  allowLocalModels: boolean
  localModelPath: string
  useFSCache?: boolean
}

type KokoroCacheOptions = {
  appVersion?: string
  arch?: string
}

type SelfTestCache = {
  appVersion: string
  dtype: KokoroDtype
  passed: boolean
}

type KokoroLoader = (dtype: KokoroDtype) => Promise<KokoroHandle | null>

let cacheDir: string | null = null
let appVersion = ''
let archOverride: string | null = null
let loading: Promise<KokoroHandle | null> | null = null
let instance: KokoroHandle | null = null
let gateLogged = false
let testLoader: KokoroLoader | null = null

function isX86Arch(arch: string): boolean {
  return arch === 'x64' || arch === 'ia32' || arch === 'x32'
}

export function preferredKokoroDtype(arch: string = process.arch): KokoroDtype {
  // x86 (including the AMX int8 path that corrupts q8): fp32. arm64 keeps q8
  // until a startup self-test failure switches it to fp32, if that file is
  // vendored; otherwise load stays unset and synthesis falls back to espeak-ng.
  return isX86Arch(arch) ? 'fp32' : 'q8'
}

export function inspectKokoroOutput(samples: ArrayLike<number>): KokoroSanityResult {
  let nonFinite = 0
  let peak = 0
  let sumSq = 0
  let n = 0
  for (let i = 0; i < samples.length; i++) {
    const x = samples[i]!
    if (!Number.isFinite(x)) {
      nonFinite++
      continue
    }
    const abs = Math.abs(x)
    if (abs > peak) peak = abs
    sumSq += x * x
    n++
  }
  const rms = n > 0 ? Math.sqrt(sumSq / n) : null
  if (nonFinite > 0) {
    return { ok: false, reason: 'non-finite', nonFinite, peak, rms }
  }
  if (peak > KOKORO_SANITY_PEAK_MAX) {
    return { ok: false, reason: 'peak', nonFinite, peak, rms }
  }
  if (rms === null || rms < KOKORO_SANITY_RMS_MIN || rms > KOKORO_SANITY_RMS_MAX) {
    return { ok: false, reason: 'rms', nonFinite, peak, rms }
  }
  return { ok: true, nonFinite, peak, rms }
}

function logGateReject(reason: KokoroSanityReason): void {
  if (gateLogged) return
  gateLogged = true
  console.error(
    `Ordis Kokoro output failed the sanity gate (${reason}); falling back to espeak-ng for this utterance`
  )
}

export function kokoroVoice(id?: string | null): KokoroVoice {
  return id === 'am_puck' ? 'am_puck' : 'am_michael'
}

export function setKokoroCache(dir: string, options?: KokoroCacheOptions): void {
  cacheDir = dir
  if (options?.appVersion !== undefined) appVersion = options.appVersion
  if (options?.arch !== undefined) archOverride = options.arch
}

export function kokoroSelfTestCachePath(dir: string = cacheDir ?? ''): string {
  return join(dir, KOKORO_SELF_TEST_CACHE)
}

export function kokoroReady(): boolean {
  return instance !== null
}

function resourceRoots(): string[] {
  const roots: string[] = []
  if (typeof process.resourcesPath === 'string' && process.resourcesPath.length > 0) {
    roots.push(process.resourcesPath)
  }
  roots.push(join(process.cwd(), 'vendor/voice'))
  return roots
}

export function kokoroLocalModelRoots(): string[] {
  return resourceRoots().map((root) => join(root, 'kokoro'))
}

function onnxFileFor(dtype: KokoroDtype): string {
  return dtype === 'fp32' ? 'model.onnx' : 'model_quantized.onnx'
}

function hasVendoredDtype(root: string, dtype: KokoroDtype): boolean {
  return existsSync(join(root, KOKORO_MODEL_ID, 'onnx', onnxFileFor(dtype)))
}

/** True when this dtype's ONNX is in extraResources or the local cache. Never fetches. */
export function hasLocalKokoroDtype(dtype: KokoroDtype, roots = kokoroLocalModelRoots(), cache = cacheDir): boolean {
  if (roots.some((root) => hasVendoredDtype(root, dtype))) return true
  return Boolean(cache && existsSync(join(cache, KOKORO_MODEL_ID, 'onnx', onnxFileFor(dtype))))
}

function effectiveArch(): string {
  return archOverride ?? process.arch
}

async function transformersEnv(): Promise<TransformersEnv> {
  const hf = await import('@huggingface/transformers')
  return hf.env as TransformersEnv
}

async function configureLocalWeights(dtype: KokoroDtype): Promise<boolean> {
  const hfEnv = await transformersEnv()
  hfEnv.allowLocalModels = true
  if (cacheDir) {
    mkdirSync(cacheDir, { recursive: true })
    hfEnv.cacheDir = cacheDir
    hfEnv.useFSCache = true
  }
  const local = kokoroLocalModelRoots().find((root) => hasVendoredDtype(root, dtype))
  if (local) {
    hfEnv.localModelPath = local.endsWith('/') ? local : `${local}/`
    hfEnv.allowRemoteModels = false
    return true
  }
  if (cacheDir && existsSync(join(cacheDir, KOKORO_MODEL_ID, 'onnx', onnxFileFor(dtype)))) {
    hfEnv.localModelPath = cacheDir.endsWith('/') ? cacheDir : `${cacheDir}/`
    hfEnv.allowRemoteModels = false
    return true
  }
  hfEnv.allowRemoteModels = false
  return false
}

function isDtype(value: unknown): value is KokoroDtype {
  return value === 'q8' || value === 'fp32'
}

function readSelfTestCache(): SelfTestCache | null {
  if (!cacheDir || !appVersion) return null
  const path = kokoroSelfTestCachePath()
  if (!existsSync(path)) return null
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<SelfTestCache>
    if (raw.appVersion !== appVersion || !isDtype(raw.dtype) || typeof raw.passed !== 'boolean') {
      return null
    }
    return { appVersion: raw.appVersion, dtype: raw.dtype, passed: raw.passed }
  } catch {
    return null
  }
}

function writeSelfTestCache(entry: SelfTestCache): void {
  if (!cacheDir || !appVersion) return
  mkdirSync(cacheDir, { recursive: true })
  writeFileSync(kokoroSelfTestCachePath(), `${JSON.stringify(entry)}\n`, 'utf8')
}

async function instantiate(dtype: KokoroDtype): Promise<KokoroHandle | null> {
  if (testLoader) return testLoader(dtype)
  const mod = await import('kokoro-js')
  const tts = await mod.KokoroTTS.from_pretrained(KOKORO_MODEL_ID, {
    dtype,
    device: KOKORO_DEVICE
  })
  return tts as unknown as KokoroHandle
}

async function runSelfTest(handle: KokoroHandle): Promise<boolean> {
  const raw = await handle.generate(KOKORO_SELF_TEST_PHRASE, { voice: KOKORO_VOICE, speed: 1 })
  const audio = raw.audio
  if (!audio || !raw.sampling_rate || audio.length < 16) return false
  return inspectKokoroOutput(audio).ok
}

async function loadPreferred(): Promise<KokoroHandle | null> {
  const cached = readSelfTestCache()
  // A failed self-test with no usable fp32 fallback should stay on espeak-ng
  // for this app version, not keep serving a known-bad q8 handle.
  if (cached && cached.passed === false) return null
  const dtype: KokoroDtype = cached ? cached.dtype : preferredKokoroDtype(effectiveArch())
  if (!testLoader) {
    const vendored = await configureLocalWeights(dtype)
    if (!vendored) {
      console.error(`Ordis Kokoro load missed: vendored ${dtype} ONNX not found in extraResources or cache`)
      return null
    }
  }
  const handle = await instantiate(dtype)
  if (!handle) return null
  if (cached) return handle

  const passed = await runSelfTest(handle)
  if (passed) {
    writeSelfTestCache({ appVersion, dtype, passed: true })
    return handle
  }
  if (dtype !== 'fp32') {
    console.error('Ordis Kokoro startup self-test failed the sanity gate; switching to fp32')
    const fp32Present = hasLocalKokoroDtype('fp32')
    if (!fp32Present) {
      console.error('Ordis Kokoro load missed: vendored fp32 ONNX not found; falling back to espeak-ng')
      writeSelfTestCache({ appVersion, dtype, passed: false })
      return null
    }
    if (!testLoader) {
      const fp32Vendored = await configureLocalWeights('fp32')
      if (!fp32Vendored) {
        console.error('Ordis Kokoro load missed: vendored fp32 ONNX not found; falling back to espeak-ng')
        writeSelfTestCache({ appVersion, dtype, passed: false })
        return null
      }
    }
    const fp32Handle = await instantiate('fp32')
    if (fp32Handle) {
      const fp32Passed = await runSelfTest(fp32Handle)
      if (!fp32Passed) {
        writeSelfTestCache({ appVersion, dtype: 'fp32', passed: false })
        return null
      }
      writeSelfTestCache({ appVersion, dtype: 'fp32', passed: true })
      return fp32Handle
    }
  }
  writeSelfTestCache({ appVersion, dtype, passed: false })
  return null
}

async function loadKokoro(): Promise<KokoroHandle | null> {
  try {
    return await loadPreferred()
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    console.error('Ordis Kokoro load missed:', detail)
    return null
  }
}

export function warmupKokoro(): void {
  if (instance || loading) return
  loading = loadKokoro().then((handle) => {
    instance = handle
    return handle
  })
}

export async function synthesizeKokoro(text: string): Promise<TtsResult | null> {
  const trimmed = text.trim()
  if (!trimmed) return null
  if (!instance) {
    if (!loading) warmupKokoro()
    if (loading) {
      instance = await loading
    }
  }
  if (!instance) {
    console.error('Ordis Kokoro synth missed: model is not loaded')
    return null
  }
  try {
    const raw = await instance.generate(trimmed, { voice: KOKORO_VOICE, speed: 1 })
    const audio = raw.audio
    const sampleRate = raw.sampling_rate
    if (!audio || !sampleRate || audio.length < 16) {
      console.error('Ordis Kokoro synth missed: empty audio')
      return null
    }
    const sanity = inspectKokoroOutput(audio)
    if (!sanity.ok) {
      logGateReject(sanity.reason ?? 'rms')
      return null
    }
    const filtered = modulateRadio(audio, { sampleRate, ...DEFAULT_RADIO })
    return { sampleRate, pcm: float32ToInt16(filtered) }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    console.error('Ordis Kokoro synth missed:', detail)
    return null
  }
}

/** Test hook: replace the ONNX loader. Null restores the real kokoro-js path. */
export function setKokoroEngineLoaderForTests(loader: KokoroLoader | null): void {
  testLoader = loader
}

/** Test hook: drop the loaded handle so the next call re-runs startup. */
export function resetKokoroRuntimeForTests(): void {
  instance = null
  loading = null
  gateLogged = false
}

/** Test hook: clear cache configuration as well as runtime state. */
export function resetKokoroForTests(): void {
  resetKokoroRuntimeForTests()
  cacheDir = null
  appVersion = ''
  archOverride = null
  testLoader = null
}
