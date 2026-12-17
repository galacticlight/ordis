/**
 * Ordis neural context window: page entry (XDE-17). Bundled with vendored three 0.170.0 into one offline HTML file by
 * scripts/buildVizWindow.mjs. Strict no-network CSP is in the page head.
 *
 * Live input: the Swift helper calls window.__ordisVizPushLine(line) (one NDJSON line from Electron main) via
 * WKWebView callAsyncJavaScript. window.__ordisVizPush(frame) takes an already-parsed frame object.
 * URL params: demo=1 (synthetic replay), persona=ordis|ship-cephalon|avatar|moss-verdin|cycle (cycle: demo rotates
 * through all four personas, one per cycle), quality=high|mid|low, seed=<n>.
 */
import { startDemo } from './demo'
import { Governor, QUALITY_SPECS, type Quality } from './governor'
import { isPagePersona, type PagePersona } from './palette'
import { parseFrame, parseLine, type PageEvent } from './protocol'
import { ContextScene } from './scene'

declare global {
  interface Window {
    __ordisVizPush?: (frame: unknown) => boolean
    __ordisVizPushLine?: (line: unknown) => boolean
    __ordisVizState?: () => Record<string, unknown>
  }
}

const params = new URLSearchParams(location.search)
const personaParam = params.get('persona')
const cyclePersonas = personaParam === 'cycle'
const persona: PagePersona = isPagePersona(personaParam) ? personaParam : 'ordis'
const qualityParam = params.get('quality')
const lockedQuality = qualityParam === 'high' || qualityParam === 'mid' || qualityParam === 'low' ? (qualityParam as Quality) : null
const reducedMotion = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches

const stats = { frames: 0, events: 0, rejected: 0, rendered: 0 }
const pending: PageEvent[] = []

function accept(events: PageEvent[] | null): boolean {
  if (!events) {
    stats.rejected++
    return false
  }
  stats.frames++
  stats.events += events.length
  for (const e of events) pending.push(e)
  // Bounded: drop oldest if the page fell behind (e.g. hidden).
  if (pending.length > 512) pending.splice(0, pending.length - 512)
  return true
}

window.__ordisVizPush = (frame: unknown) => accept(parseFrame(frame))
window.__ordisVizPushLine = (line: unknown) => accept(parseLine(line))

function webgl2Available(): boolean {
  try {
    const c = document.createElement('canvas')
    return !!c.getContext('webgl2')
  } catch {
    return false
  }
}

const canvas = document.getElementById('viz') as HTMLCanvasElement
let scene: ContextScene | null = null
const governor = new Governor(lockedQuality ?? 'high', {}, lockedQuality !== null)

if (webgl2Available()) {
  scene = new ContextScene({ canvas, persona, reducedMotion })
  const applyQuality = (q: Quality): void => {
    const spec = QUALITY_SPECS[q]
    scene!.resize(window.innerWidth, window.innerHeight, spec.dpr)
    scene!.setDensity(spec.density)
  }
  applyQuality(governor.quality)
  let resizeTimer = 0
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer)
    resizeTimer = window.setTimeout(() => applyQuality(governor.quality), 120)
  })

  let last = performance.now()
  let lastRender = 0
  let raf = 0
  const frame = (now: number): void => {
    raf = requestAnimationFrame(frame)
    const s = scene!
    while (pending.length > 0) s.apply(pending.shift()!)
    const spec = QUALITY_SPECS[governor.quality]
    // <= 30 fps active, <= 10 fps calm, slower still under Reduce Motion (brief 05 §4).
    const fps = reducedMotion ? Math.min(spec.idleFps, 10) : s.isActive() ? spec.activeFps : spec.idleFps
    const interval = 1000 / fps
    if (now - lastRender < interval - 2) return
    const dt = Math.min((now - last) / 1000, 0.25)
    const late = lastRender > 0 ? (now - lastRender) / interval : 1
    last = now
    lastRender = now
    const t0 = performance.now()
    s.update(dt, reducedMotion)
    s.render()
    stats.rendered++
    const before = governor.quality
    const q = governor.sample(performance.now() - t0, late, fps, now)
    if (q !== before) applyQuality(q)
  }
  raf = requestAnimationFrame(frame)
  // Zero frames while hidden or occluded (WKWebView / browser stop rAF too; this is belt and braces).
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      cancelAnimationFrame(raf)
    } else {
      last = performance.now()
      raf = requestAnimationFrame(frame)
    }
  })
}

window.__ordisVizState = () => ({
  ...stats,
  webgl: scene !== null,
  persona: scene?.persona ?? persona,
  quality: governor.quality,
  emaCostMs: Math.round(governor.emaCost * 100) / 100,
  demo: params.get('demo') === '1'
})

if (params.get('demo') === '1') {
  const seed = Number(params.get('seed') ?? '17')
  startDemo((line) => window.__ordisVizPushLine!(line), persona, Number.isFinite(seed) ? seed : 17, cyclePersonas)
}
