import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { speechGateDecision } from '../src/main/speechRouting'
import { createVoiceGate, canSpeak, unlock } from '../src/shared/audio/voiceGate'
import { SpeechQueue, type SpeechPcm } from '../src/shared/voice/speechQueue'
import { runAgentTurn } from '../src/shared/agent/turn'
import { buildToolRegistry } from '../src/shared/agent/toolset'
import { DEFAULT_MAX_TOKENS_CHAT, DEFAULT_MAX_TOKENS_TOOL, LOCAL_PROFILES } from '../src/shared/llm/localProfiles'
import { resolveMaxTokens } from '../src/shared/llm/chain'

function pcm(samples = 400): SpeechPcm {
  return { sampleRate: 24000, pcm: new Int16Array(samples) }
}

describe('Item 5: overlay click-through playback fix', () => {
  it('blocks speech before first wake (voiceGate locked) and allows speech after unlock regardless of click-through', () => {
    const gate = createVoiceGate()
    expect(
      speechGateDecision({ voiceUnlocked: canSpeak(gate), voiceOutEnabled: true, ttsAvailable: true })
    ).toEqual({ allowed: false, reason: 'voice-gated' })

    unlock(gate)
    expect(
      speechGateDecision({ voiceUnlocked: canSpeak(gate), voiceOutEnabled: true, ttsAvailable: true })
    ).toEqual({ allowed: true })

    expect(
      speechGateDecision({ voiceUnlocked: canSpeak(gate), voiceOutEnabled: false, ttsAvailable: true })
    ).toEqual({ allowed: false, reason: 'voice-out-disabled' })

    expect(
      speechGateDecision({ voiceUnlocked: canSpeak(gate), voiceOutEnabled: true, ttsAvailable: false })
    ).toEqual({ allowed: false, reason: 'tts-unavailable' })
  })

  it('plays queued sentences and fires onPlay even when overlay becomes click-through mid-reply', async () => {
    let interactive = true
    const played: number[] = []
    const onPlayed: Array<{ started: boolean; interactive: boolean }> = []
    const queue = new SpeechQueue({
      synth: async () => pcm(240),
      play: (clip) => {
        // Simulates main/index.ts after Item 5: no !interactive short-circuit.
        played.push(clip.pcm.length)
        return { done: Promise.resolve(), stop: () => undefined }
      },
      onPlay: ({ started }) => {
        onPlayed.push({ started, interactive })
      }
    })

    const stream = queue.beginStream()
    stream.enqueue('First sentence while interactive.')
    // Operator tucks the overlay (click-through) before sentence 2 synthesizes/plays.
    interactive = false
    stream.enqueue('Second sentence while click-through.')
    await queue.idle()

    expect(played.length).toBeGreaterThanOrEqual(1)
    expect(onPlayed.length).toBe(played.length)
    expect(onPlayed.some((e) => e.interactive === false && e.started === true)).toBe(true)
  })

  it('main/index.ts enables no-user-gesture-required autoplay and removes !interactive guards from speech paths', () => {
    const src = readFileSync(resolve(__dirname, '../src/main/index.ts'), 'utf8')
    expect(src).toContain("app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')")
    expect(src).not.toContain('Ordis playback missed: overlay is click-through')

    const gateFn = src.match(/function speechGateOpen\(\): boolean \{[\s\S]*?\n\}/)?.[0] ?? ''
    expect(gateFn).toContain('speechGateDecision')
    expect(gateFn).not.toContain('!interactive')

    const queueBlock = src.match(/const speechQueue = new SpeechQueue\(\{[\s\S]*?\n\}\)/)?.[0] ?? ''
    expect(queueBlock).toContain('play:')
    expect(queueBlock).toContain('onPlay:')
    expect(queueBlock).not.toContain('!interactive')
  })
})

describe('Item 5: 512-token spoken-turn cap', () => {
  const savedEnv = process.env.ORDIS_MAX_TOKENS
  afterEach(() => {
    if (savedEnv === undefined) delete process.env.ORDIS_MAX_TOKENS
    else process.env.ORDIS_MAX_TOKENS = savedEnv
  })

  it('enforces 512 on plain spoken turns across all local profiles while keeping 2048 for tool turns', () => {
    delete process.env.ORDIS_MAX_TOKENS
    expect(DEFAULT_MAX_TOKENS_CHAT).toBe(512)
    expect(DEFAULT_MAX_TOKENS_TOOL).toBe(2048)
    for (const profile of Object.values(LOCAL_PROFILES)) {
      expect(profile.maxTokensChat).toBe(512)
      expect(profile.maxTokensTool).toBe(2048)
    }
    const baseLocal = { enabled: true, backend: 'llamacpp' as const, profile: 'm1-16gb' as const, baseUrl: '', model: '' }
    expect(resolveMaxTokens({ local: baseLocal })).toBe(512)
    expect(resolveMaxTokens({ local: { ...baseLocal, profile: 'm5pro-64gb' } })).toBe(512)
  })

  it('caps the final tool-less spoken round of runAgentTurn at 512 while tool rounds keep 2048', async () => {
    delete process.env.ORDIS_MAX_TOKENS
    const seenMaxTokens: Array<{ tools: number; maxTokens: number | undefined }> = []
    let round = 0
    const fetchImpl: typeof fetch = async (url, init) => {
      if (String(url).endsWith('/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'test' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      }
      round += 1
      const body = JSON.parse(String(init?.body ?? '{}')) as { tools?: unknown[]; max_tokens?: number }
      const toolCount = Array.isArray(body.tools) ? body.tools.length : 0
      seenMaxTokens.push({ tools: toolCount, maxTokens: body.max_tokens })
      // Round 1 (maxIterations=1) emits a read-only tool call; round 2 is the final tool-less spoken answer.
      const sse =
        round === 1
          ? [
              'data: ' +
                JSON.stringify({
                  choices: [
                    {
                      delta: {
                        tool_calls: [
                          { index: 0, id: 'call_1', type: 'function', function: { name: 'list_timers', arguments: '{}' } }
                        ]
                      }
                    }
                  ]
                }),
              'data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
              'data: [DONE]'
            ].join('\n\n') + '\n\n'
          : [
              'data: ' + JSON.stringify({ choices: [{ delta: { content: 'No active timers, Operator.' } }] }),
              'data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }),
              'data: [DONE]'
            ].join('\n\n') + '\n\n'
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }

    const res = await runAgentTurn({
      chain: {
        local: { enabled: true, backend: 'llamacpp', profile: 'm1-16gb', baseUrl: 'http://127.0.0.1:8080/v1', model: 'test' },
        harbor: { apiBaseUrl: 'https://api.x.ai/v1', apiKey: '', model: 'grok' },
        temperature: 0.2,
        fetchImpl
      },
      messages: [{ role: 'user', content: 'List my timers.' }],
      buildRegistry: (provider) => buildToolRegistry({ snapshot: () => [], now: () => 0, provider }),
      maxIterations: 1,
      onText: () => undefined
    })

    expect(res.stopReason).toBe('max_iterations')
    expect(seenMaxTokens).toHaveLength(2)
    expect(seenMaxTokens[0].tools).toBeGreaterThan(0)
    expect(seenMaxTokens[0].maxTokens).toBe(2048)
    expect(seenMaxTokens[1].tools).toBe(0)
    expect(seenMaxTokens[1].maxTokens).toBe(512)
  })
})
