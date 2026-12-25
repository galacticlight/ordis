import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  KOKORO_SANITY_PEAK_MAX,
  KOKORO_SANITY_RMS_MAX,
  KOKORO_SANITY_RMS_MIN,
  KOKORO_SELF_TEST_CACHE,
  KOKORO_SELF_TEST_PHRASE,
  KOKORO_SELF_TEST_PHRASES,
  inspectKokoroOutput,
  kokoroGateKey,
  kokoroLoadedDtype,
  kokoroReady,
  kokoroSelfTestCachePath,
  preferredKokoroDtype,
  resetKokoroForTests,
  resetKokoroRuntimeForTests,
  setKokoroCache,
  setKokoroEngineLoaderForTests,
  synthesizeKokoro,
  warmupKokoro
} from '../src/main/kokoro'

/**
 * Fixtures follow Principal QA's 2026-12-04 harness
 * (/workspace/ordis-qa/kokoro-q8-nan/harness/kokoro-harness.mjs and RESULTS.md §3, §6).
 * RMS is computed on finite samples only, same as the harness `stats()`.
 */
function sine(rms: number, n = 2400): Float32Array {
  const amplitude = rms * Math.SQRT2
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    out[i] = amplitude * Math.sin((2 * Math.PI * i) / 24)
  }
  return out
}

/** Healthy raw clip: QA AMX-denied raw RMS 0.056–0.061 (RESULTS.md §3 F1, §6). */
function healthyRaw(): Float32Array {
  return sine(0.058)
}

/** Healthy main-path-like RMS 0.035–0.039; still inside the raw gate band. */
function healthyMainPathRms(): Float32Array {
  return sine(0.037)
}

function nanClip(): Float32Array {
  const out = healthyRaw()
  out[10] = Number.NaN
  out[11] = Number.POSITIVE_INFINITY
  return out
}

/** QA-measured healthy-ish overshoot that the old 1.0 cap false-rejected. */
function peakTwelve(): Float32Array {
  const out = healthyRaw()
  out[10] = 1.2
  return out
}

function peakAboveCap(): Float32Array {
  const out = healthyRaw()
  out[10] = 1.6
  return out
}

function rmsTooHigh(): Float32Array {
  return Float32Array.from({ length: 2400 }, () => 0.5)
}

function rmsTooLow(): Float32Array {
  return Float32Array.from({ length: 2400 }, () => 0.001)
}

let dir = ''
const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ordis-kokoro-gate-'))
  resetKokoroForTests()
  errorSpy.mockClear()
})

afterEach(() => {
  resetKokoroForTests()
  rmSync(dir, { recursive: true, force: true })
})

describe('inspectKokoroOutput', () => {
  it('accepts a healthy raw clip in QA\'s measured raw RMS range', () => {
    const audio = healthyRaw()
    const result = inspectKokoroOutput(audio)
    expect(result.ok).toBe(true)
    expect(result.reason).toBeUndefined()
    expect(result.nonFinite).toBe(0)
    expect(result.rms).toBeGreaterThan(0.056)
    expect(result.rms).toBeLessThan(0.061)
    expect(result.peak).toBeLessThanOrEqual(KOKORO_SANITY_PEAK_MAX)
  })

  it('accepts a clip whose RMS matches QA\'s healthy main-path range 0.035–0.039', () => {
    const result = inspectKokoroOutput(healthyMainPathRms())
    expect(result.ok).toBe(true)
    expect(result.rms).toBeGreaterThan(0.035)
    expect(result.rms).toBeLessThan(0.039)
  })

  it('rejects a clip with NaN or Inf samples', () => {
    const result = inspectKokoroOutput(nanClip())
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('non-finite')
    expect(result.nonFinite).toBe(2)
  })

  it('accepts a peak of 1.2, which the old 1.0 cap false-rejected', () => {
    const result = inspectKokoroOutput(peakTwelve())
    expect(result.ok).toBe(true)
    expect(result.reason).toBeUndefined()
    expect(result.peak).toBeCloseTo(1.2, 5)
    expect(result.peak).toBeLessThanOrEqual(KOKORO_SANITY_PEAK_MAX)
  })

  it('rejects a clip whose peak is above 1.5 before clamping', () => {
    const result = inspectKokoroOutput(peakAboveCap())
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('peak')
    expect(result.peak).toBeGreaterThan(KOKORO_SANITY_PEAK_MAX)
  })

  it('accepts a peak of exactly 1.5', () => {
    const audio = healthyRaw()
    audio[10] = 1.5
    audio[11] = -1.5
    const result = inspectKokoroOutput(audio)
    expect(result.ok).toBe(true)
    expect(result.peak).toBe(1.5)
  })

  it('rejects RMS above the QA raw band', () => {
    const result = inspectKokoroOutput(rmsTooHigh())
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('rms')
    expect(result.rms).toBeGreaterThan(KOKORO_SANITY_RMS_MAX)
    expect(result.peak).toBeLessThanOrEqual(KOKORO_SANITY_PEAK_MAX)
  })

  it('rejects RMS below the QA raw band', () => {
    const result = inspectKokoroOutput(rmsTooLow())
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('rms')
    expect(result.rms).toBeLessThan(KOKORO_SANITY_RMS_MIN)
  })
})

