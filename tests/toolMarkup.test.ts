import { describe, expect, it } from 'vitest'
import { runAgentLoop } from '@shared/agent/loop'
import { createToolExecutor } from '@shared/agent/executor'
import { ToolRegistry } from '@shared/agent/registry'
import type { ChatEvent } from '@shared/llm/openaiCompatible'
import type { WireMessage } from '@shared/llm/toolCalls'
import { hasToolCallMarkup, stripToolCallMarkup, ToolMarkupFilter } from '@shared/llm/toolMarkup'
import { BLANK_REPLY_LINE, isBlankReply, LiveCaptionGuard } from '@shared/personality/engine'
import { guardOutgoing, isClean } from '@shared/personality/traps'

/** Run chunks through a streaming filter, as the app does. */
function streamed(chunks: string[]): string {
  const f = new ToolMarkupFilter()
  return chunks.map((c) => f.push(c)).join('') + f.flush()
}

/** Every way to cut `text` into 1, 2 or 3 chunks. */
function* splits(text: string): Generator<string[]> {
  yield [text]
  for (let i = 1; i < text.length; i++) {
    yield [text.slice(0, i), text.slice(i)]
    for (let j = i + 1; j < text.length; j++) yield [text.slice(0, i), text.slice(i, j), text.slice(j)]
  }
}

// Real leaked shape from /workspace/ordis-research/EVAL-BEFORE-AFTER-2026-12-12.md section 5 (D-2): Qwen 0.5B, final
// round without tools, "<tool_call> {"name": "read_text_file", …} </tool_call>" as the whole final text (F03 x5, F02, F08).
const LEAK_F03 = '<tool_call> {"name": "read_text_file", "arguments": {"path": "notes/shopping.md"}} </tool_call>'
const LEAK_MULTILINE = '<tool_call>\n{\n  "name": "read_text_file",\n  "arguments": {"path": "C:/Path/to/shopping.md"}\n}\n</tool_call>'

describe('stripToolCallMarkup (whole string)', () => {
  it('drops a standalone block, with or without spaces and newlines inside', () => {
    expect(stripToolCallMarkup(LEAK_F03)).toBe('')
    expect(stripToolCallMarkup(LEAK_MULTILINE)).toBe('')
    expect(stripToolCallMarkup('<tool_call>{"name":"list_timers"}</tool_call>')).toBe('')
  })

  it('drops an inline block and leaves one clean space', () => {
    expect(stripToolCallMarkup('Let me look. <tool_call>{"name":"x"}</tool_call> One moment.')).toBe('Let me look. One moment.')
    expect(stripToolCallMarkup('Checking.\n<tool_call>{"name":"x"}</tool_call>')).toBe('Checking.\n')
    expect(stripToolCallMarkup('<tool_call>{"name":"x"}</tool_call> Done.')).toBe('Done.')
  })

  it('drops several blocks and keeps the prose between them', () => {
    const text = 'A <tool_call>{"n":1}</tool_call> B <tool_call>{"n":2}</tool_call> C'
    expect(stripToolCallMarkup(text)).toBe('A B C')
    expect(stripToolCallMarkup('<tool_call>{}</tool_call><tool_call>{}</tool_call>')).toBe('')
  })

  it('accepts attributes, odd spacing and any letter case in the tags', () => {
    expect(stripToolCallMarkup('x <tool_call name="read_text_file" id=1>{"a":1}</tool_call> y')).toBe('x y')
    expect(stripToolCallMarkup('x < tool_call >{"a":1}</ tool_call > y')).toBe('x y')
    expect(stripToolCallMarkup('x <TOOL_CALL>{"a":1}</Tool_Call> y')).toBe('x y')
  })

  it('an unclosed block (cut off by max_tokens) is dropped to the end of the text', () => {
    expect(stripToolCallMarkup('Sure. <tool_call>{"name": "read_text_file", "argum')).toBe('Sure. ')
    expect(stripToolCallMarkup('<tool_call>')).toBe('')
    expect(stripToolCallMarkup('Sure. <tool_call')).toBe('Sure. ')
    expect(stripToolCallMarkup('Sure. <tool_call name="x"')).toBe('Sure. ')
    expect(stripToolCallMarkup('Sure. <tool_ca')).toBe('Sure. ')
  })

  it('a stray closing tag is dropped', () => {
    expect(stripToolCallMarkup('done </tool_call> really')).toBe('done really')
  })

  it('ordinary angle brackets and look-alike tags are untouched', () => {
    for (const text of [
      '2 < 3 and a > b',
      'if x<y then y>x',
      'use <b>bold</b> or <tool> or <tools>',
      'the <tool_caller> role',
      'a <',
      'a <t',
      'a </',
      'arrows <- and -> and <=>',
      'List<string> and Map<K, V>',
      'ends with <'
    ]) {
      expect(stripToolCallMarkup(text), text).toBe(text)
    }
  })

  it('hasToolCallMarkup reports opening and closing tags only', () => {
    expect(hasToolCallMarkup(LEAK_F03)).toBe(true)
    expect(hasToolCallMarkup('x </tool_call>')).toBe(true)
    expect(hasToolCallMarkup('2 < 3')).toBe(false)
  })
})

