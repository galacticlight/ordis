import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveMaxTokens, type ChainOptions } from '@shared/llm/chain'
import {
  DEFAULT_MAX_TOKENS_CHAT,
  TOKEN_CAP_MAX,
  parseTokenCap,
  resetTokenCapEnvWarning,
  tokenCapFromEnv
} from '@shared/llm/localProfiles'

const chatBase: Pick<ChainOptions, 'local'> = {
  local: { enabled: true, backend: 'llamacpp', baseUrl: '', model: '' }
}

afterEach(() => {
  delete process.env.ORDIS_MAX_TOKENS
  resetTokenCapEnvWarning()
  vi.restoreAllMocks()
})

describe('parseTokenCap (1..32768 integer only)', () => {
  it.each([
    [1, 1],
    [512, 512],
    [2048, 2048],
    [32768, 32768],
    ['1', 1],
    ['512', 512],
    ['+8', 8],
    [' 16 ', 16],
    [32768, TOKEN_CAP_MAX]
  ] as const)('accepts %s', (input, expected) => {
    expect(parseTokenCap(input)).toBe(expected)
  })

  it.each([
    ['NaN', NaN],
    ['0', 0],
    ['-1', -1],
    ['decimal', 1.5],
    ['empty string', ''],
    ['whitespace', '   '],
    ['huge', 32769],
    ['huge string', '100000'],
    ['non-numeric', 'abc'],
    ['scientific', '1e2'],
    ['plus decimal', '+1.0'],
    ['undefined', undefined],
    ['null', null],
    ['Infinity', Infinity],
    ['-0', -0]
  ] as const)('rejects %s', (_label, input) => {
    expect(parseTokenCap(input)).toBeUndefined()
  })
})

describe('ORDIS_MAX_TOKENS and maxTokens overrides', () => {
  it('uses a valid env value, and ignores invalid env with at most one warning', () => {
    process.env.ORDIS_MAX_TOKENS = '64'
    expect(resolveMaxTokens(chatBase)).toBe(64)
    delete process.env.ORDIS_MAX_TOKENS
    resetTokenCapEnvWarning()

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    process.env.ORDIS_MAX_TOKENS = 'nope'
    expect(resolveMaxTokens(chatBase)).toBe(DEFAULT_MAX_TOKENS_CHAT)
    expect(resolveMaxTokens(chatBase)).toBe(DEFAULT_MAX_TOKENS_CHAT)
    expect(tokenCapFromEnv('0')).toBeUndefined()
    expect(tokenCapFromEnv('32769')).toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('rejects invalid ChainOptions.maxTokens and falls back to the profile default', () => {
    expect(resolveMaxTokens({ ...chatBase, maxTokens: 128 })).toBe(128)
    expect(resolveMaxTokens({ ...chatBase, maxTokens: 0 })).toBe(DEFAULT_MAX_TOKENS_CHAT)
    expect(resolveMaxTokens({ ...chatBase, maxTokens: 1.5 })).toBe(DEFAULT_MAX_TOKENS_CHAT)
    expect(resolveMaxTokens({ ...chatBase, maxTokens: 32769 })).toBe(DEFAULT_MAX_TOKENS_CHAT)
    expect(resolveMaxTokens({ ...chatBase, maxTokens: -4 })).toBe(DEFAULT_MAX_TOKENS_CHAT)
  })
})
