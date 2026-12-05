import { describe, expect, it } from 'vitest'
import { resolveAgentProvider, type AgentProviderSettings } from '@shared/agent/provider'

const base: AgentProviderSettings = {
  localEnabled: true, localBackend: 'llamacpp', localProfile: 'm1-16gb', localBaseUrl: '', localModel: '',
  apiBaseUrl: 'https://api.x.ai/v1', apiKey: '', model: 'grok-4.6'
}
const models = (ids: string[]): typeof fetch =>
  (async () => new Response(JSON.stringify({ data: ids.map((id) => ({ id })) }), { status: 200 })) as typeof fetch
const down: typeof fetch = (async () => { throw new Error('ECONNREFUSED') }) as typeof fetch

describe('resolveAgentProvider (same tier rules as the G1 chain)', () => {
  it('local first: keyless, loopback descriptor, thinking-off body', async () => {
    const t = await resolveAgentProvider({ ...base, apiKey: 'sk' }, 'low', models(['ggml-org/Qwen3.5-4B-GGUF']))
    expect(t).toMatchObject({ apiBaseUrl: 'http://127.0.0.1:9931/v1', apiKey: '', model: 'ggml-org/Qwen3.5-4B-GGUF', provider: { tier: 'local', loopback: true } })
    expect(t?.extraBody).toEqual({ chat_template_kwargs: { enable_thinking: false } })
    expect(t?.reasoningEffort).toBeUndefined()
  })

  it('local down + key: Harbor, not loopback (file tools stay off)', async () => {
    const t = await resolveAgentProvider({ ...base, apiKey: 'sk' }, 'low', down)
    expect(t).toMatchObject({ apiBaseUrl: 'https://api.x.ai/v1', apiKey: 'sk', model: 'grok-4.6', reasoningEffort: 'low', provider: { tier: 'harbor', loopback: false } })
  })

  it('local disabled + key: Harbor; neither: null (offline path)', async () => {
    expect((await resolveAgentProvider({ ...base, localEnabled: false, apiKey: 'sk' }, undefined, models(['m'])))?.provider.tier).toBe('harbor')
    expect(await resolveAgentProvider(base, undefined, down)).toBeNull()
    expect(await resolveAgentProvider({ ...base, apiKey: '  ' }, undefined, down)).toBeNull()
  })

  it('a non-loopback local URL is refused, never probed', async () => {
    let called = false
    const spy = (async () => { called = true; return new Response('{}') }) as typeof fetch
    const t = await resolveAgentProvider({ ...base, localBaseUrl: 'https://example.com/v1' }, undefined, spy)
    expect(t).toBeNull()
    expect(called).toBe(false)
  })
})