describe('preferredKokoroDtype', () => {
  it('selects fp32 on x86 and q8 on arm64', () => {
    expect(preferredKokoroDtype('x64')).toBe('fp32')
    expect(preferredKokoroDtype('ia32')).toBe('fp32')
    expect(preferredKokoroDtype('x32')).toBe('fp32')
    expect(preferredKokoroDtype('arm64')).toBe('q8')
    expect(preferredKokoroDtype('arm')).toBe('q8')
  })
})

const SELF_TEST_TEXTS: readonly string[] = KOKORO_SELF_TEST_PHRASES
const isSelfTest = (text: string): boolean => SELF_TEST_TEXTS.includes(text)
const selfTestCalls = (loaded: Loaded, dtype: string): string[] =>
  loaded.generates.filter((g) => SELF_TEST_TEXTS.some((p) => g === `${dtype}:${p}`))

type Loaded = { dtype: string; generates: string[] }

function installEngine(
  audioFor: (dtype: string, text: string) => Float32Array | null,
  files: { q8?: boolean; fp32?: boolean } = { q8: true, fp32: true }
): Loaded {
  const loaded: Loaded = { dtype: '', generates: [] }
  mkdirSync(join(dir, 'onnx-community', 'Kokoro-82M-v1.0-ONNX', 'onnx'), { recursive: true })
  if (files.fp32 !== false) {
    writeFileSync(join(dir, 'onnx-community', 'Kokoro-82M-v1.0-ONNX', 'onnx', 'model.onnx'), 'fp32')
  }
  if (files.q8 !== false) {
    writeFileSync(
      join(dir, 'onnx-community', 'Kokoro-82M-v1.0-ONNX', 'onnx', 'model_quantized.onnx'),
      'q8'
    )
  }
  setKokoroEngineLoaderForTests(async (dtype) => {
    loaded.dtype = dtype
    return {
      generate: async (text) => {
        loaded.generates.push(`${dtype}:${text}`)
        const audio = audioFor(dtype, text)
        if (!audio) return { audio: undefined, sampling_rate: 24000 }
        return { audio, sampling_rate: 24000 }
      }
    }
  })
  return loaded
}

