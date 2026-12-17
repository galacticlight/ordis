import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { DEFAULT_RADIO, modulateRadio } from '../shared/audio/radioFilter'
import { isNonDefaultPersonaVoice, type PersonaVoiceProfile } from '../shared/audio/personaVoice'
import { float32ToInt16, int16ToFloat32, parsePcm16Wav } from '../shared/audio/wav'
import { kokoroReady, synthesizeKokoro, warmupKokoro } from './kokoro'

export const ESPEAK_ARGS = ['-v', 'en+m3', '-s', '138', '-p', '38', '--stdout', '--'] as const
const SPAWN_TIMEOUT_MS = 20_000
const PATH_CANDIDATES = ['espeak-ng', '/usr/bin/espeak-ng', '/usr/local/bin/espeak-ng', '/opt/homebrew/bin/espeak-ng']

let cachedBin: string | null | undefined
let epoch = 0
let pumping = false
let activeChild: ChildProcess | null = null

export type TtsEngine = 'kokoro' | 'espeak'

/** `engine` is set only on results of persona-aware synthesis (persona argument given). */
type TtsResult = { sampleRate: number; pcm: Int16Array; engine?: TtsEngine }

type Job = {
  text: string
  epoch: number
  resolve: (value: TtsResult | null) => void
  /** Persona voice captured when the job was enqueued; undefined = today's path. */
  persona?: PersonaVoiceProfile | null
}

const jobs: Job[] = []

function resourceRoots(): string[] {
  const roots: string[] = []
  if (typeof process.resourcesPath === 'string' && process.resourcesPath.length > 0) {
    roots.push(process.resourcesPath)
  }
  roots.push(join(process.cwd(), 'vendor/voice'))
  return roots
}

export function espeakLookupCandidates(): string[] {
  const packaged: string[] = []
  for (const root of resourceRoots()) {
    packaged.push(join(root, 'espeak-ng', 'bin', 'espeak-ng'))
    packaged.push(join(root, 'espeak-ng', 'espeak-ng'))
  }
  return [...packaged, ...PATH_CANDIDATES]
}

function packagedRootFor(bin: string): string | null {
  const normalized = bin.replaceAll('\\', '/')
  const marker = '/espeak-ng/'
  const idx = normalized.lastIndexOf(marker)
  if (idx === -1) {
    if (normalized.endsWith('/espeak-ng/espeak-ng')) {
      return bin.slice(0, bin.length - '/espeak-ng'.length)
    }
    return null
  }
  return bin.slice(0, idx + '/espeak-ng'.length)
}

function spawnEnv(bin: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  const root = packagedRootFor(bin)
  if (!root) return env
  const lib = join(root, 'lib')
  const data = join(root, 'share', 'espeak-ng-data')
  const binDir = join(root, 'bin')
  if (existsSync(data)) env.ESPEAK_DATA_PATH = data
  env.PATH = `${binDir}${delimiter}${env.PATH ?? ''}`
  if (existsSync(lib)) {
    env.DYLD_LIBRARY_PATH = `${lib}${delimiter}${env.DYLD_LIBRARY_PATH ?? ''}`
    env.LD_LIBRARY_PATH = `${lib}${delimiter}${env.LD_LIBRARY_PATH ?? ''}`
  }
  return env
}

function probeBin(bin: string): boolean {
  if (bin.includes('/') && !existsSync(bin)) return false
  try {
    const probed = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 4000, env: spawnEnv(bin) })
    return !probed.error
  } catch {
    return false
  }
}

function findEspeak(): string | null {
  for (const candidate of espeakLookupCandidates()) {
    if (probeBin(candidate)) return candidate
  }
  try {
    const which = spawnSync('which', ['espeak-ng'], { encoding: 'utf8', timeout: 4000 })
    const path = which.stdout?.trim()
    if (which.status === 0 && path && existsSync(path) && probeBin(path)) return path
  } catch {
    // PATH lookup is best-effort
  }
  return null
}

function espeakBin(): string | null {
  if (cachedBin === undefined) cachedBin = findEspeak()
  return cachedBin
}

