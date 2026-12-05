import { describe, expect, it } from 'vitest'
import { ToolRegistry } from '@shared/agent/registry'
import { validateArgs } from '@shared/agent/validate'
import type { ToolDefinition } from '@shared/agent/types'

const tool = (over: Partial<ToolDefinition> = {}): ToolDefinition => ({
  name: 'list_timers',
  description: 'List pending timers.',
  inputSchema: { type: 'object', properties: { kind: { type: 'string', enum: ['timer', 'reminder'] } }, additionalProperties: false },
  effect: 'read',
  execute: async () => ({ ok: true, content: 'none' }),
  ...over
})

describe('ToolRegistry', () => {
  it('emits OpenAI tool specs and MCP-shaped descriptors with effect as readOnlyHint', () => {
    const reg = new ToolRegistry().register(tool()).register(tool({ name: 'set_timer', effect: 'write' }))
    expect(reg.openAiTools()[0]).toEqual({
      type: 'function',
      function: { name: 'list_timers', description: 'List pending timers.', parameters: tool().inputSchema }
    })
    expect(reg.openAiTools({ effect: 'read' }).map((t) => t.function.name)).toEqual(['list_timers'])
    const mcp = reg.mcpDescriptors()
    expect(Object.keys(mcp[0]).sort()).toEqual(['annotations', 'description', 'inputSchema', 'name'])
    expect(mcp.map((d) => d.annotations.readOnlyHint)).toEqual([true, false])
  })

  it('rejects bad names, duplicates, missing effect, non-object schema', () => {
    const reg = new ToolRegistry().register(tool())
    expect(() => reg.register(tool())).toThrow(/Duplicate/)
    expect(() => reg.register(tool({ name: 'has space' }))).toThrow(/Invalid tool name/)
    expect(() => reg.register(tool({ name: 'x', effect: undefined as never }))).toThrow(/effect/)
    expect(() => reg.register(tool({ name: 'y', inputSchema: { type: 'string' } as never }))).toThrow(/object/)
    expect(() => reg.register(tool({ name: 'z', description: ' ' }))).toThrow(/description/)
  })
})

describe('validateArgs', () => {
  const schema = tool().inputSchema
  it('accepts valid, rejects wrong type / enum / extra / missing', () => {
    expect(validateArgs(schema, {})).toBeNull()
    expect(validateArgs(schema, { kind: 'timer' })).toBeNull()
    expect(validateArgs(schema, { kind: 3 })).toMatch(/must be string/)
    expect(validateArgs(schema, { kind: 'alarm' })).toMatch(/one of/)
    expect(validateArgs(schema, { other: 1 })).toMatch(/unexpected/)
    expect(validateArgs({ type: 'object', required: ['path'] }, {})).toMatch(/missing required/)
  })
})