describe('synthesizeKokoro sanity gate', () => {
  it('returns radio-filtered pcm for a healthy clip and does not log a gate miss', async () => {
    installEngine(() => healthyRaw())
    setKokoroCache(dir, { appVersion: '1.0.0-test', arch: 'x64' })
    const out = await synthesizeKokoro('Operator.')
    expect(out).not.toBeNull()
    expect(out!.sampleRate).toBe(24000)
    expect(out!.pcm.length).toBe(2400)
    expect(out!.pcm.some((v) => v !== 0)).toBe(true)
    expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining('sanity gate'))
  })

  it('returns null for NaN output and logs the fallback once when called twice', async () => {
    // Self-test must pass so this covers the per-utterance gate, not startup load failure.
    installEngine((_dtype, text) => (isSelfTest(text) ? healthyRaw() : nanClip()))
    setKokoroCache(dir, { appVersion: '1.0.0-test', arch: 'x64' })
    await expect(synthesizeKokoro('Operator.')).resolves.toBeNull()
    await expect(synthesizeKokoro('Operator, again.')).resolves.toBeNull()
    const gateLogs = errorSpy.mock.calls
      .map((args) => String(args[0]))
      .filter((line) => line.includes('sanity gate'))
    expect(gateLogs).toHaveLength(1)
    expect(gateLogs[0]).toMatch(/non-finite/)
    expect(gateLogs[0]).toMatch(/espeak-ng/)
  })

  it('returns null when the peak is above 1.5 before clamping', async () => {
    // Self-test must pass (startup would otherwise also reject); only the utterance is bad.
    installEngine((_dtype, text) => (isSelfTest(text) ? healthyRaw() : peakAboveCap()))
    setKokoroCache(dir, { appVersion: '1.0.0-test', arch: 'x64' })
    await expect(synthesizeKokoro('Operator.')).resolves.toBeNull()
    expect(errorSpy.mock.calls.some((args) => String(args[0]).includes('(peak)'))).toBe(true)
  })

  it('returns null when RMS is out of band', async () => {
    installEngine((_dtype, text) => (isSelfTest(text) ? healthyRaw() : rmsTooHigh()))
    setKokoroCache(dir, { appVersion: '1.0.0-test', arch: 'x64' })
    await expect(synthesizeKokoro('Operator.')).resolves.toBeNull()
    expect(errorSpy.mock.calls.some((args) => String(args[0]).includes('(rms)'))).toBe(true)
  })
})

