import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  HARBOR_FIRST_TOKEN_TIMEOUT_MS,
  HARBOR_UNLINKED,
  streamWithFallback,
  type ChainEvent,
  type ChainOptions,
  type ChainStream,
  type ChainStreamRequest
} from '@shared/llm/chain'

// Harbor first-token budget (10xer offline audit: it was unbounded). Everything here runs on fake timers
// and injected streams / fetches, so no socket is opened and the suite stays fast.

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

function abortError(): Error {
  const error = new Error('aborted')
  error.name = 'AbortError'
  return error
}

/** A stream that stays silent until its signal aborts, like a blackholed socket. */
function silentStream(seen: ChainStreamRequest[]): ChainStream {
  return (request) => {
    seen.push(request)
    return (async function* () {
      await new Promise<never>((_, reject) => {
        if (request.signal?.aborted) reject(abortError())
        request.signal?.addEventListener('abort', () => reject(abortError()), { once: true })
      })
      yield 'unreachable'
    })()
  }
}

function options(over: Omit<Partial<ChainOptions>, 'harbor'> & { harbor?: Partial<ChainOptions['harbor']> } = {}): ChainOptions {
  const { harbor, ...rest } = over
  return {
    local: { enabled: false, backend: 'llamacpp', baseUrl: '', model: '' },
    harbor: { apiBaseUrl: 'https://harbor.example/v1', apiKey: 'k', model: 'grok', ...harbor },
    temperature: 0.7,
    messages: [{ role: 'user', content: 'hello' }],
    ...rest
  }
}

interface Run {
  events: ChainEvent[]
  error: unknown
  done: boolean
}

function start(opts: ChainOptions): Run {
  const run: Run = { events: [], error: null, done: false }
  void (async () => {
    try {
      for await (const event of streamWithFallback(opts)) run.events.push(event)
    } catch (error) {
      run.error = error
    } finally {
      run.done = true
    }
  })()
  return run
}

const tierOf = (run: Run) => run.events.find((e) => e.type === 'tier') as Extract<ChainEvent, { type: 'tier' }> | undefined
const text = (run: Run) => run.events.flatMap((e) => (e.type === 'token' ? [e.value] : [])).join('')

