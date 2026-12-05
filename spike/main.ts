import { OrdisAvatar } from '../src/renderer/src/avatar/OrdisAvatar'

function mustCanvas(id: string): HTMLCanvasElement {
  const el = document.getElementById(id)
  if (!(el instanceof HTMLCanvasElement)) throw new Error(`missing #${id}`)
  return el
}

function stats(times: number[]): { median: number; mean: number; p95: number; n: number } {
  const sorted = [...times].sort((a, b) => a - b)
  const n = sorted.length
  const mean = sorted.reduce((a, b) => a + b, 0) / Math.max(1, n)
  const median = sorted[Math.floor(n / 2)] ?? 0
  const p95 = sorted[Math.min(n - 1, Math.floor(n * 0.95))] ?? 0
  return { median, mean, p95, n }
}

function line(label: string, s: { median: number; mean: number; p95: number; n: number }): string {
  const f = (n: number) => n.toFixed(2)
  return `${label}: median ${f(s.median)} ms, mean ${f(s.mean)} ms, p95 ${f(s.p95)} ms (n=${s.n})`
}

const mesh = new OrdisAvatar(mustCanvas('mesh'), { renderPath: 'mesh' })
const ray = new OrdisAvatar(mustCanvas('raymarch'), { renderPath: 'raymarch' })
mesh.resize(420, 520)
ray.resize(420, 520)

const mode = new URLSearchParams(window.location.search).get('mode') === 'speak' ? 'speaking' : 'idle'
// Speak mode mirrors production after the fix: main has already sent status 'idle' while the
// queued Kokoro audio plays, so only the playback-timed voice envelope drives the core.
mesh.setStatus('idle')
ray.setStatus('idle')
if (mode === 'speaking') {
  const rate = 24_000
  const seconds = 30
  const voice = new Float32Array(rate * seconds)
  for (let i = 0; i < voice.length; i += 1) {
    const t = i / rate
    const syllable = Math.max(0, Math.sin(t * Math.PI * 2 * 3.1)) * (0.6 + 0.4 * Math.sin(t * 1.7))
    voice[i] = Math.sin(t * Math.PI * 2 * 170) * 0.28 * syllable
  }
  mesh.pushVoice(voice, rate)
  ray.pushVoice(voice, rate)
}

const warmup = 8
const frames = Number(new URLSearchParams(window.location.search).get('frames') ?? 90)

function waitFrames(n: number): Promise<void> {
  return new Promise((resolve) => {
    const step = (left: number): void => {
      if (left <= 0) resolve()
      else requestAnimationFrame(() => step(left - 1))
    }
    step(n)
  })
}

async function run(): Promise<void> {
  await waitFrames(warmup)
  const meshTimes = mesh.sampleGpuFrames(frames)
  const rayTimes = ray.sampleGpuFrames(frames)
  const gl = mesh.renderer.getContext() as WebGLRenderingContext
  const dbg = gl.getExtension('WEBGL_debug_renderer_info')
  const report = {
    mode,
    frames,
    renderPath: ray.getRenderPath(),
    drive: ray.getSpeechDrive(),
    userAgent: navigator.userAgent,
    webglVendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
    webglRenderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
    mesh: stats(meshTimes),
    raymarch: stats(rayTimes)
  }
  const text = [
    `status=${mode}  frames=${frames}`,
    line('mesh', report.mesh),
    line('raymarch', report.raymarch),
    `ratio (ray/mesh median): ${(report.raymarch.median / Math.max(0.001, report.mesh.median)).toFixed(2)}x`,
    navigator.userAgent
  ].join('\n')
  const el = document.getElementById('results')
  if (el) el.textContent = text
  ;(window as unknown as { __SPIKE_REPORT__: unknown }).__SPIKE_REPORT__ = report
  document.title = `spike-ready ${mode}`
}

void run().catch((err: unknown) => {
  const text = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err)
  const el = document.getElementById('results')
  if (el) el.textContent = text
  ;(window as unknown as { __SPIKE_ERROR__: string }).__SPIKE_ERROR__ = text
  document.title = 'spike-error'
})
