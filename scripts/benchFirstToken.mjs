#!/usr/bin/env node
// First-token latency benchmark for a local OpenAI-compatible server (G1/G13, feeds R6).
//
// THE NUMBERS ONLY COUNT WHEN RUN ON THE TARGET MAC (Mac Mini M1 16 GB today; M5 Pro 64 GB later).
// Any other host is labeled ILLUSTRATIVE and must not be reported as a finding.
//
// Usage:
//   node scripts/benchFirstToken.mjs --backend ollama --models qwen3.5:4b,gemma4:e4b [--runs 20] [--warmup 1]
//   node scripts/benchFirstToken.mjs --base http://127.0.0.1:9931/v1 --models ggml-org/Qwen3.5-4B-GGUF --out bench.json
//
// Measures, per run: ms from sending POST /chat/completions (stream) to the first non-empty delta.content.
// Warmup runs (model load) are excluded. Percentiles use nearest-rank on the measured runs only.
// Loopback only: any non-loopback --base is refused. Nothing is sent anywhere except that local server.
import { arch, cpus, platform, totalmem } from 'node:os'
import { writeFileSync } from 'node:fs'

const DEFAULT_BASES = {
  llamacpp: 'http://127.0.0.1:9931/v1',
  mlx: 'http://127.0.0.1:8080/v1',
  ollama: 'http://127.0.0.1:11434/v1'
}
const PROMPT = 'Operator here. Give me a one-sentence status report on the ship.'

function args(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i]
    if (key.startsWith('--')) out[key.slice(2)] = argv[i + 1]?.startsWith('--') ? 'true' : argv[++i]
  }
  return out
}

function isLoopback(url) {
  try {
    const u = new URL(url)
    return (u.protocol === 'http:' || u.protocol === 'https:') && !u.username && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)
  } catch {
    return false
  }
}

export function nearestRank(sorted, p) {
  if (sorted.length === 0) return null
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length))
  return sorted[rank - 1]
}

function thinkingOff(backend) {
  return backend === 'ollama' ? { reasoning_effort: 'none' } : { chat_template_kwargs: { enable_thinking: false } }
}

async function firstTokenMs(base, model, backend, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const started = performance.now()
  try {
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...thinkingOff(backend),
        model,
        stream: true,
        temperature: 0.7,
        max_tokens: 48,
        messages: [{ role: 'user', content: PROMPT }]
      }),
      signal: controller.signal,
      redirect: 'error'
    })
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`)
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let carry = ''
    while (true) {
      const { done, value } = await reader.read()
      if (done) throw new Error('stream ended without content')
      carry += decoder.decode(value, { stream: true })
      const lines = carry.split('\n')
      carry = lines.pop() ?? ''
      for (const line of lines) {
        const t = line.trim()
        if (!t.startsWith('data:') || t === 'data: [DONE]') continue
        try {
          const content = JSON.parse(t.slice(5)).choices?.[0]?.delta?.content
          if (typeof content === 'string' && content.length > 0) {
            const ms = performance.now() - started
            controller.abort() // stop generation; we only time the first token
            return ms
          }
        } catch {
          // ignore keepalives / partial JSON
        }
      }
    }
  } finally {
    clearTimeout(timer)
  }
}

async function main() {
  const a = args(process.argv.slice(2))
  const backend = a.backend ?? 'llamacpp'
  const base = (a.base ?? DEFAULT_BASES[backend] ?? '').replace(/\/+$/, '')
  const models = (a.models ?? '').split(',').map((m) => m.trim()).filter(Boolean)
  const runs = Number(a.runs ?? 20)
  const warmup = Number(a.warmup ?? 1)
  const timeoutMs = Number(a.timeout ?? 120000)
  if (!isLoopback(base)) {
    console.error(`Refusing non-loopback base URL: ${base}`)
    process.exit(2)
  }
  if (models.length === 0) {
    console.error('Pass --models a,b (ids as the local server knows them).')
    process.exit(2)
  }
  const host = { platform: platform(), arch: arch(), cpu: cpus()[0]?.model ?? 'unknown', totalMemGb: Math.round(totalmem() / 1e9) }
  const onTarget = host.platform === 'darwin' && host.arch === 'arm64'
  const label = onTarget
    ? 'Apple silicon host: valid for the target only if this is the Mac Mini named in the report'
    : 'ILLUSTRATIVE ONLY: not Apple silicon, not a finding for the M1 Mini'
  console.log(`# ${label}`)
  console.log(`# host ${JSON.stringify(host)} base ${base} backend ${backend} runs ${runs} warmup ${warmup}`)
  const results = []
  for (const model of models) {
    const samples = []
    const failures = []
    for (let i = 0; i < warmup + runs; i += 1) {
      try {
        const ms = await firstTokenMs(base, model, backend, timeoutMs)
        if (i >= warmup) samples.push(ms)
      } catch (error) {
        if (i >= warmup) failures.push(String(error?.message ?? error))
      }
    }
    const sorted = [...samples].sort((x, y) => x - y)
    const r = (v) => (v === null ? null : Math.round(v))
    const row = { model, measured: samples.length, failed: failures.length, p50Ms: r(nearestRank(sorted, 50)), p90Ms: r(nearestRank(sorted, 90)), p95Ms: r(nearestRank(sorted, 95)), samplesMs: samples.map(Math.round), failures }
    results.push(row)
    console.log(`${model}: n=${row.measured} failed=${row.failed} p50=${row.p50Ms ?? 'unrecorded'} ms p90=${row.p90Ms ?? 'unrecorded'} ms p95=${row.p95Ms ?? 'unrecorded'} ms`)
  }
  const report = { label, onTarget, host, base, backend, runs, warmup, prompt: PROMPT, method: 'ms from POST send to first non-empty delta.content; warmup excluded; nearest-rank percentiles', at: new Date().toISOString(), results }
  if (a.out) writeFileSync(a.out, JSON.stringify(report, null, 2))
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error)
    process.exit(1)
  })
}