describe('startup self-test and dtype selection', () => {
  it('loads fp32 on x86 and caches a passing self-test per app version', async () => {
    const loaded = installEngine(() => healthyRaw())
    setKokoroCache(dir, { appVersion: '1.2.3', arch: 'x64' })
    warmupKokoro()
    const first = await synthesizeKokoro('Operator.')
    expect(first).not.toBeNull()
    expect(loaded.dtype).toBe('fp32')
    expect(kokoroLoadedDtype()).toBe('fp32')
    expect(loaded.generates.slice(0, 3)).toEqual(KOKORO_SELF_TEST_PHRASES.map((p) => `fp32:${p}`))
    expect(loaded.generates[3]).toBe('fp32:Operator.')
    const cachePath = kokoroSelfTestCachePath(dir)
    expect(cachePath).toBe(join(dir, KOKORO_SELF_TEST_CACHE))
    const cached = JSON.parse(readFileSync(cachePath, 'utf8')) as Record<string, unknown>
    expect(cached).toEqual({ appVersion: '1.2.3', dtype: 'fp32', passed: true, gate: kokoroGateKey() })

    resetKokoroRuntimeForTests()
    loaded.generates = []
    setKokoroCache(dir, { appVersion: '1.2.3', arch: 'x64' })
    const second = await synthesizeKokoro('Operator.')
    expect(second).not.toBeNull()
    expect(loaded.generates).toEqual(['fp32:Operator.'])
  })

  it('re-runs the self-test when the app version changes', async () => {
    const loaded = installEngine(() => healthyRaw())
    setKokoroCache(dir, { appVersion: '1.0.0', arch: 'arm64' })
    await synthesizeKokoro('Operator.')
    expect(loaded.dtype).toBe('q8')
    resetKokoroRuntimeForTests()
    loaded.generates = []
    setKokoroCache(dir, { appVersion: '1.0.1', arch: 'arm64' })
    await synthesizeKokoro('Operator.')
    expect(loaded.generates[0]).toBe(`q8:${KOKORO_SELF_TEST_PHRASE}`)
    expect(selfTestCalls(loaded, 'q8')).toHaveLength(3)
    const cached = JSON.parse(readFileSync(kokoroSelfTestCachePath(dir), 'utf8')) as {
      appVersion: string
      dtype: string
    }
    expect(cached.appVersion).toBe('1.0.1')
    expect(cached.dtype).toBe('q8')
  })

  it('switches arm64 from q8 to fp32 when the startup self-test trips the gate', async () => {
    const loaded = installEngine((dtype) => (dtype === 'q8' ? nanClip() : healthyRaw()))
    setKokoroCache(dir, { appVersion: '2.0.0', arch: 'arm64' })
    const out = await synthesizeKokoro('Operator.')
    expect(out).not.toBeNull()
    expect(loaded.dtype).toBe('fp32')
    // q8 fails on its first phrase (NaN), so only that one runs; fp32 then runs all three.
    expect(loaded.generates[0]).toBe(`q8:${KOKORO_SELF_TEST_PHRASE}`)
    expect(loaded.generates.slice(1, 4)).toEqual(KOKORO_SELF_TEST_PHRASES.map((p) => `fp32:${p}`))
    expect(loaded.generates[4]).toBe('fp32:Operator.')
    const cached = JSON.parse(readFileSync(kokoroSelfTestCachePath(dir), 'utf8')) as {
      dtype: string
      passed: boolean
    }
    expect(cached).toMatchObject({ dtype: 'fp32', passed: true })
    expect(
      errorSpy.mock.calls.some((args) => String(args[0]).includes('q8 failed the startup self-test (sanity gate); switching to fp32'))
    ).toBe(true)
  })

  it('on a later launch, uses the cached fp32 choice without re-testing q8', async () => {
    const loaded = installEngine((dtype) => (dtype === 'q8' ? nanClip() : healthyRaw()))
    setKokoroCache(dir, { appVersion: '2.0.0', arch: 'arm64' })
    await synthesizeKokoro('Operator.')
    resetKokoroRuntimeForTests()
    loaded.generates = []
    loaded.dtype = ''
    setKokoroCache(dir, { appVersion: '2.0.0', arch: 'arm64' })
    await synthesizeKokoro('Operator.')
    expect(loaded.dtype).toBe('fp32')
    expect(kokoroLoadedDtype()).toBe('fp32')
    expect(loaded.generates).toEqual(['fp32:Operator.'])
  })

  it('falls back to espeak-ng when arm64 q8 fails the self-test and fp32 is not vendored', async () => {
    const loaded = installEngine((dtype) => (dtype === 'q8' ? nanClip() : healthyRaw()), {
      q8: true,
      fp32: false
    })
    setKokoroCache(dir, { appVersion: '3.0.0', arch: 'arm64' })
    await expect(synthesizeKokoro('Operator.')).resolves.toBeNull()
    expect(loaded.generates).toEqual([`q8:${KOKORO_SELF_TEST_PHRASE}`])
    expect(loaded.dtype).toBe('q8')
    const cached = JSON.parse(readFileSync(kokoroSelfTestCachePath(dir), 'utf8')) as {
      dtype: string
      passed: boolean
    }
    expect(cached).toMatchObject({ dtype: 'q8', passed: false, retried: false })
    const logs = errorSpy.mock.calls.map((args) => String(args[0]))
    expect(logs.some((l) => l.includes('no fp32 model is shipped or cached; falling back to espeak-ng'))).toBe(true)
    // Regression: never claim a switch to fp32 when there is no fp32 to switch to (darwin-arm64 ships q8 only).
    expect(logs.some((l) => l.includes('switching to fp32'))).toBe(false)
    expect(logs.every((l) => !l.includes('allowRemote'))).toBe(true)

    // Next launch retries once (see the retry tests below); the sticky behaviour is covered there.
    resetKokoroRuntimeForTests()
    loaded.generates = []
    setKokoroCache(dir, { appVersion: '3.0.0', arch: 'arm64' })
    await expect(synthesizeKokoro('Operator.')).resolves.toBeNull()
    expect(loaded.generates).toEqual([`q8:${KOKORO_SELF_TEST_PHRASE}`])
  })
})