describe('ToolMarkupFilter (streaming)', () => {
  it('the tag split across chunks never leaks: <tool_ + call>{...}</to + ol_call>', () => {
    const f = new ToolMarkupFilter()
    const out = [
      f.push('Okay. <tool_'),
      f.push('call>{"name": "list_timers", "arguments": {}}</to'),
      f.push('ol_call>'),
      f.push(' All set.'),
      f.flush()
    ]
    expect(out.join('')).toBe('Okay. All set.')
    for (const piece of out) expect(piece).not.toMatch(/tool|<|\{/)
  })

  it('holds back only a possible tag start, so ordinary text still streams at once', () => {
    const f = new ToolMarkupFilter()
    expect(f.push('Tea in three minutes.')).toBe('Tea in three minutes.')
    expect(f.push(' Then <')).toBe(' Then ')
    expect(f.push(' 5 minutes')).toBe('< 5 minutes')
    expect(f.flush()).toBe('')
  })

  it('a held "<" at the end of the stream is released as text', () => {
    expect(streamed(['a ', '<'])).toBe('a <')
    expect(streamed(['2 ', '<', ' 3'])).toBe('2 < 3')
  })

  it('property: every 1-, 2- and 3-way chunk split gives the same text as the whole string', () => {
    const samples = [
      LEAK_F03,
      LEAK_MULTILINE,
      'Sure. <tool_call name="a">{"x":1}</tool_call> Next <tool_call>{"y":2}</tool_call> end',
      'Sure. <tool_call>{"name": "read_text_file", "argum',
      '2 < 3 and a > b < c',
      'x </tool_call> y',
      'prose <TOOL_CALL>{"q":"a < b"}</TOOL_CALL>.'
    ]
    for (const text of samples) {
      const whole = stripToolCallMarkup(text)
      for (const chunks of splits(text)) {
        const got = streamed(chunks)
        expect(got, JSON.stringify(chunks)).toBe(whole)
        expect(hasToolCallMarkup(got)).toBe(false)
      }
    }
  })

  it('never emits a partial tag even one character at a time', () => {
    const f = new ToolMarkupFilter()
    let out = ''
    for (const ch of 'Hi. ' + LEAK_MULTILINE + ' Bye.') {
      const piece = f.push(ch)
      expect(piece).not.toMatch(/tool|\{|"/)
      out += piece
    }
    out += f.flush()
    expect(out).toBe('Hi. Bye.')
  })

  it('a very long unterminated look-alike is released as text instead of being held forever', () => {
    const f = new ToolMarkupFilter()
    const long = '<tool_call ' + 'x'.repeat(2000)
    expect(f.push(long).length).toBe(long.length)
  })
})

describe('runAgentLoop drops tool_call markup from text (eval D-2)', () => {
  const registry = new ToolRegistry().register({
    name: 'list_timers', description: 'd', inputSchema: { type: 'object' }, effect: 'read',
    execute: async () => ({ ok: true, content: 'tea in 3 minutes' })
  })
  const executor = createToolExecutor({ registry })
  const messages: WireMessage[] = [{ role: 'user', content: 'what timers do I have' }]
  const toolCall: ChatEvent = { type: 'tool_calls', finishReason: 'tool_calls', calls: [{ id: 'c1', name: 'list_timers', argumentsRaw: '{}', args: {} }] }
  const text = (t: string): ChatEvent => ({ type: 'text', text: t })
  function scripted(turns: ChatEvent[][]) {
    const seen: { messages: WireMessage[]; useTools: boolean }[] = []
    let i = 0
    const stream = (m: WireMessage[], useTools: boolean): AsyncIterable<ChatEvent> => {
      seen.push({ messages: [...m], useTools })
      const turn = turns[Math.min(i++, turns.length - 1)]
      return (async function* () { for (const e of turn) yield e })()
    }
    return { stream, seen }
  }

  it('the final tool-less round that is only markup yields an empty reply and no onText call', async () => {
    const s = scripted([[toolCall], [text('<tool_call> {"name": "read_text_file", "arguments": {"path": "x"}} </tool_call>')]])
    const shown: string[] = []
    const r = await runAgentLoop({ stream: s.stream, executor, messages, maxIterations: 1, onText: (t) => shown.push(t) })
    expect(r.stopReason).toBe('max_iterations')
    expect(s.seen.map((x) => x.useTools)).toEqual([true, false])
    expect(r.text).toBe('')
    expect(shown).toEqual([])
    expect(isBlankReply(r.text)).toBe(true)
  })

  it('markup split across stream events is removed from both the live text and the returned text', async () => {
    const s = scripted([[text('Tea in three. <tool_'), text('call>{"name":"list_timers"}</to'), text('ol_call>')]])
    const shown: string[] = []
    const r = await runAgentLoop({ stream: s.stream, executor, messages, onText: (t) => shown.push(t) })
    expect(r.stopReason).toBe('final')
    expect(r.text.trim()).toBe('Tea in three.')
    expect(shown.join('')).toBe(r.text)
    expect(hasToolCallMarkup(r.text)).toBe(false)
  })

  it('markup next to a structured call is not replayed to the model, and is never run as a tool', async () => {
    const s = scripted([
      [text('Looking. <tool_call>{"name":"set_timer","arguments":{}}</tool_call>'), toolCall],
      [text('Tea in three.')]
    ])
    const r = await runAgentLoop({ stream: s.stream, executor, messages })
    expect(r.records.map((x) => x.name)).toEqual(['list_timers'])
    const replayed = JSON.stringify(s.seen[1].messages)
    expect(replayed).not.toContain('tool_call>')
    expect(replayed).not.toContain('set_timer')
    expect(r.text).toBe('Tea in three.')
  })

  it('an unclosed block at the end of a round is dropped', async () => {
    const s = scripted([[text('Answer. <tool_call>{"name": "read_te')]])
    const r = await runAgentLoop({ stream: s.stream, executor, messages })
    expect(r.text.trim()).toBe('Answer.')
  })

  it('text held back at the end of a round (a trailing "<") is released, not lost', async () => {
    const s = scripted([[text('Is 2 '), text('<')]])
    const shown: string[] = []
    const r = await runAgentLoop({ stream: s.stream, executor, messages, onText: (t) => shown.push(t) })
    expect(r.text).toBe('Is 2 <')
    expect(shown.join('')).toBe('Is 2 <')
  })

  it('plain text and angle brackets pass through unchanged', async () => {
    const s = scripted([[text('3 < 5 and '), text('5 > 3.')]])
    const r = await runAgentLoop({ stream: s.stream, executor, messages })
    expect(r.text).toBe('3 < 5 and 5 > 3.')
  })
})

describe('LiveCaptionGuard (plain chat path) drops tool_call markup', () => {
  it('tokens, the spoken text and the done chunk never contain the markup, even split across pushes', () => {
    const live = new LiveCaptionGuard()
    const chunks = [
      ...live.push('Tea in three minutes. <tool_'),
      ...live.push('call>{"name": "list_timers"}</tool'),
      ...live.push('_call> Anything else?'),
      ...live.finish()
    ]
    const shown = chunks.map((c) => c.value).join('|')
    expect(shown).not.toMatch(/tool_call|\{|"name"/)
    expect(live.text).toBe('Tea in three minutes. Anything else?')
  })

  it('a reply that is only markup leaves empty text', () => {
    const live = new LiveCaptionGuard()
    const chunks = [...live.push(LEAK_F03), ...live.finish()]
    expect(live.text).toBe('')
    expect(chunks.every((c) => c.type === 'done' && c.value === '')).toBe(true)
    expect(isBlankReply(live.text)).toBe(true)
  })

  it('ordinary angle brackets still reach the caption', () => {
    const live = new LiveCaptionGuard()
    live.push('That is 2 < 3 and a > b. ')
    live.finish()
    expect(live.text).toBe('That is 2 < 3 and a > b. ')
  })
})

describe('blank live reply', () => {
  it('isBlankReply is true for empty and whitespace-only text only', () => {
    expect(isBlankReply('')).toBe(true)
    expect(isBlankReply(' \n\t ')).toBe(true)
    expect(isBlankReply('.')).toBe(false)
  })

  it('the fallback line is short, clean and unchanged by the outgoing guard', () => {
    expect(BLANK_REPLY_LINE.length).toBeLessThan(80)
    expect(isClean(BLANK_REPLY_LINE)).toBe(true)
    expect(guardOutgoing(BLANK_REPLY_LINE)).toBe(BLANK_REPLY_LINE)
  })

  it('index.ts speaks the fallback when a live reply is blank (static wiring)', async () => {
    const { readFileSync } = await import('node:fs')
    const main = readFileSync('src/main/index.ts', 'utf8')
    expect(main).toContain('if (isBlankReply(full)) speakCanned(BLANK_REPLY_LINE)')
  })
})
