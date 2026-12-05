import type { McpToolDescriptor, OpenAiToolSpec, ToolDefinition } from './types'

const NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/

export class ToolRegistry {
  private tools = new Map<string, ToolDefinition>()

  register(tool: ToolDefinition): this {
    if (!NAME_RE.test(tool.name)) throw new Error(`Invalid tool name: ${JSON.stringify(tool.name)}`)
    if (this.tools.has(tool.name)) throw new Error(`Duplicate tool: ${tool.name}`)
    if (tool.effect !== 'read' && tool.effect !== 'write') {
      throw new Error(`Tool ${tool.name} must declare effect "read" or "write"`)
    }
    if (tool.inputSchema?.type !== 'object') {
      throw new Error(`Tool ${tool.name} inputSchema must be a JSON Schema object`)
    }
    if (!tool.description.trim()) throw new Error(`Tool ${tool.name} needs a description`)
    this.tools.set(tool.name, tool)
    return this
  }

  /** Internal to the executor. Do not call `.execute` on the result anywhere else (enforced by a test). */
  lookup(name: string): ToolDefinition | undefined {
    return this.tools.get(name)
  }

  names(): string[] {
    return [...this.tools.keys()]
  }

  /** Specs sent to the model. Optionally only `read` tools. */
  openAiTools(filter?: { effect?: 'read' | 'write' }): OpenAiToolSpec[] {
    return [...this.tools.values()]
      .filter((t) => !filter?.effect || t.effect === filter.effect)
      .map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.inputSchema }
      }))
  }

  mcpDescriptors(): McpToolDescriptor[] {
    return [...this.tools.values()].map((t) => ({
      name: t.name,
      ...(t.title ? { title: t.title } : {}),
      description: t.description,
      inputSchema: t.inputSchema,
      annotations: { readOnlyHint: t.effect === 'read' }
    }))
  }
}
