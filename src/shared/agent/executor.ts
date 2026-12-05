import type { ParsedToolCall } from '../llm/toolCalls'
import type { ToolRegistry } from './registry'
import type { ToolContext, ToolEffect } from './types'
import { validateArgs } from './validate'

export type GateDecision =
  | 'allowed-read'
  | 'confirmed'
  | 'denied-by-user'
  | 'denied-no-confirmer'
  | 'denied-confirm-error'
  | 'denied-unknown-tool'
  | 'denied-bad-args'

export interface ToolRunRecord {
  callId: string
  name: string
  effect: ToolEffect | 'unknown'
  decision: GateDecision
  ok: boolean
  ms: number
}

export interface ToolRunOutcome {
  /** Content for the `tool` message returned to the model. */
  content: string
  record: ToolRunRecord
}

export interface ToolExecutorOptions {
  registry: ToolRegistry
  /**
   * Asks the human. Resolve exactly `true` to approve; anything else (false, throw, reject) denies.
   * ABSENT = every non-read tool is denied.
   */
  confirm?: (req: { toolName: string; summary: string; args: Record<string, unknown> }) => Promise<boolean>
  maxResultChars?: number
  now?: () => number
}

export interface ToolExecutor {
  run: (call: ParsedToolCall, ctx?: ToolContext) => Promise<ToolRunOutcome>
}

export const DEFAULT_MAX_RESULT_CHARS = 4000

/**
 * The ONLY place that calls `tool.execute`. Order: lookup -> argument check -> gate -> execute.
 * The gate allows a call without confirmation only when `effect === "read"` (strict equality); every other
 * value, including an unexpected one, needs `confirm()` to resolve `true`.
 */
export function createToolExecutor(options: ToolExecutorOptions): ToolExecutor {
  const clock = options.now ?? (() => Date.now())
  const cap = options.maxResultChars ?? DEFAULT_MAX_RESULT_CHARS

  return {
    async run(call, ctx = {}) {
      const started = clock()
      const finish = (
        decision: GateDecision,
        effect: ToolEffect | 'unknown',
        ok: boolean,
        content: string
      ): ToolRunOutcome => ({
        content: content.length > cap ? `${content.slice(0, cap)}\n[truncated]` : content,
        record: { callId: call.id, name: call.name, effect, decision, ok, ms: clock() - started }
      })

      const tool = options.registry.lookup(call.name)
      if (!tool) return finish('denied-unknown-tool', 'unknown', false, `Error: tool "${call.name}" is not available.`)
      const effect = tool.effect
      if (call.argsError || !call.args) {
        return finish('denied-bad-args', effect, false, `Error: ${call.argsError ?? 'invalid arguments'}.`)
      }
      const problem = validateArgs(tool.inputSchema, call.args)
      if (problem) return finish('denied-bad-args', effect, false, `Error: ${problem}.`)

      let decision: GateDecision = 'allowed-read'
      if (effect !== 'read') {
        if (!options.confirm) {
          return finish('denied-no-confirmer', effect, false, 'Denied: this action needs the Operator\'s confirmation and none is available.')
        }
        const summary = tool.describeCall?.(call.args) ?? `${tool.name} ${JSON.stringify(call.args)}`
        let approved: unknown
        try {
          approved = await options.confirm({ toolName: tool.name, summary, args: call.args })
        } catch {
          return finish('denied-confirm-error', effect, false, 'Denied: confirmation failed.')
        }
        if (approved !== true) return finish('denied-by-user', effect, false, 'Denied: the Operator declined this action.')
        decision = 'confirmed'
      }

      try {
        const result = await tool.execute(call.args, ctx)
        return finish(decision, effect, result.ok, result.content)
      } catch (error) {
        const message = error instanceof Error ? error.message : 'tool failed'
        return finish(decision, effect, false, `Error: ${message}`)
      }
    }
  }
}
