import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { writeFileAtomic } from '../src/main/atomicWrite'
import { createMemory, parseMemoryJson, rememberNote, serializeMemoryJson } from '@shared/memory/operatorMemory'

let dir = ''
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ordis-atomic-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('writeFileAtomic', () => {
  it('creates then replaces a file and leaves no temp file', () => {
    const file = join(dir, 'tasks.json')
    writeFileAtomic(file, '[1]')
    writeFileAtomic(file, '[1,2]')
    expect(readFileSync(file, 'utf8')).toBe('[1,2]')
    expect(readdirSync(dir)).toEqual(['tasks.json'])
  })

  it('creates secrets owner-only from the first byte', () => {
    if (process.platform === 'win32') return
    const file = join(dir, 'secrets.json')
    writeFileAtomic(file, '{}', 0o600)
    expect(statSync(file).mode & 0o777).toBe(0o600)
  })

  it('keeps the previous file intact when the write fails', () => {
    const file = join(dir, 'memory.json')
    writeFileAtomic(file, 'old')
    expect(() => writeFileAtomic(file, 123 as unknown as string)).toThrow()
    expect(readFileSync(file, 'utf8')).toBe('old')
    expect(readdirSync(dir)).toEqual(['memory.json'])
  })

  it('cleans up the temp file when the rename fails', () => {
    const target = join(dir, 'blocked')
    mkdirSync(target)
    expect(() => writeFileAtomic(target, 'x')).toThrow()
    expect(readdirSync(dir)).toEqual(['blocked'])
  })

  it('round-trips operator memory through the store write path', () => {
    const file = join(dir, 'memory.json')
    const memory = rememberNote(createMemory(), 'foundry is loud')
    writeFileAtomic(file, serializeMemoryJson(memory))
    expect(parseMemoryJson(readFileSync(file, 'utf8')).notes).toContain('foundry is loud')
  })

  it('store.ts routes every user-data write through it', () => {
    const store = readFileSync(join(process.cwd(), 'src/main/store.ts'), 'utf8')
    expect(store).not.toMatch(/\bwriteFileSync\b/)
    expect(store.match(/writeFileAtomic\(/g)?.length).toBe(5)
  })
})

describe('writeFileAtomic temp file and mode (QA N2/N3)', () => {
  it('opens the temp file exclusively at 0600 with a random name, then applies the requested mode', () => {
    const src = readFileSync(join(process.cwd(), 'src/main/atomicWrite.ts'), 'utf8')
    expect(src).toContain("openSync(tmp, 'wx', 0o600)")
    expect(src).toContain('randomBytes(')
    expect(src).not.toContain('process.pid')
    expect(src.indexOf('fchmodSync(fd, mode)')).toBeGreaterThan(src.indexOf("openSync(tmp, 'wx'"))
    expect(src.indexOf('fchmodSync(fd, mode)')).toBeLessThan(src.indexOf('renameSync(tmp, file)'))
  })

  it('the final file gets exactly the requested mode, whatever the default umask', () => {
    if (process.platform === 'win32') return
    const old = process.umask(0o077)
    try {
      const open = join(dir, 'settings.json')
      const priv = join(dir, 'tasks.json')
      writeFileAtomic(open, '{}')
      writeFileAtomic(priv, '[]', 0o600)
      expect(statSync(open).mode & 0o777).toBe(0o644)
      expect(statSync(priv).mode & 0o777).toBe(0o600)
    } finally {
      process.umask(old)
    }
  })

  it('two writes use different temp names and a stale same-pid temp is never reused', () => {
    if (process.platform === 'win32') return
    const file = join(dir, 'a.json')
    const stale = `${file}.${process.pid}.tmp`
    writeFileSync(stale, 'stale', { mode: 0o644 })
    writeFileAtomic(file, 'fresh', 0o600)
    expect(readFileSync(file, 'utf8')).toBe('fresh')
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(readFileSync(stale, 'utf8')).toBe('stale')
  })

  it('store.ts writes tasks.json at 0600 and tightens an existing one on load', () => {
    const store = readFileSync(join(process.cwd(), 'src/main/store.ts'), 'utf8')
    expect(store).toContain('writeFileAtomic(tasksFile(), JSON.stringify(tasks, null, 2), PRIVATE_FILE_MODE)')
    expect(store).toMatch(/loadTasks[\s\S]*?ensurePrivateFileAndSidecars\(tasksFile\(\)\)/)
  })
})