describe('Harbor first-token timeout', () => {
  it('defaults to a bounded 30 s (no longer unbounded)', () => {
    expect(HARBOR_FIRST_TOKEN_TIMEOUT_MS).toBe(30000)
  })

  it('a silent Harbor is aborted at the default budget and the chain falls back to offline', async () => {
    const seen: ChainStreamRequest[] = []
    const run = start(options({ stream: silentStream(seen) }))
    await vi.advanceTimersByTimeAsync(HARBOR_FIRST_TOKEN_TIMEOUT_MS - 1)
    expect(run.done).toBe(false)
    expect(seen[0].signal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(run.done).toBe(true)
    expect(run.error).toBeNull()
    expect(seen[0].signal?.aborted).toBe(true) // the underlying request is cancelled, not leaked
    const tier = tierOf(run)
    expect(tier?.tier).toBe('offline')
    expect(tier?.skipped).toEqual([{ tier: 'harbor', reason: 'no first token within 30000 ms' }])
    expect(text(run)).toBe('')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('honours a per-turn override', async () => {
    const seen: ChainStreamRequest[] = []
    const run = start(options({ stream: silentStream(seen), harbor: { firstTokenTimeoutMs: 250 } }))
    await vi.advanceTimersByTimeAsync(249)
    expect(run.done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(run.done).toBe(true)
    expect(tierOf(run)?.skipped[0].reason).toBe('no first token within 250 ms')
  })

  it('0 keeps the old unbounded wait (explicit opt-out)', async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => (release = resolve))
    const stream: ChainStream = () =>
      (async function* () {
        await gate
        yield 'late'
      })()
    const run = start(options({ stream, harbor: { firstTokenTimeoutMs: 0 } }))
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
    expect(run.done).toBe(false)
    release()
    await vi.advanceTimersByTimeAsync(0)
    expect(run.done).toBe(true)
    expect(tierOf(run)?.tier).toBe('harbor')
    expect(text(run)).toBe('late')
  })

  it('a first token inside the budget clears the timer; a later stall never aborts or falls back', async () => {
    const seen: ChainStreamRequest[] = []
    const stream: ChainStream = (request) => {
      seen.push(request)
      return (async function* () {
        await new Promise((resolve) => setTimeout(resolve, 100))
        yield 'Ordis '
        await new Promise((resolve) => setTimeout(resolve, 5 * 60 * 1000)) // long mid-stream gap, far past the budget
        yield 'remains'
      })()
    }
    const run = start(options({ stream }))
    await vi.advanceTimersByTimeAsync(100)
    expect(tierOf(run)?.tier).toBe('harbor')
    expect(vi.getTimerCount()).toBe(1) // only the mid-stream gap; the first-token deadline is gone
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
    expect(run.done).toBe(true)
    expect(run.error).toBeNull()
    expect(text(run)).toBe('Ordis remains')
    expect(seen[0].signal?.aborted).toBe(false)
    expect(run.events.filter((e) => e.type === 'tier')).toHaveLength(1) // never re-announced as offline
  })

  it('a caller cancel during the wait aborts without falling back and leaves no timer', async () => {
    const seen: ChainStreamRequest[] = []
    const caller = new AbortController()
    const run = start(options({ stream: silentStream(seen), signal: caller.signal }))
    await vi.advanceTimersByTimeAsync(1000)
    caller.abort()
    await vi.advanceTimersByTimeAsync(0)
    expect(run.done).toBe(true)
    expect((run.error as Error).name).toBe('AbortError')
    expect(run.events).toHaveLength(0) // no offline tier: cancel is not a failure to recover from
    expect(seen[0].signal?.aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('a caller already past the deadline stays a cancel, not a timeout skip', async () => {
    const caller = new AbortController()
    const run = start(options({ stream: silentStream([]), signal: caller.signal, harbor: { firstTokenTimeoutMs: 500 } }))
    await vi.advanceTimersByTimeAsync(499)
    caller.abort()
    await vi.advanceTimersByTimeAsync(10)
    expect((run.error as Error).name).toBe('AbortError')
    expect(run.events).toHaveLength(0)
  })

  it('local failing then Harbor timing out reports both skips; Harbor reason is a link fault, not "unlinked"', async () => {
    const refused = vi.fn(async () => {
      throw new TypeError('fetch failed')
    }) as unknown as typeof fetch
    const run = start(
      options({
        local: { enabled: true, backend: 'llamacpp', baseUrl: '', model: '' },
        fetchImpl: refused,
        stream: silentStream([])
      })
    )
    await vi.advanceTimersByTimeAsync(HARBOR_FIRST_TOKEN_TIMEOUT_MS)
    const tier = tierOf(run)
    expect(tier?.tier).toBe('offline')
    expect(tier?.skipped.map((s) => s.tier)).toEqual(['local', 'harbor'])
    expect(tier?.skipped[1].reason).toMatch(/no first token/)
    expect(tier?.skipped[1].reason).not.toBe(HARBOR_UNLINKED)
  })

  it('default stream: the real fetch is aborted at the deadline, with redirect: error kept', async () => {
    const inits: RequestInit[] = []
    const hung = vi.fn((_url: unknown, init?: RequestInit) => {
      inits.push(init ?? {})
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(abortError()), { once: true })
      })
    }) as unknown as typeof fetch
    const run = start(options({ fetchImpl: hung }))
    await vi.advanceTimersByTimeAsync(HARBOR_FIRST_TOKEN_TIMEOUT_MS)
    expect(run.done).toBe(true)
    expect(hung).toHaveBeenCalledTimes(1) // one attempt, no retry, no second request
    expect(inits[0].redirect).toBe('error')
    expect(inits[0].signal?.aborted).toBe(true)
    expect(tierOf(run)?.tier).toBe('offline')
  })

  it('no Harbor key: never started, so no timer and no request', async () => {
    const stream = vi.fn() as unknown as ChainStream
    const run = start(options({ stream, harbor: { apiKey: '' } }))
    await vi.advanceTimersByTimeAsync(0)
    expect(run.done).toBe(true)
    expect(stream).not.toHaveBeenCalled()
    expect(tierOf(run)?.skipped).toEqual([{ tier: 'harbor', reason: HARBOR_UNLINKED }])
    expect(vi.getTimerCount()).toBe(0)
  })
})