describe('3-phrase self-test', () => {
  it('has three distinct phrases of increasing length', () => {
    expect(KOKORO_SELF_TEST_PHRASES).toHaveLength(3)
    expect(new Set(KOKORO_SELF_TEST_PHRASES).size).toBe(3)
    const [a, b, c] = KOKORO_SELF_TEST_PHRASES.map((p) => p.length)
    expect(a!).toBeLessThan(b!)
    expect(b!).toBeLessThan(c!)
  })

  it('passes only when all three phrases pass', async () => {
    const loaded = installEngine(() => healthyRaw())
    setKokoroCache(dir, { appVersion: '4.0.0', arch: 'arm64' })
    await expect(synthesizeKokoro('Operator.')).resolves.not.toBeNull()
    expect(selfTestCalls(loaded, 'q8')).toHaveLength(3)
    expect(JSON.parse(readFileSync(kokoroSelfTestCachePath(dir), 'utf8'))).toMatchObject({ passed: true })
  })

  for (const bad of [0, 1, 2]) {
    it(`fails the gate when only phrase ${bad + 1} of 3 is bad`, async () => {
      const loaded = installEngine((_dtype, text) => (text === KOKORO_SELF_TEST_PHRASES[bad] ? nanClip() : healthyRaw()), {
        q8: true,
        fp32: false
      })
      setKokoroCache(dir, { appVersion: '4.1.0', arch: 'arm64' })
      await expect(synthesizeKokoro('Operator.')).resolves.toBeNull()
      // Stops at the first bad phrase; never reaches the utterance.
      expect(selfTestCalls(loaded, 'q8')).toHaveLength(bad + 1)
      expect(loaded.generates).not.toContain('q8:Operator.')
      expect(JSON.parse(readFileSync(kokoroSelfTestCachePath(dir), 'utf8'))).toMatchObject({ passed: false })
      expect(errorSpy.mock.calls.some((a) => String(a[0]).includes(`phrase ${bad + 1}/3 failed the sanity gate (non-finite)`))).toBe(true)
    })
  }

  it('fails when a phrase produces no audio', async () => {
    installEngine((_dtype, text) => (text === KOKORO_SELF_TEST_PHRASES[2] ? null : healthyRaw()), { q8: true, fp32: false })
    setKokoroCache(dir, { appVersion: '4.2.0', arch: 'arm64' })
    await expect(synthesizeKokoro('Operator.')).resolves.toBeNull()
    expect(errorSpy.mock.calls.some((a) => String(a[0]).includes('phrase 3/3 produced no audio'))).toBe(true)
  })
})

