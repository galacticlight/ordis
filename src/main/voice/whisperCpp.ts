import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { cpus, tmpdir } from 'node:os'
import { join } from 'node:path'
import { float32ToInt16, writePcm16Wav } from '../../shared/audio/wav'
import { VOICE_SAMPLE_RATE } from '../../shared/voice/pcm'
import {
  DEFAULT_VOICE_IN_WHISPER_MODEL,
  parseVoiceInWhisperModel,
  whisperModelFile,
  type VoiceInWhisperModel
} from '../../shared/voice/whisperModels'

/**
 * whisper.cpp via its `whisper-cli` binary. Metal is used by default on Apple Silicon builds
 * (ggml-org/whisper.cpp README "On Apple Silicon, the inference runs fully on the GPU via Metal").
 * Audio goes to a 0600 temp WAV (whisper-cli reads 16-bit WAV files; `-f -` stdin was tried on
 * the box build and produced no transcript) which is deleted in finally. No network.
 */
export function whisperModelBasename(id: unknown = DEFAULT_VOICE_IN_WHISPER_MODEL): string {
  return whisperModelFile(parseVoiceInWhisperModel(id))
}

/** @deprecated use whisperModelBasename(id); kept as the historical base.en filename. */
export const WHISPER_MODEL_FILE = whisperModelBasename('base.en')
const SPAWN_TIMEOUT_MS = 20_000

export function whisperCliCandidates(resourcesPath?: string, cwd = process.cwd()): string[] {
  const list: string[] = []
  if (process.env.ORDIS_WHISPER_CLI) list.push(process.env.ORDIS_WHISPER_CLI)
  if (resourcesPath) list.push(join(resourcesPath, 'voice-in', 'whisper-cli'))
  list.push(join(cwd, 'vendor', 'voice', 'voice-in', 'whisper-cli'))
  list.push('/opt/homebrew/bin/whisper-cli', '/usr/local/bin/whisper-cli')
  return list
}

export function whisperModelCandidates(
  resourcesPath?: string,
  userData?: string,
  cwd = process.cwd(),
  modelId: VoiceInWhisperModel = DEFAULT_VOICE_IN_WHISPER_MODEL
): string[] {
  const file = whisperModelFile(parseVoiceInWhisperModel(modelId))
  const list: string[] = []
  // Absolute path override, if the file is actually present. Never fetched.
  if (process.env.ORDIS_WHISPER_MODEL) list.push(process.env.ORDIS_WHISPER_MODEL)
  if (resourcesPath) list.push(join(resourcesPath, 'voice-in', file))
  if (userData) list.push(join(userData, 'voice-in', file))
  list.push(join(cwd, 'vendor', 'voice', 'voice-in', file))
  return list
}

function runnable(bin: string): boolean {
  if (!existsSync(bin)) return false
  try {
    const probe = spawnSync(bin, ['-h'], { encoding: 'utf8', timeout: 4000 })
    return !probe.error
  } catch {
    return false
  }
}

export function findWhisperCli(resourcesPath?: string): string | null {
  return whisperCliCandidates(resourcesPath).find(runnable) ?? null
}

export function findWhisperModel(
  resourcesPath?: string,
  userData?: string,
  modelId: VoiceInWhisperModel = DEFAULT_VOICE_IN_WHISPER_MODEL,
  cwd = process.cwd()
): string | null {
  return whisperModelCandidates(resourcesPath, userData, cwd, modelId).find((p) => existsSync(p)) ?? null
}

export function defaultWhisperThreads(): number {
  return Math.max(1, Math.min(8, cpus().length - 1))
}

export function whisperArgs(model: string, wavFile: string, threads = defaultWhisperThreads()): string[] {
  return ['-m', model, '-f', wavFile, '-l', 'en', '-nt', '-np', '-t', String(threads)]
}

/** whisper-cli -nt prints one text line per segment. */
export function parseWhisperStdout(stdout: string): string {
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join(' ')
}

export interface WhisperConfig {
  bin: string
  model: string
  scratchDir?: string
  threads?: number
  timeoutMs?: number
}

export function createWhisperStt(config: WhisperConfig): (pcm16k: Float32Array) => Promise<string> {
  const scratch = config.scratchDir ?? join(tmpdir(), 'ordis-voice-in')
  return async (pcm16k) => {
    mkdirSync(scratch, { recursive: true, mode: 0o700 })
    const file = join(scratch, `ptt-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.wav`)
    try {
      writeFileSync(file, writePcm16Wav(float32ToInt16(pcm16k), VOICE_SAMPLE_RATE), { mode: 0o600 })
      const stdout = await runWhisper(config.bin, whisperArgs(config.model, file, config.threads), config.timeoutMs)
      return parseWhisperStdout(stdout)
    } finally {
      rmSync(file, { force: true })
    }
  }
}

function runWhisper(bin: string, args: string[], timeoutMs = SPAWN_TIMEOUT_MS): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    const out: Buffer[] = []
    const err: Buffer[] = []
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error('whisper-cli timed out'))
    }, timeoutMs)
    child.stdout.on('data', (b: Buffer) => out.push(b))
    child.stderr.on('data', (b: Buffer) => err.push(b))
    child.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) {
        reject(new Error(`whisper-cli exited ${code}: ${Buffer.concat(err).toString('utf8').slice(-300)}`))
        return
      }
      resolve(Buffer.concat(out).toString('utf8'))
    })
  })
}
