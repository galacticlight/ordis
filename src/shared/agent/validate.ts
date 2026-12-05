import type { ToolInputSchema } from './types'

function typeOk(expected: string, value: unknown): boolean {
  switch (expected) {
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
    case 'boolean':
      return typeof value === 'boolean'
    case 'array':
      return Array.isArray(value)
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value)
    default:
      return true
  }
}

/**
 * Minimal top-level JSON Schema check (required, property `type`, `enum`, additionalProperties:false).
 * Not a full validator: nested schemas are not checked. Returns an error message or null.
 */
export function validateArgs(schema: ToolInputSchema, args: Record<string, unknown>): string | null {
  for (const key of schema.required ?? []) {
    if (!(key in args)) return `missing required argument "${key}"`
  }
  const props = schema.properties ?? {}
  for (const [key, value] of Object.entries(args)) {
    const prop = props[key]
    if (!prop) {
      if (schema.additionalProperties === false) return `unexpected argument "${key}"`
      continue
    }
    const types = Array.isArray(prop.type) ? prop.type : prop.type ? [prop.type] : []
    if (types.length > 0 && !types.some((t) => typeOk(t, value))) {
      return `argument "${key}" must be ${types.join(' or ')}`
    }
    if (Array.isArray(prop.enum) && !prop.enum.includes(value)) {
      return `argument "${key}" must be one of ${prop.enum.map(String).join(', ')}`
    }
  }
  return null
}
