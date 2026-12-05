import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writePcm16Wav } from '../shared/audio/wav'

const SPAWN_TIMEOUT_MS = 30_000

export function osPlaybackCandidates(platform = process.platform): string[] {
  if (platform === 'darwin') return ['/usr/bin/afplay', 'afplay']
  if (platform === 'linux') return ['paplay', 'aplay', '/usr/bin/paplay', '/usr/bin/aplay']
  return []
}

export function playbackArgs(bin: string, file: string): string[] {
  const name = (bin.split(/[/\\]/).pop() ?? bin).toLowerCase()
  if (name === 'aplay') return ['-q', file]
  return [file]
}

export function playbackWavDir(userData?: string): string {
  const root = userData && userData.length > 0 ? userData : tmpdir()
  return join(root, 'tts-playback')
}

function defaultProbe(bin: string): boolean {
  try {
    if (bin.includes('/') && !existsSync(bin)) return false
    if (bin.includes('/')) return true
    const which = spawnSync('which', [bin], { encoding: 'utf8', timeout: 3000 })
    return which.status === 0 && Boolean(which.stdout?.trim())
  } catch (error) {
    console.error('Ordis playback probe failed', error)
    return false
  }
}

export function resolvePlaybackBin(
  platform = process.platform,
  probe: (bin: string) => boolean = defaultProbe
): string | null {
  for (const bin of osPlaybackCandidates(platform)) {
    if (probe(bin)) return bin
  }
  return null
}

/** Timeout scales with the clip: a joined multi-sentence buffer can be far longer than one sentence. */
export function playbackTimeoutMs(samples: number, sampleRate: number): number {
  const seconds = sampleRate > 0 ? samples / sampleRate : 0
  return Math.max(SPAWN_TIMEOUT_MS, Math.ceil(seconds * 1000) + 10_000)
}

function runPlayer(
  bin: string,
  file: string,
  timeoutMs: number
): { promise: Promise<void>; stop: () => void; stopped: () => boolean } {
  let child: ReturnType<typeof spawn> | null = null
  let stoppedFlag = false
  let finishNow: () => void = () => undefined
  const promise = new Promise<void>((resolve, reject) => {
    try {
      child = spawn(bin, playbackArgs(bin, file), { stdio: ['ignore', 'ignore', 'pipe'] })
    } catch (error) {
      reject(error)
      return
    }
    const proc = child
    let settled = false
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else resolve()
    }
    finishNow = () => finish()
    const timer = setTimeout(() => {
      try {
        proc.kill('SIGKILL')
      } catch {
        // hang kill is best-effort
      }
      finish(new Error(`Ordis playback ${bin} timed out`))
    }, timeoutMs)
    proc.stderr?.resume()
    proc.on('error', (error) => finish(error instanceof Error ? error : new Error(String(error))))
    proc.on('close', (code) => {
      if (stoppedFlag || code === 0) {
        finish()
        return
      }
      finish(new Error(`Ordis playback ${bin} exited ${code}`))
    })
  })
  return {
    promise,
    stopped: () => stoppedFlag,
    stop: () => {
      if (stoppedFlag) return
      stoppedFlag = true
      try {
        child?.kill('SIGKILL')
      } catch {
        // already gone
      }
      finishNow()
    }
  }
}

export interface OsPlayback {
  /** Resolves when the player exits, is stopped, or fails (failures are logged, never thrown). */
  done: Promise<void>
  /** Kill the player now (barge-in / cancel). Safe to call twice. */
  stop: () => void
}

/**
 * Start OS-level playback now (no internal chain: the speech queue orders clips) that does not
 * depend on renderer Autoplay. Returns null if no player was found or the wav could not be written.
 */
export function startOsPlayback(pcm: Int16Array, sampleRate: number, userData?: string): OsPlayback | null {
  const bin = resolvePlaybackBin()
  if (!bin) {
    console.error('Ordis playback: no afplay/paplay/aplay found; main-process speakers silent')
    return null
  }
  if (pcm.length === 0 || sampleRate < 1) {
    console.error('Ordis playback: empty PCM, skipping')
    return null
  }
  const dir = playbackWavDir(userData)
  try {
    mkdirSync(dir, { recursive: true })
  } catch (error) {
    console.error('Ordis playback: could not create wav dir', error)
    return null
  }
  const file = join(dir, `ordis-${Date.now()}-${Math.random().toString(16).slice(2, 10)}.wav`)
  try {
    writeFileSync(file, writePcm16Wav(pcm, sampleRate))
  } catch (error) {
    console.error('Ordis playback: could not write wav', error)
    return null
  }
  const run = runPlayer(bin, file, playbackTimeoutMs(pcm.length, sampleRate))
  const done = run.promise
    .catch((error) => {
      if (!run.stopped()) console.error('Ordis playback failed', error)
    })
    .finally(() => {
      try {
        unlinkSync(file)
      } catch {
        // leftover wav is non-fatal
      }
    })
  return { done, stop: run.stop }
}