export function primePackagedEspeakEnv(): void {
  const bin = espeakBin()
  if (!bin) return
  const env = spawnEnv(bin)
  if (env.PATH) process.env.PATH = env.PATH
  if (env.ESPEAK_DATA_PATH) process.env.ESPEAK_DATA_PATH = env.ESPEAK_DATA_PATH
  if (env.DYLD_LIBRARY_PATH) process.env.DYLD_LIBRARY_PATH = env.DYLD_LIBRARY_PATH
  if (env.LD_LIBRARY_PATH) process.env.LD_LIBRARY_PATH = env.LD_LIBRARY_PATH
}

export function ttsAvailable(): boolean {
  return kokoroReady() || espeakBin() !== null
}

export function cancelTtsQueue(): void {
  epoch += 1
  while (jobs.length > 0) {
    jobs.shift()?.resolve(null)
  }
  if (activeChild && !activeChild.killed) {
    try {
      activeChild.kill('SIGKILL')
    } catch {
      // already gone
    }
  }
}

function captureStdout(text: string, bin: string): Promise<Buffer | null> {
  return new Promise((resolve) => {
    let child: ChildProcess
    try {
      child = spawn(bin, [...ESPEAK_ARGS, text], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: spawnEnv(bin)
      })
    } catch {
      resolve(null)
      return
    }
    activeChild = child
    const chunks: Buffer[] = []
    let settled = false
    const finish = (value: Buffer | null): void => {
      if (settled) return
      settled = true
      if (activeChild === child) activeChild = null
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // hang kill is best-effort
      }
    }, SPAWN_TIMEOUT_MS)
    child.stdout?.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
    })
    child.stderr?.resume()
    child.on('error', () => finish(null))
    child.on('close', (code) => {
      if (code !== 0 && chunks.length === 0) {
        finish(null)
        return
      }
      finish(Buffer.concat(chunks))
    })
  })
}

/** Same as captureStdout with explicit espeak args; strict = a non-zero exit is a failure even with output. */
function captureStdoutWithArgs(
  text: string,
  bin: string,
  args: readonly string[],
  strict: boolean
): Promise<Buffer | null> {
  return new Promise((resolve) => {
    let child: ChildProcess
    try {
      child = spawn(bin, args === ESPEAK_ARGS ? [...ESPEAK_ARGS, text] : [...args, text], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: spawnEnv(bin)
      })
    } catch {
      resolve(null)
      return
    }
    activeChild = child
    const chunks: Buffer[] = []
    let settled = false
    const finish = (value: Buffer | null): void => {
      if (settled) return
      settled = true
      if (activeChild === child) activeChild = null
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // hang kill is best-effort
      }
    }, SPAWN_TIMEOUT_MS)
    child.stdout?.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
    })
    child.stderr?.resume()
    child.on('error', () => finish(null))
    child.on('close', (code) => {
      if (strict && code !== 0) {
        finish(null)
        return
      }
      if (code !== 0 && chunks.length === 0) {
        finish(null)
        return
      }
      finish(Buffer.concat(chunks))
    })
  })
}

export async function synthesizeRadio(text: string, persona?: PersonaVoiceProfile | null): Promise<TtsResult | null> {
  if (isNonDefaultPersonaVoice(persona)) return synthesizePersonaRadio(text, persona)
  const trimmed = text.trim()
  if (!trimmed) return null
  primePackagedEspeakEnv()
  warmupKokoro()
  if (kokoroReady()) {
    const neural = await synthesizeKokoro(trimmed)
    if (neural) return neural
  }
  const bin = espeakBin()
  if (!bin) return null
  try {
    const raw = await captureStdout(trimmed, bin)
    if (!raw || raw.byteLength < 44) return null
    const wav = parsePcm16Wav(raw)
    const floats = int16ToFloat32(wav.pcm)
    const filtered = modulateRadio(floats, { sampleRate: wav.sampleRate, ...DEFAULT_RADIO })
    return { sampleRate: wav.sampleRate, pcm: float32ToInt16(filtered) }
  } catch {
    return null
  }
}

