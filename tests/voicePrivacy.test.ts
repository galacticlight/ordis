import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// "No audio or transcripts leave the device": the voice-in modules must not reach the network.
// (The transcript then enters the existing chat path, which may call Harbor if a key is stored;
// that is documented in docs/decisions/G6-voice-in-enable.md, not hidden.)
const VOICE_DIRS = ['src/shared/voice', 'src/main/voice']
const VOICE_FILES = ['src/renderer/src/pushToTalk.ts']
const NETWORK = /\b(fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon)\s*\(|from ['"]node:(http|https|net|tls|dgram|dns)['"]|require\(['"](http|https|net)['"]\)|https?:\/\//

function files(): string[] {
  const out: string[] = []
  for (const f of VOICE_FILES) {
    if (existsSync(join(process.cwd(), f))) out.push(f)
  }
  for (const dir of VOICE_DIRS) {
    const abs = join(process.cwd(), dir)
    if (!existsSync(abs)) continue
    for (const f of readdirSync(abs)) if (f.endsWith('.ts')) out.push(join(dir, f))
  }
  return out
}

describe('voice-in privacy', () => {
  it('voice-in sources contain no network APIs or URLs', () => {
    const list = files()
    expect(list.length).toBeGreaterThanOrEqual(10)
    for (const f of list) {
      const src = readFileSync(join(process.cwd(), f), 'utf8')
      expect(src, f).not.toMatch(NETWORK)
    }
  })

  it('whisper scratch audio is written 0600 and removed in finally', () => {
    const src = readFileSync(join(process.cwd(), 'src/main/voice/whisperCpp.ts'), 'utf8')
    expect(src).toContain('mode: 0o600')
    expect(src).toMatch(/finally \{\s*rmSync\(file, \{ force: true \}\)/)
  })

  it('model lookup has no download fallback', () => {
    for (const f of ['src/main/voice/sileroVad.ts', 'src/main/voice/whisperCpp.ts']) {
      const src = readFileSync(join(process.cwd(), f), 'utf8')
      expect(src).not.toMatch(/download|huggingface|allowRemote/i)
    }
  })
})
