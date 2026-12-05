import type { OpenAiToolSpec } from '../llm/toolCalls'

/**
 * `read` = no persistent or external side effect. Anything else (including a missing or misspelled value
 * at runtime) is treated as `write` by the gate: default-deny without a confirmation.
 */
export type ToolEffect = 'read' | 'write'

/** JSON Schema object for tool arguments (MCP `inputSchema` shape: top-level `type: "object"`). */
export interface ToolInputSchema {
  type: 'object'
  properties?: Record<string, { type?: string | string[]; description?: string; [k: string]: unknown }>
  required?: string[]
  additionalProperties?: boolean
  [k: string]: unknown
}

/**
 * MCP Tool descriptor fields (`name`, `title`, `description`, `inputSchema`; spec 2025-06-18 "Tools > Data Types")
 * plus Ordis' own `effect`. `effect` is NOT an MCP field and is never read from a remote descriptor.
 */
export interface ToolDescriptor {
  name: string
  title?: string
  description: string
  inputSchema: ToolInputSchema
  effect: ToolEffect
}

export interface ToolResult {
  ok: boolean
  /** Text fed back to the model as the `tool` message. */
  content: string
}

export interface ToolContext {
  signal?: AbortSignal
}

export interface ToolDefinition extends ToolDescriptor {
  /** Human-readable one-liner for the confirmation prompt, built from the validated args (never from model prose). */
  describeCall?: (args: Record<string, unknown>) => string
  execute: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>
}

/** What an MCP `tools/list` entry looks like for one of our tools (annotations are advisory, see doc). */
export interface McpToolDescriptor {
  name: string
  title?: string
  description: string
  inputSchema: ToolInputSchema
  annotations: { readOnlyHint: boolean }
}

export type { OpenAiToolSpec }
