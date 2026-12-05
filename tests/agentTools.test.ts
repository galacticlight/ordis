import { describe, expect, it } from 'vitest'
import { createHabitatReadTools } from '@shared/agent/habitatTools'
import { buildToolRegistry, selectChatMode } from '@shared/agent/toolset'
import { describeProvider } from '@shared/llm/chain'
import { chatCompletionsBody } from '@shared/llm/openaiCompatible'
import { DEFAULT_SETTINGS } from '@shared/types'
import type { HabitatTask } from '@shared/habitat/tasks'
import type { ToolDefinition } from '@shared/agent/types'

const NOW = Date.UTC(2026, 11, 5, 18, 0, 0)
const tasks: HabitatTask[] = [
  { id: 'a', kind: 'timer', dueAt: NOW + 25 * 60_000, prompt: 'laundry', createdAt: NOW },
  { id: 'b', kind: 'timer', dueAt: NOW + 3 * 60_000, prompt: 'tea', createdAt: NOW },
  { id: 'c', kind: 'reminder', dueAt: NOW + 60 * 60_000, prompt: 'stand up', createdAt: NOW, recurrence: { cadence: 'daily', hour: 9, minute: 0 } }
]
const deps = (list: HabitatTask[] = tasks) => ({ snapshot: () => list, now: () => NOW })
const run = async (name: string, list?: HabitatTask[]): Promise<string> => {
  const tool = createHabitatReadTools(deps(list)).find((t) => t.name === name)!
  return (await tool.execute({}, {})).content
}

describe('list_timers / list_reminders', () => {
  it('lists timers soonest first and never lists reminders', async () => {
    const text = await run('list_timers')
    expect(text).toContain('2 timers pending')
    expect(text.indexOf('tea')).toBeLessThan(text.indexOf('laundry'))
    expect(text).toContain('tea: in 3 minutes')
    expect(text).not.toContain('stand up')
  })

  it('lists reminders with cadence and never lists timers', async () => {
    const text = await run('list_reminders')
    expect(text).toContain('1 reminder pending')
    expect(text).toContain('stand up: every morning at 9am')
    expect(text).not.toContain('tea')
  })

  it('says so when nothing is pending', async () => {
    expect(await run('list_timers', [])).toBe('No timers are pending.')
    expect(await run('list_reminders', [])).toBe('No reminders are pending.')
  })

  it('is read-only: the task list is not mutated', async () => {
    const before = JSON.stringify(tasks)
    await run('list_timers')
    await run('list_reminders')
    expect(JSON.stringify(tasks)).toBe(before)
  })
})

describe('buildToolRegistry (v1 allowlist and file-tool gate)', () => {
  const fileTool = (effect: 'read' | 'write' = 'read'): ToolDefinition => ({
    name: 'list_dir', description: 'List a folder under an allowlisted root.', inputSchema: { type: 'object' }, effect,
    execute: async () => ({ ok: true, content: '' })
  })
  const harbor = describeProvider('harbor', 'https://api.x.ai/v1')
  const local = describeProvider('local', 'http://127.0.0.1:9931/v1')
  const offline = describeProvider('offline')

  it('v1 ships exactly two tools, both read, and no write-effect tool', () => {
    const registry = buildToolRegistry({ ...deps(), provider: local })
    expect(registry.names()).toEqual(['list_timers', 'list_reminders'])
    expect(registry.mcpDescriptors().every((d) => d.annotations.readOnlyHint)).toBe(true)
    expect(registry.openAiTools({ effect: 'write' })).toEqual([])
  })

  it('descriptors encode the Dev CEO rule: Harbor is not loopback, local and offline are', () => {
    expect(harbor).toEqual({ tier: 'harbor', loopback: false })
    expect(local).toEqual({ tier: 'local', loopback: true })
    expect(offline).toEqual({ tier: 'offline', loopback: true })
    expect(describeProvider('local', 'https://example.com/v1').loopback).toBe(false)
  })

  it('Harbor descriptor: file tools are NOT registered', () => {
    const registry = buildToolRegistry({ ...deps(), provider: harbor, fileTools: [fileTool()] })
    expect(registry.names()).toEqual(['list_timers', 'list_reminders'])
    expect(registry.lookup('list_dir')).toBeUndefined()
  })

  it('local and offline descriptors: file tools are registered', () => {
    for (const provider of [local, offline]) {
      const registry = buildToolRegistry({ ...deps(), provider, fileTools: [fileTool()] })
      expect(registry.names()).toContain('list_dir')
    }
  })

  it('refuses a write-effect tool through this entry point, even on a loopback provider', () => {
    expect(() => buildToolRegistry({ ...deps(), provider: local, fileTools: [fileTool('write')] })).toThrow(/only read tools/)
  })
})

describe('setting off = existing path unchanged', () => {
  it('agentToolsEnabled defaults to false and selects the plain path', () => {
    expect(DEFAULT_SETTINGS.agentToolsEnabled).toBe(false)
    expect(selectChatMode(DEFAULT_SETTINGS)).toBe('plain')
    expect(selectChatMode({})).toBe('plain')
    expect(selectChatMode({ agentToolsEnabled: 'yes' as never })).toBe('plain')
    expect(selectChatMode({ agentToolsEnabled: true })).toBe('agent')
  })

  it('the plain request body has exactly the pre-G2 keys (no tools, no tool_choice)', () => {
    const body = chatCompletionsBody({
      apiBaseUrl: 'http://x/v1', apiKey: 'k', model: 'm', temperature: 0.85, reasoningEffort: 'low',
      messages: [{ role: 'user', content: 'hi' }]
    })
    expect(Object.keys(body).sort()).toEqual(['messages', 'model', 'reasoning_effort', 'stream', 'temperature'])
  })
})
