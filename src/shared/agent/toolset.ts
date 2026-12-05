import { createHabitatReadTools, type HabitatToolDeps } from './habitatTools'
import type { ProviderDescriptor } from './loopback'
import { ToolRegistry } from './registry'
import type { ToolDefinition } from './types'

export interface ToolsetDeps extends HabitatToolDeps {
  /** Provider that will receive tool results; anything not loopback means results leave the machine. */
  provider: ProviderDescriptor
  /** P2: sandboxed file tools. Registered only when the provider is loopback; `read` effect only. */
  fileTools?: ToolDefinition[]
}

/**
 * The v1 allowlist. Always: list_timers, list_reminders (read). File tools: only on a loopback provider
 * (Dev CEO decision, no cloud opt-in). No write-effect tool can be registered through this function.
 */
export function buildToolRegistry(deps: ToolsetDeps): ToolRegistry {
  const registry = new ToolRegistry()
  for (const tool of createHabitatReadTools(deps)) registry.register(tool)
  if (deps.fileTools && deps.fileTools.length > 0 && deps.provider.loopback) {
    for (const tool of deps.fileTools) {
      if (tool.effect !== 'read') throw new Error(`Tool ${tool.name}: only read tools may be registered here`)
      registry.register(tool)
    }
  }
  return registry
}

/** Single decision point for the setting. Off (the default) means the existing text-only path runs untouched. */
export function selectChatMode(settings: { agentToolsEnabled?: boolean }): 'plain' | 'agent' {
  return settings.agentToolsEnabled === true ? 'agent' : 'plain'
}
