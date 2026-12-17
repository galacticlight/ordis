import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { applyPersonaRadio, DEFAULT_RADIO, modulateRadio } from '../shared/audio/radioFilter'
import {
  blendStyleTensors,
  isNonDefaultPersonaVoice,
  stockVoiceFor,
  styleRowOffset,
  validateVoiceSource,
  voiceSourceKey,
  splitClauses,
  KOKORO_STYLE_LENGTH,
  type PersonaKokoroVoice,
  type PersonaVoiceProfile,
  type PersonaVoiceSource
} from '../shared/audio/personaVoice'
import { float32ToInt16 } from '../shared/audio/wav'

export const KOKORO_MODEL_ID = 'onnx-community/Kokoro-82M-v1.0-ONNX'
/**
 * Allowed owned Apache-2.0 Kokoro voices. am_michael/am_puck are the selectable default voices;
 * am_onyx, am_fenrir (Avatar B6 blend) and af_heart, af_nicole (Moss Verdin M3 blend) are used only
 * by opt-in persona voices. The default voice stays am_michael and kokoroVoice() is unchanged.
 */
export const KOKORO_VOICES = ['am_michael', 'am_puck', 'am_onyx', 'am_fenrir', 'af_heart', 'af_nicole'] as const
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
/**
 * Startup self-test phrases: short, medium, and a longer line with varied phonemes (sibilants,
 * plosives, nasals, a digit word). All three must pass the sanity gate. A transient or
 * text-length-dependent fault (QA's AMX int8 failure was shape-dependent) is more likely to show
 * on one of three than on a single short phrase.
 */
export const KOKORO_SELF_TEST_PHRASES = [
  'Ordis online.',
  'Operator, all systems are nominal and standing by.',
  'Sixty quick zephyrs vex the jovial wizard, who then thanks three bright, humming engineers by name.'
] as const
/** First (short) phrase; kept as the original single-phrase export. */
export const KOKORO_SELF_TEST_PHRASE = KOKORO_SELF_TEST_PHRASES[0]
export const KOKORO_SELF_TEST_CACHE = 'sanity-self-test.json'
/** Bump when the self-test procedure changes in a way the thresholds and phrases do not capture. */
export const KOKORO_SELF_TEST_SCHEMA = 2

function fnv1a(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

/**
 * Fingerprint of everything a cached self-test result depends on besides the app version:
 * schema, the sanity thresholds, and the phrase set. Changing any of them is a cache miss, so a
 * result (pass or fail) recorded under old thresholds is never trusted.
 */
export function kokoroGateKey(): string {
  return [
    `s${KOKORO_SELF_TEST_SCHEMA}`,
    `peak${KOKORO_SANITY_PEAK_MAX}`,
    `rms${KOKORO_SANITY_RMS_MIN}-${KOKORO_SANITY_RMS_MAX}`,
    `n${KOKORO_SELF_TEST_PHRASES.length}`,
    fnv1a(KOKORO_SELF_TEST_PHRASES.join('\n'))
  ].join('|')
}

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
  /** Internal kokoro-js 1.2.1 members used only by the persona blend wrapper (feature-checked). */
  model?: unknown
}