async function pump(): Promise<void> {
  if (pumping) return
  pumping = true
  try {
    while (jobs.length > 0) {
      const job = jobs.shift()
      if (!job) break
      if (job.epoch !== epoch) {
        job.resolve(null)
        continue
      }
      let result: TtsResult | null = null
      try {
        result = job.persona === undefined ? await synthesizeRadio(job.text) : await synthesizeRadio(job.text, job.persona)
      } catch {
        result = null
      }
      job.resolve(job.epoch === epoch ? result : null)
    }
  } finally {
    pumping = false
    if (jobs.length > 0) void pump()
  }
}

/** One utterance at a time. Cancelled jobs resolve null. */
export function enqueueSynthesize(text: string, persona?: PersonaVoiceProfile | null): Promise<TtsResult | null> {
  const trimmed = text.trim()
  if (!trimmed) return Promise.resolve(null)
  const myEpoch = epoch
  return new Promise((resolve) => {
    // Persona captured at enqueue time; the default call (no persona argument) pushes the same job shape as before.
    if (persona === undefined) jobs.push({ text: trimmed, epoch: myEpoch, resolve })
    else jobs.push({ text: trimmed, epoch: myEpoch, resolve, persona })
    void pump()
  })
}

// ---------------------------------------------------------------------------------------------
// Per-persona synthesis (XDE-18 voice lane): only for Avatar / Moss Verdin jobs.
// ---------------------------------------------------------------------------------------------

/** espeak voice variants that failed once (error, non-zero exit, or no audio); not retried. */
const espeakVariantMisses = new Set<string>()

/** Test hook. */
export function resetEspeakVariantMissesForTests(): void {
  espeakVariantMisses.clear()
}

function sameArgs(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

async function espeakWithArgs(text: string, bin: string, args: readonly string[], strict: boolean): Promise<TtsResult | null> {
  try {
    const raw = strict ? await captureStdoutWithArgs(text, bin, args, true) : await captureStdout(text, bin)
    if (!raw || raw.byteLength < 44) return null
    const wav = parsePcm16Wav(raw)
    if (wav.pcm.length === 0) return null
    return { sampleRate: wav.sampleRate, pcm: wav.pcm }
  } catch {
    return null
  }
}

/**
 * Persona espeak fallback. Uses the persona's espeakArgs (Moss Verdin: en+f3); if that variant fails
 * (spawn error, non-zero exit, or no audio) it retries once with the default ESPEAK_ARGS and remembers
 * the miss so later utterances skip straight to the default. The audio then gets the radio filter,
 * exactly as today's espeak fallback, and is marked engine 'espeak' so the renderer plays it as today.
 */
async function personaEspeak(trimmed: string, persona: PersonaVoiceProfile): Promise<TtsResult | null> {
  const bin = espeakBin()
  if (!bin) return null
  let wav: TtsResult | null = null
  const variant = persona.espeakArgs
  const key = variant.join('\u0000')
  if (!sameArgs(variant, ESPEAK_ARGS) && !espeakVariantMisses.has(key)) {
    wav = await espeakWithArgs(trimmed, bin, variant, true)
    if (!wav) {
      espeakVariantMisses.add(key)
      console.error(`Ordis espeak-ng voice ${variant[1] ?? '?'} unavailable; using the default fallback voice for ${persona.id}`)
    }
  }
  if (!wav) wav = await espeakWithArgs(trimmed, bin, ESPEAK_ARGS, false)
  if (!wav) return null
  const floats = int16ToFloat32(wav.pcm)
  const filtered = modulateRadio(floats, { sampleRate: wav.sampleRate, ...DEFAULT_RADIO })
  return { sampleRate: wav.sampleRate, pcm: float32ToInt16(filtered), engine: 'espeak' }
}

async function synthesizePersonaRadio(text: string, persona: PersonaVoiceProfile): Promise<TtsResult | null> {
  const trimmed = text.trim()
  if (!trimmed) return null
  primePackagedEspeakEnv()
  warmupKokoro()
  if (kokoroReady()) {
    const neural = await synthesizeKokoro(trimmed, persona)
    if (neural) return { sampleRate: neural.sampleRate, pcm: neural.pcm, engine: 'kokoro' }
  }
  return personaEspeak(trimmed, persona)
}
