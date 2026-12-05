import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createMemory, serializeMemoryJson } from '@shared/memory/operatorMemory'
import {
  addProposals,
  confirmProposal,
  handleProposalTurn,
  isConfirmProposalQuery,
  isRejectProposalQuery,
  parseProposalsJson,
  PROPOSALS_CAP,
  proposalPrompt,
  proposalsFromModelOutput,
  proposalsFromUtterance,
  rejectProposal,
  serializeProposalsJson,
  type MemoryProposal
} from '@shared/memory/proposals'
import { loadProposalsFile, saveProposalsFile } from '../src/main/proposalsStore'

const root = join(__dirname, '..')
let n = 0
const id = () => `p${++n}`
let dir = ''
beforeEach(() => {
  n = 0
  dir = mkdtempSync(join(tmpdir(), 'ordis-proposals-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('regex capture becomes a proposal source', () => {
  it('turns implicit statements into proposals without touching memory', () => {
    const memory = createMemory()
    const snapshot = serializeMemoryJson(memory)
    expect(proposalsFromUtterance(memory, 'I like jazz records.', 1, id)).toMatchObject([
      { kind: 'like', text: 'jazz records', source: 'regex', utterance: 'I like jazz records.' }
    ])
    expect(proposalsFromUtterance(memory, "I can't stand cold coffee", 1, id)[0]).toMatchObject({ kind: 'dislike' })
    expect(proposalsFromUtterance(memory, 'I work nights at the foundry', 1, id)[0]).toMatchObject({
      kind: 'fact',
      key: 'work',
      text: 'nights at the foundry'
    })
    expect(serializeMemoryJson(memory)).toBe(snapshot)
    expect(memory.likes).toEqual([])
  })

  it('proposes nothing for ordinary chat or things already remembered', () => {
    expect(proposalsFromUtterance(createMemory(), 'what time is it', 1, id)).toEqual([])
    expect(proposalsFromUtterance(createMemory({ likes: ['jazz'] }), 'I like jazz', 1, id)).toEqual([])
  })
})

describe('confirm is the only path into memory', () => {
  const p: MemoryProposal = { id: 'a', kind: 'like', text: 'jazz', source: 'regex', createdAt: 1, utterance: 'I like jazz' }

  it('confirm applies and removes; reject removes without applying; unknown id is a no-op', () => {
    const memory = createMemory()
    const confirmed = confirmProposal({ memory, pending: [p] }, 'a')
    expect(confirmed.memory.likes).toEqual(['jazz'])
    expect(confirmed.pending).toEqual([])
    expect(memory.likes).toEqual([])
    expect(rejectProposal([p], 'a')).toEqual([])
    const miss = confirmProposal({ memory, pending: [p] }, 'nope')
    expect(miss.applied).toBeNull()
    expect(miss.memory).toBe(memory)
  })

  it('fact proposals set the key', () => {
    const fact: MemoryProposal = { ...p, id: 'f', kind: 'fact', key: 'work', text: 'nights' }
    expect(confirmProposal({ memory: createMemory(), pending: [fact] }, 'f').memory.facts.work).toBe('nights')
  })

  it('addProposals dedupes, skips items already in memory, and caps', () => {
    const memory = createMemory({ likes: ['tea'] })
    const tea = { ...p, id: 't', text: 'Tea' }
    expect(addProposals([p], [{ ...p, id: 'b', text: ' JAZZ ' }, tea], memory)).toEqual([p])
    const many = Array.from({ length: PROPOSALS_CAP + 5 }, (_, i) => ({ ...p, id: `m${i}`, text: `thing ${i}` }))
    const capped = addProposals([], many)
    expect(capped).toHaveLength(PROPOSALS_CAP)
    expect(capped.at(-1)?.id).toBe(`m${PROPOSALS_CAP + 4}`)
  })
})

describe('chat confirm / reject', () => {
  const jazz: MemoryProposal = { id: 'j', kind: 'like', text: 'jazz', source: 'regex', createdAt: 1, utterance: '' }
  const tea: MemoryProposal = { ...jazz, id: 't', text: 'tea' }

  it.each(['log it', 'Yes, save that.', 'keep it', 'confirm', 'log them all'])('"%s" confirms', (t) => {
    expect(isConfirmProposalQuery(t)).toBe(true)
  })
  it.each(['discard', "No, don't save that", 'reject it', 'drop them all'])('"%s" rejects', (t) => {
    expect(isRejectProposalQuery(t)).toBe(true)
  })
  it.each(['save the timer for later please', 'I like logs', 'remember that I like tea'])('"%s" is neither', (t) => {
    expect(isConfirmProposalQuery(t) || isRejectProposalQuery(t)).toBe(false)
  })

  it('does nothing when nothing is pending', () => {
    const r = handleProposalTurn('log it', { memory: createMemory(), pending: [] })
    expect(r.handled).toBe(false)
  })

  it('"log it" confirms only the most recent; "log them all" confirms everything', () => {
    const one = handleProposalTurn('log it', { memory: createMemory(), pending: [jazz, tea] })
    expect(one.memory.likes).toEqual(['tea'])
    expect(one.pending).toEqual([jazz])
    expect(one.memoryChanged).toBe(true)
    const all = handleProposalTurn('log them all', { memory: createMemory(), pending: [jazz, tea] })
    expect(all.memory.likes).toEqual(['jazz', 'tea'])
    expect(all.pending).toEqual([])
  })

  it('"discard" drops the latest and never changes memory', () => {
    const memory = createMemory()
    const r = handleProposalTurn('discard', { memory, pending: [jazz, tea] })
    expect(r.memory).toBe(memory)
    expect(r.memoryChanged).toBe(false)
    expect(r.pending).toEqual([jazz])
  })

  it('prompt names the proposal and the reply phrases', () => {
    expect(proposalPrompt([jazz])).toBe('Shall Ordis log that you like jazz, Operator? Say "log it" or "discard".')
  })
})

describe('model proposal contract (extraction call not wired yet)', () => {
  it('keeps valid items, drops malformed, over-long, keyless facts, and known items', () => {
    const memory = createMemory({ likes: ['tea'] })
    const out = proposalsFromModelOutput(
      [
        { kind: 'like', text: 'jazz' },
        { kind: 'like', text: 'tea' },
        { kind: 'fact', text: 'Harbinger' },
        { kind: 'fact', key: 'ship', text: 'Harbinger' },
        { kind: 'password', text: 'x' },
        { kind: 'note', text: 'x'.repeat(201) },
        null
      ],
      memory,
      'u',
      1,
      id
    )
    expect(out.map((p) => [p.kind, p.text, p.source])).toEqual([
      ['like', 'jazz', 'model'],
      ['fact', 'Harbinger', 'model']
    ])
    expect(proposalsFromModelOutput('not an array', memory, 'u', 1, id)).toEqual([])
  })
})

describe('proposals.json store', () => {
  const p: MemoryProposal = { id: 'a', kind: 'fact', key: 'work', text: 'nights', source: 'regex', createdAt: 1, utterance: 'I work nights' }

  it('round-trips through a fresh load, 0600, no temp file', () => {
    const file = join(dir, 'proposals.json')
    saveProposalsFile(file, [p])
    expect(loadProposalsFile(file)).toEqual([p])
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(readdirSync(dir)).toEqual(['proposals.json'])
    expect(JSON.parse(readFileSync(file, 'utf8')).version).toBe(1)
  })

  it('quarantines a corrupt file and starts empty', () => {
    const file = join(dir, 'proposals.json')
    writeFileSync(file, '{"proposals":[{"id":')
    expect(loadProposalsFile(file, 9)).toEqual([])
    expect(readdirSync(dir)).toEqual(['proposals.json.corrupt-9'])
  })

  it('drops malformed entries', () => {
    const raw = JSON.stringify({ version: 1, proposals: [p, { id: 'b', kind: 'fact', text: 'no key', source: 'regex' }, { id: 'c' }] })
    expect(parseProposalsJson(raw)).toEqual([p])
    expect(parseProposalsJson(serializeProposalsJson([p]))).toEqual([p])
  })
})

describe('main wiring (source guard; Electron not launched)', () => {
  const main = readFileSync(join(root, 'src/main/index.ts'), 'utf8')
  const preload = readFileSync(join(root, 'src/preload/index.ts'), 'utf8')
  const html = readFileSync(join(root, 'src/renderer/settings.html'), 'utf8')

  it('the live path no longer writes implicit captures straight into memory', () => {
    expect(main).not.toContain('ingestOperatorUtterance')
    expect(main).toContain('proposalsFromUtterance(memory, trimmed')
  })

  it('every saveMemory call sits in an explicit-command or confirm context', () => {
    const lines = main.split('\n')
    const sites = lines.flatMap((l, i) => (l.includes('saveMemory(memory)') ? [i] : []))
    for (const i of sites) {
      const ctx = lines.slice(Math.max(0, i - 6), i + 1).join('\n')
      expect(ctx).toMatch(/habitat\.handled|proposalTurn\.memoryChanged|forgetTurn\.memoryChanged|cancelTurn\.handled|result\.applied|function persist/)
    }
    expect(sites.length).toBeGreaterThan(0)
  })

  it('IPC, preload and Settings expose list / confirm / reject', () => {
    for (const ch of ['proposals:list', 'proposals:confirm', 'proposals:reject']) {
      expect(main).toContain(`ipcMain.handle('${ch}'`)
      expect(preload).toContain(`'${ch}'`)
    }
    expect(html).toContain('id="proposals"')
  })
})