describe('self-test cache: gate keying and one retry', () => {
  const cachePath = (): string => kokoroSelfTestCachePath(dir)
  const readCache = (): Record<string, unknown> => JSON.parse(readFileSync(cachePath(), 'utf8')) as Record<string, unknown>
  const launch = async (version: string, arch = 'arm64'): Promise<void> => {
    resetKokoroRuntimeForTests()
    setKokoroCache(dir, { appVersion: version, arch })
    await synthesizeKokoro('Operator.')
  }

  it('retries a cached failure once on the next launch and recovers if it passes', async () => {
    let healthy = false
    const loaded = installEngine(() => (healthy ? healthyRaw() : nanClip()), { q8: true, fp32: false })
    await launch('5.0.0')
    expect(readCache()).toMatchObject({ passed: false, retried: false })
    healthy = true // the first failure was transient
    loaded.generates = []
    await launch('5.0.0')
    expect(selfTestCalls(loaded, 'q8')).toHaveLength(3)
    expect(readCache()).toEqual({ appVersion: '5.0.0', dtype: 'q8', passed: true, gate: kokoroGateKey() })
    expect(kokoroReady()).toBe(true)
  })

  it('goes sticky after the retry also fails: a third launch does not load or re-test', async () => {
    const loaded = installEngine(() => nanClip(), { q8: true, fp32: false })
    await launch('5.1.0')
    await launch('5.1.0')
    expect(readCache()).toMatchObject({ passed: false, retried: true })
    loaded.generates = []
    loaded.dtype = ''
    await launch('5.1.0')
    expect(loaded.generates).toEqual([])
    expect(loaded.dtype).toBe('')
    expect(errorSpy.mock.calls.some((a) => String(a[0]).includes('failed on two launches'))).toBe(true)
  })

  it('treats a cache written under different gate thresholds as a miss (pass and fail)', async () => {
    const loaded = installEngine(() => healthyRaw())
    for (const passed of [true, false]) {
      writeFileSync(
        cachePath(),
        JSON.stringify({ appVersion: '5.2.0', dtype: 'q8', passed, gate: 's2|peak1|rms0.01-0.35|n1|deadbeef', retried: true }) + '\n'
      )
      loaded.generates = []
      await launch('5.2.0')
      expect(selfTestCalls(loaded, 'q8')).toHaveLength(3) // re-tested, not trusted
      expect(readCache()).toMatchObject({ passed: true, gate: kokoroGateKey() })
    }
  })

  it('treats an old-format cache file (no gate field) as a miss', async () => {
    const loaded = installEngine(() => healthyRaw())
    writeFileSync(cachePath(), JSON.stringify({ appVersion: '5.3.0', dtype: 'q8', passed: false }) + '\n')
    await launch('5.3.0')
    expect(selfTestCalls(loaded, 'q8')).toHaveLength(3)
    expect(readCache()).toMatchObject({ passed: true, gate: kokoroGateKey() })
    // an old passed:true must not skip the new 3-phrase test either
    writeFileSync(cachePath(), JSON.stringify({ appVersion: '5.3.1', dtype: 'q8', passed: true }) + '\n')
    loaded.generates = []
    await launch('5.3.1')
    expect(selfTestCalls(loaded, 'q8')).toHaveLength(3)
  })

  it('gate key changes with the thresholds and phrase set it is built from', () => {
    const key = kokoroGateKey()
    expect(key).toContain(`peak${KOKORO_SANITY_PEAK_MAX}`)
    expect(key).toContain(`rms${KOKORO_SANITY_RMS_MIN}-${KOKORO_SANITY_RMS_MAX}`)
    expect(key).toContain('n3')
  })

  it('ignores a malformed cache file', async () => {
    const loaded = installEngine(() => healthyRaw())
    writeFileSync(cachePath(), '{not json')
    await launch('5.4.0')
    expect(selfTestCalls(loaded, 'q8')).toHaveLength(3)
  })
})

describe('q8 failure logging', () => {
  it('says switching to fp32 only when an fp32 model is present, and not otherwise', async () => {
    installEngine((dtype) => (dtype === 'q8' ? nanClip() : healthyRaw()), { q8: true, fp32: true })
    setKokoroCache(dir, { appVersion: '6.0.0', arch: 'arm64' })
    await synthesizeKokoro('Operator.')
    expect(errorSpy.mock.calls.some((a) => String(a[0]).includes('switching to fp32'))).toBe(true)

    errorSpy.mockClear()
    resetKokoroForTests()
    rmSync(join(dir, 'sanity-self-test.json'), { force: true })
    rmSync(join(dir, 'onnx-community', 'Kokoro-82M-v1.0-ONNX', 'onnx', 'model.onnx'), { force: true })
    installEngine((dtype) => (dtype === 'q8' ? nanClip() : healthyRaw()), { q8: true, fp32: false })
    setKokoroCache(dir, { appVersion: '6.0.1', arch: 'arm64' })
    await synthesizeKokoro('Operator.')
    const logs = errorSpy.mock.calls.map((a) => String(a[0]))
    expect(logs.some((l) => l.includes('switching to fp32'))).toBe(false)
    expect(logs.some((l) => l.includes('no fp32 model is shipped or cached'))).toBe(true)
  })

  it('logs accurately when x64 fp32 itself fails', async () => {
    installEngine(() => nanClip())
    setKokoroCache(dir, { appVersion: '6.1.0', arch: 'x64' })
    await expect(synthesizeKokoro('Operator.')).resolves.toBeNull()
    const logs = errorSpy.mock.calls.map((a) => String(a[0]))
    expect(logs.some((l) => l.includes('fp32 failed the startup self-test; falling back to espeak-ng'))).toBe(true)
    expect(logs.some((l) => l.includes('switching to fp32'))).toBe(false)
  })
})