type PersonaKokoroHandle = {
  generate: (
    text: string,
    options: { voice: PersonaKokoroVoice; speed: number }
  ) => Promise<{ audio?: Float32Array; sampling_rate?: number }>
  model?: unknown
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

/**
 * On-disk self-test result. `gate` (kokoroGateKey) is required: a file without it (written before
 * the gate was keyed) is a cache miss. `retried` appears only on a failed entry: false after the
 * first failure (the next launch retries once), true after the retry also failed (sticky for this
 * app version and gate).
 */
type SelfTestCache = {
  appVersion: string
  dtype: KokoroDtype
  passed: boolean
  gate: string
  retried?: boolean
}

type KokoroLoader = (dtype: KokoroDtype) => Promise<KokoroHandle | null>

let cacheDir: string | null = null
let appVersion = ''
let archOverride: string | null = null
let loading: Promise<KokoroHandle | null> | null = null
let instance: KokoroHandle | null = null
let loadedDtype: KokoroDtype | null = null
let gateLogged = false
let testLoader: KokoroLoader | null = null

function isX86Arch(arch: string): boolean {
  return arch === 'x64' || arch === 'ia32' || arch === 'x32'
}

export function preferredKokoroDtype(arch: string = process.arch): KokoroDtype {
  // x86 (including the AMX int8 path that corrupts q8): fp32. arm64 uses q8 and
  // switches to fp32 on a self-test failure only if an fp32 file is present (the
  // darwin-arm64 build ships q8 only); otherwise synthesis falls back to espeak-ng.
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

/** Dtype of the currently loaded Kokoro instance, or null when not loaded. */
export function kokoroLoadedDtype(): KokoroDtype | null {
  return instance ? loadedDtype : null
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
    if (
      raw.appVersion !== appVersion ||
      raw.gate !== kokoroGateKey() ||
      !isDtype(raw.dtype) ||
      typeof raw.passed !== 'boolean'
    ) {
      return null
    }
    const entry: SelfTestCache = { appVersion: raw.appVersion, dtype: raw.dtype, passed: raw.passed, gate: raw.gate }
    if (!raw.passed) entry.retried = raw.retried === true
    return entry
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

/** Runs every self-test phrase through the sanity gate; all must pass. Stops at the first failure. */
async function runSelfTest(handle: KokoroHandle): Promise<boolean> {
  for (let i = 0; i < KOKORO_SELF_TEST_PHRASES.length; i++) {
    const raw = await handle.generate(KOKORO_SELF_TEST_PHRASES[i]!, { voice: KOKORO_VOICE, speed: 1 })
    const audio = raw.audio
    const verdict = !audio || !raw.sampling_rate || audio.length < 16 ? 'empty' : inspectKokoroOutput(audio)
    if (verdict === 'empty') {
      console.error(`Ordis Kokoro self-test phrase ${i + 1}/${KOKORO_SELF_TEST_PHRASES.length} produced no audio`)
      return false
    }
    if (!verdict.ok) {
      console.error(
        `Ordis Kokoro self-test phrase ${i + 1}/${KOKORO_SELF_TEST_PHRASES.length} failed the sanity gate (${verdict.reason ?? 'rms'})`
      )
      return false
    }
  }
  return true
}

async function loadPreferred(): Promise<KokoroHandle | null> {
  const cached = readSelfTestCache()
  const gate = kokoroGateKey()
  // A failed result is retried once on the next launch (a transient failure should not pin the
  // whole app version to espeak-ng); a failure that repeats is sticky for this version + gate.
  if (cached && !cached.passed && cached.retried) {
    console.error('Ordis Kokoro self-test failed on two launches for this app version; staying on espeak-ng')
    return null
  }
  const retrying = cached !== null && !cached.passed
  const trusted = cached !== null && cached.passed ? cached : null
  const record = (dtype: KokoroDtype, passed: boolean): void => {
    writeSelfTestCache(passed ? { appVersion, dtype, passed, gate } : { appVersion, dtype, passed, gate, retried: retrying })
  }
  const dtype: KokoroDtype = trusted ? trusted.dtype : preferredKokoroDtype(effectiveArch())
  if (!testLoader) {
    const vendored = await configureLocalWeights(dtype)
    if (!vendored) {
      console.error(`Ordis Kokoro load missed: vendored ${dtype} ONNX not found in extraResources or cache`)
      return null
    }
  }
  const handle = await instantiate(dtype)
  if (!handle) return null
  if (trusted) {
    loadedDtype = dtype
    return handle
  }

  if (await runSelfTest(handle)) {
    record(dtype, true)
    loadedDtype = dtype
    return handle
  }
  if (dtype === 'fp32') {
    console.error('Ordis Kokoro fp32 failed the startup self-test; falling back to espeak-ng')
    record('fp32', false)
    return null
  }
  // q8 failed. Only say "switching to fp32" when an fp32 model is actually present.
  if (!hasLocalKokoroDtype('fp32')) {
    console.error(
      'Ordis Kokoro q8 failed the startup self-test (sanity gate) and no fp32 model is shipped or cached; falling back to espeak-ng'
    )
    record(dtype, false)
    return null
  }
  console.error('Ordis Kokoro q8 failed the startup self-test (sanity gate); switching to fp32')
  if (!testLoader && !(await configureLocalWeights('fp32'))) {
    console.error('Ordis Kokoro load missed: fp32 ONNX could not be configured; falling back to espeak-ng')
    record(dtype, false)
    return null
  }
  const fp32Handle = await instantiate('fp32')
  if (!fp32Handle) {
    record(dtype, false)
    return null
  }
  if (!(await runSelfTest(fp32Handle))) {
    console.error('Ordis Kokoro fp32 also failed the startup self-test; falling back to espeak-ng')
    record('fp32', false)
    return null
  }
  record('fp32', true)
  loadedDtype = 'fp32'
  return fp32Handle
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

export async function synthesizeKokoro(
  text: string,
  persona?: PersonaVoiceProfile | null
): Promise<TtsResult | null> {
  const trimmed = text.trim()
  if (!trimmed) return null
  if (isNonDefaultPersonaVoice(persona)) return synthesizePersonaKokoro(trimmed, persona)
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
  loadedDtype = null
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

// ---------------------------------------------------------------------------------------------
// Per-persona synthesis (XDE-18 voice lane). Reached only when synthesizeKokoro receives a
// non-default persona (Avatar / Moss Verdin). The default path above is untouched.
// ---------------------------------------------------------------------------------------------

export type PersonaSynthResult = { sampleRate: number; pcm: Int16Array }

type StyleTensorLike = { data?: unknown; dims?: readonly number[] }
type ModelInputs = { input_ids?: { dims?: readonly number[] }; style?: StyleTensorLike } & Record<string, unknown>
type ModelFn = (inputs: ModelInputs) => Promise<unknown>

const personaStyleCache = new Map<string, Float32Array>()
const personaStyleLoads = new Map<string, number>()
let personaVoiceLoaderForTests: ((id: PersonaKokoroVoice) => Promise<Float32Array>) | null = null
let blendMissLogged = false
let wrappedHandle: KokoroHandle | null = null
let activeStyle: Float32Array | null = null
let personaChain: Promise<unknown> = Promise.resolve()

/** Test hook: replace the voice .bin loader. */
export function setPersonaVoiceLoaderForTests(loader: ((id: PersonaKokoroVoice) => Promise<Float32Array>) | null): void {
  personaVoiceLoaderForTests = loader
}

/** Test hook: clear persona style caches and wrapper state. */
export function resetPersonaVoiceForTests(): void {
  personaStyleCache.clear()
  personaStyleLoads.clear()
  blendMissLogged = false
  wrappedHandle = null
  activeStyle = null
  personaChain = Promise.resolve()
}

/** Test/diagnostic: how many times a style tensor was loaded/computed for a key. */
export function personaStyleLoadCountForTests(key: string): number {
  return personaStyleLoads.get(key) ?? 0
}

function kokoroVoicesDir(): string {
  const req = createRequire(import.meta.url)
  // kokoro-js resolves to <pkg>/dist/kokoro.js (node export); voices live in <pkg>/voices.
  return join(dirname(req.resolve('kokoro-js')), '..', 'voices')
}

async function loadVoiceTensor(id: PersonaKokoroVoice): Promise<Float32Array> {
  if (personaVoiceLoaderForTests) return personaVoiceLoaderForTests(id)
  const buf = readFileSync(join(kokoroVoicesDir(), `${id}.bin`))
  return new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength))
}

/** Resolve a persona's full style tensor once (stock .bin or precomputed blend) and cache it. */
export async function resolvePersonaStyle(source: PersonaVoiceSource): Promise<Float32Array | null> {
  const key = voiceSourceKey(source)
  const cached = personaStyleCache.get(key)
  if (cached) return cached
  if (!validateVoiceSource(source).ok) return null
  let tensor: Float32Array
  if (source.kind === 'builtin') {
    tensor = await loadVoiceTensor(source.id)
  } else {
    const parts = await Promise.all(
      source.parts.map(async (p) => ({ tensor: await loadVoiceTensor(p.id), weight: p.weight }))
    )
    tensor = blendStyleTensors(parts)
  }
  if (tensor.length !== KOKORO_STYLE_LENGTH) {
    throw new Error(`voice style tensor has ${tensor.length} floats, expected ${KOKORO_STYLE_LENGTH}`)
  }
  personaStyleCache.set(key, tensor)
  personaStyleLoads.set(key, (personaStyleLoads.get(key) ?? 0) + 1)
  return tensor
}

/**
 * Install the style-override wrapper once per loaded handle: when a persona blend is active, the
 * model call's `style` input is replaced by the matching row of the cached blend tensor (same row
 * rule as kokoro-js generate_from_ids). Relies on the internal `tts.model` member of kokoro-js
 * 1.2.1 (REPORT F-S5); returns false when that member is not a function.
 */
async function ensureBlendWrapper(handle: KokoroHandle): Promise<boolean> {
  if (wrappedHandle === handle) return true
  const model = handle.model
  if (typeof model !== 'function') return false
  const hf = await import('@huggingface/transformers')
  const TensorCtor = hf.Tensor as unknown as new (type: string, data: Float32Array, dims: number[]) => unknown
  // transformers.js models are Callable instances: typeof 'function' but no Function.prototype.bind.
  const orig = model as ModelFn
  const wrapped: ModelFn = (inputs) => {
    const style = activeStyle
    const dims = inputs?.input_ids?.dims
    if (style && dims && dims.length > 0) {
      const n = dims[dims.length - 1] ?? 0
      const off = styleRowOffset(n)
      const row = style.slice(off, off + 256)
      inputs = { ...inputs, style: new TensorCtor('float32', row, [1, 256]) as StyleTensorLike }
    }
    return Reflect.apply(orig as (...a: unknown[]) => Promise<unknown>, orig, [inputs])
  }
  try {
    handle.model = wrapped
  } catch {
    return false
  }
  if (handle.model !== wrapped) return false
  wrappedHandle = handle
  return true
}

function logBlendMissOnce(reason: string): void {
  if (blendMissLogged) return
  blendMissLogged = true
  console.error(`Ordis persona voice blend unavailable (${reason}); using the nearest stock voice`)
}

/** 10 ms linear fade-in/out on a clause (render.mjs: f = min(240, len >> 2)). */
export function applyClauseFades(audio: Float32Array, sampleRate: number, fadeMs: number): Float32Array {
  const out = Float32Array.from(audio)
  if (fadeMs <= 0) return out
  const f = Math.min(Math.round((sampleRate * fadeMs) / 1000), out.length >> 2)
  for (let i = 0; i < f; i++) {
    out[i] = out[i]! * (i / f)
    out[out.length - 1 - i] = out[out.length - 1 - i]! * (i / f)
  }
  return out
}

/** Join clause audio with `gapMs` of digital silence between clauses. */
export function joinClausesWithSilence(
  parts: readonly Float32Array[],
  sampleRate: number,
  gapMs: number
): Float32Array {
  const gap = Math.max(0, Math.round((sampleRate * gapMs) / 1000))
  let total = 0
  for (const p of parts) total += p.length
  total += gap * Math.max(0, parts.length - 1)
  const out = new Float32Array(total)
  let at = 0
  parts.forEach((p, i) => {
    if (i > 0) at += gap
    out.set(p, at)
    at += p.length
  })
  return out
}

async function generatePersonaPart(
  handle: PersonaKokoroHandle,
  text: string,
  persona: PersonaVoiceProfile,
  style: Float32Array | null
): Promise<{ audio?: Float32Array; sampling_rate?: number }> {
  const voice = stockVoiceFor(persona.voice)
  if (!style || persona.voice.kind === 'builtin') {
    return handle.generate(text, { voice, speed: persona.speed })
  }
  // Serialize blended generations so concurrent calls never see each other's style.
  const run = personaChain.then(async () => {
    activeStyle = style
    try {
      return await handle.generate(text, { voice, speed: persona.speed })
    } finally {
      activeStyle = null
    }
  })
  personaChain = run.catch(() => undefined)
  return run
}

async function synthesizePersonaKokoro(
  trimmed: string,
  persona: PersonaVoiceProfile
): Promise<PersonaSynthResult | null> {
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
  const handle = instance as unknown as PersonaKokoroHandle
  try {
    let style: Float32Array | null = null
    if (persona.voice.kind === 'blend') {
      try {
        if (await ensureBlendWrapper(instance)) {
          style = await resolvePersonaStyle(persona.voice)
          if (!style) logBlendMissOnce('invalid blend')
        } else {
          logBlendMissOnce('internal model API missing')
        }
      } catch (error) {
        style = null
        logBlendMissOnce(error instanceof Error ? error.message : String(error))
      }
    } else {
      // Stock voice: kokoro-js loads it by name itself.
      style = null
    }
    const clauses =
      persona.pauses.splitClauses && persona.pauses.clauseGapMs > 0 ? splitClauses(trimmed) : [trimmed]
    const segments = clauses.length > 0 ? clauses : [trimmed]
    const parts: Float32Array[] = []
    let sampleRate = 0
    for (const clause of segments) {
      const raw = await generatePersonaPart(handle, clause, persona, style)
      const audio = raw.audio
      if (!audio || !raw.sampling_rate || audio.length < 16) {
        console.error('Ordis Kokoro synth missed: empty audio')
        return null
      }
      const sanity = inspectKokoroOutput(audio)
      if (!sanity.ok) {
        logGateReject(sanity.reason ?? 'rms')
        return null
      }
      sampleRate = raw.sampling_rate
      parts.push(segments.length > 1 ? applyClauseFades(audio, sampleRate, persona.clauseFadeMs) : audio)
    }
    const joined = parts.length > 1 ? joinClausesWithSilence(parts, sampleRate, persona.pauses.clauseGapMs) : parts[0]!
    const filtered = applyPersonaRadio(joined, sampleRate, persona)
    return { sampleRate, pcm: float32ToInt16(filtered) }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    console.error('Ordis Kokoro synth missed:', detail)
    return null
  }
}

/** Preload persona style tensors (stock or blend) without synthesizing. Never reloads the model. */
export async function preloadPersonaVoices(personas: readonly PersonaVoiceProfile[]): Promise<void> {
  for (const p of personas) {
    if (p.voice.kind !== 'blend') continue
    try {
      await resolvePersonaStyle(p.voice)
    } catch (error) {
      logBlendMissOnce(error instanceof Error ? error.message : String(error))
    }
  }
}
