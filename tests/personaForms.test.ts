/**
 * XDE-18 persona replacement forms: host switching, facade routing, status -> state mapping,
 * governor, deterministic motion, Moss Verdin LDVE-7 blossom mix, and source guards.
 * Node environment with a fake DOM and fake factories (no WebGL).
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  createPersonaFormHost,
  personaStateFor,
  siblingCanvasStyle,
  type AvatarCanvasLike,
  type CanvasLike,
  type CubeLike,
  type PersonaFormKind
} from '../src/renderer/src/personaFormHost'
import type { CompanionStatus } from '../src/shared/types'
import type { FormState, PersonaForm } from '../src/renderer/src/avatar/personaForms/formCommon'
import { FormVoiceDrive, formStateForStatus, voiceDriveFromRms } from '../src/renderer/src/avatar/personaForms/formCommon'
import {
  AVATAR_TIERS,
  GOV,
  LADDER,
  MOSS_TIERS,
  MOSS_CAPS_MAX,
  createGovernor,
  parsePreviewParams,
  pixelRatioFor,
  type TierName
} from '../src/renderer/src/avatar/personaForms/formGovernor'
import { speechEnv, actPulses, lockIn, actBeat, ACT } from '../src/renderer/src/avatar/personaForms/avatarMotion'
import {
  speechEnv as mossSpeechEnv,
  bloomProgress,
  completionWave,
  sapFront,
  ACT as MOSS_ACT
} from '../src/renderer/src/avatar/personaForms/mossMotion'
import { buildTree, BLOOD_FRAC } from '../src/renderer/src/avatar/personaForms/mossTree'
import { avatarFocalFor } from '../src/renderer/src/avatar/AvatarPersonaForm'
import { mossCameraDistance } from '../src/renderer/src/avatar/MossVerdinForm'

const root = resolve(__dirname, '..')
const read = (p: string): string => readFileSync(resolve(root, p), 'utf8')
const sha = (p: string): string => createHash('sha256').update(readFileSync(resolve(root, p))).digest('hex')

// ---------- fakes ----------
interface FakeStyle {
  cssText: string
  visibility: string
}

class FakeCanvas implements CanvasLike {
  style: FakeStyle = { cssText: '', visibility: '' }
  width = 300
  height = 150
  clientWidth = 420
  clientHeight = 560
  offsetLeft = 0
  offsetTop = 0
  offsetWidth = 420
  offsetHeight = 560
  attrs: Record<string, string> = {}
  removed = false
  parent: FakeParent | null = null
  next: FakeCanvas | null = null
  setAttribute(name: string, value: string): void {
    this.attrs[name] = value
  }
  remove(): void {
    this.removed = true
    if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this)
  }
}

class FakeParent {
  children: FakeCanvas[] = []
  insertBefore(node: CanvasLike, ref: CanvasLike | null): unknown {
    const n = node as FakeCanvas
    n.parent = this
    const i = ref ? this.children.indexOf(ref as FakeCanvas) : -1
    if (i >= 0) this.children.splice(i, 0, n)
    else this.children.push(n)
    return n
  }
}

class FakeAvatarCanvas extends FakeCanvas implements AvatarCanvasLike {
  parentElement: FakeParent | null
  nextSibling: CanvasLike | null = null
  constructor(parent: FakeParent) {
    super()
    this.parentElement = parent
  }
}

class FakeCube implements CubeLike {
  calls: string[] = []
  disposed = false
  constructor(readonly canvas: unknown, readonly id: number) {}
  setStatus(s: CompanionStatus): void {
    this.calls.push('status:' + s)
  }
  setVoiceAmp(rms: number): void {
    this.calls.push('amp:' + rms)
  }
  pushVoice(_s: Float32Array, rate: number): void {
    this.calls.push('push:' + rate)
  }
  resize(w: number, h: number): void {
    this.calls.push('resize:' + w + 'x' + h)
  }
  dispose(): void {
    this.disposed = true
  }
}

class FakeForm implements PersonaForm {
  state: FormState = 'idle'
  calls: string[] = []
  disposed = false
  constructor(readonly kind: PersonaFormKind, readonly canvas: unknown) {}
  setStatus(s: CompanionStatus): void {
    this.calls.push('status:' + s)
  }
  setState(s: FormState): FormState {
    this.state = s
    this.calls.push('state:' + s)
    return s
  }
  getState(): FormState {
    return this.state
  }
  setVoiceAmp(rms: number): void {
    this.calls.push('amp:' + rms)
  }
  pushVoice(_s: Float32Array, rate: number): void {
    this.calls.push('push:' + rate)
  }
  resize(w: number, h: number): void {
    this.calls.push('resize:' + w + 'x' + h)
  }
  pause(): void {}
  resume(): void {}
  dispose(): void {
    this.disposed = true
  }
}

function setup() {
  const parent = new FakeParent()
  const avatar = new FakeAvatarCanvas(parent)
  const hit = new FakeCanvas()
  parent.children = [avatar, hit]
  avatar.nextSibling = hit
  const cubes: FakeCube[] = []
  const forms: FakeForm[] = []
  const canvases: FakeCanvas[] = []
  const themed: FakeCube[] = []
  const initial = new FakeCube(avatar, 0)
  cubes.push(initial)
  const host = createPersonaFormHost<FakeCube>({
    avatarCanvas: avatar,
    createCanvas: () => {
      const c = new FakeCanvas()
      canvases.push(c)
      return c
    },
    createCube: (c) => {
      const cube = new FakeCube(c, cubes.length)
      cubes.push(cube)
      return cube
    },
    createForm: (kind, c) => {
      const f = new FakeForm(kind, c)
      forms.push(f)
      return f
    },
    initialCube: initial,
    onCubeChanged: (c) => themed.push(c)
  })
  return { parent, avatar, hit, cubes, forms, canvases, themed, initial, host }
}

describe('persona form host: construction rules', () => {
  it('off / ordis / ship-cephalon construct nothing and leave #avatar untouched', () => {
    for (const profile of [null, 'ordis', 'ship-cephalon'] as const) {
      const t = setup()
      t.host.setProfile(profile)
      expect(t.canvases).toHaveLength(0)
      expect(t.forms).toHaveLength(0)
      expect(t.cubes).toHaveLength(1)
      expect(t.avatar.style.visibility).toBe('')
      expect(t.parent.children).toEqual([t.avatar, t.hit])
      expect(t.host.activeKind()).toBeNull()
      expect(t.host.currentCube()).toBe(t.initial)
      t.host.facade.setStatus('speaking')
      expect(t.initial.calls).toEqual(['status:speaking'])
    }
  })

  it("constructs a form only for 'avatar' and 'moss-verdin', on a sibling canvas over #avatar", () => {
    for (const profile of ['avatar', 'moss-verdin'] as const) {
      const t = setup()
      t.host.setProfile(profile)
      expect(t.forms.map((f) => f.kind)).toEqual([profile])
      expect(t.canvases).toHaveLength(1)
      expect(t.parent.children).toEqual([t.avatar, t.canvases[0], t.hit])
      expect(t.avatar.style.visibility).toBe('hidden')
      expect(t.initial.disposed).toBe(true)
      expect(t.host.currentCube()).toBeNull()
      const css = t.canvases[0]!.style.cssText
      expect(css).toContain('position:absolute')
      expect(css).toContain('pointer-events:none')
      expect(css).toContain('width:420px')
      // idempotent
      t.host.setProfile(profile)
      expect(t.forms).toHaveLength(1)
      expect(t.canvases).toHaveLength(1)
    }
  })

  it('switching avatar -> moss-verdin builds the new form on a fresh canvas, then disposes the first form and its canvas (XDE-19)', () => {
    const t = setup()
    t.host.setProfile('avatar')
    t.host.setProfile('moss-verdin')
    expect(t.forms.map((f) => f.kind)).toEqual(['avatar', 'moss-verdin'])
    expect(t.forms[0]!.disposed).toBe(true)
    expect(t.forms[1]!.disposed).toBe(false)
    expect(t.canvases).toHaveLength(2)
    expect(t.canvases[0]!.removed).toBe(true)
    expect(t.parent.children).toEqual([t.avatar, t.canvases[1], t.hit])
    expect(t.canvases[1]!.style.visibility).toBe('')
    expect(t.avatar.style.visibility).toBe('hidden')
    expect(t.host.activeKind()).toBe('moss-verdin')
    t.host.setProfile('avatar')
    expect(t.forms[1]!.disposed).toBe(true)
    expect(t.forms[2]!.kind).toBe('avatar')
  })

  it('switching back restores a working cube: factory called on #avatar, #avatar unhidden, sibling removed, theme re-pointed', () => {
    for (const back of [null, 'ordis', 'ship-cephalon'] as const) {
      const t = setup()
      t.host.setProfile('moss-verdin')
      t.host.facade.setStatus('thinking')
      t.host.setProfile(back)
      expect(t.forms[0]!.disposed).toBe(true)
      expect(t.canvases[0]!.removed).toBe(true)
      expect(t.parent.children).toEqual([t.avatar, t.hit])
      expect(t.avatar.style.visibility).toBe('')
      expect(t.cubes).toHaveLength(2)
      const fresh = t.cubes[1]!
      expect(fresh.canvas).toBe(t.avatar)
      expect(t.host.currentCube()).toBe(fresh)
      expect(t.themed).toEqual([fresh])
      expect(fresh.calls).toContain('status:thinking')
      t.host.facade.setStatus('speaking')
      t.host.facade.pushVoice(new Float32Array(4), 24000)
      t.host.facade.resize(400, 500)
      expect(fresh.calls.slice(-3)).toEqual(['status:speaking', 'push:24000', 'resize:400x500'])
      // and back to a form again
      t.host.setProfile('avatar')
      expect(fresh.disposed).toBe(true)
      expect(t.forms[1]!.kind).toBe('avatar')
    }
  })
})

describe('persona form host: facade routing and state mapping', () => {
  it('facade forwards voice + resize calls to the active form only', () => {
    const t = setup()
    t.host.facade.resize(420, 560)
    t.host.setProfile('avatar')
    const f = t.forms[0]!
    t.host.facade.setVoiceAmp(0.3)
    t.host.facade.pushVoice(new Float32Array(8), 22050)
    t.host.facade.resize(300, 450)
    expect(f.calls).toContain('amp:0.3')
    expect(f.calls).toContain('push:22050')
    expect(f.calls).toContain('resize:300x450')
    expect(t.canvases[0]!.style.cssText).toContain('width:300px')
    expect(t.canvases[0]!.style.cssText).toContain('height:450px')
    expect(t.initial.calls).toEqual(['resize:420x560'])
  })

  it('status mapping: speaking -> speak, idle/listening -> idle, thinking -> idle (held)', () => {
    expect(personaStateFor('speaking', false)).toBe('speak')
    expect(personaStateFor('idle', false)).toBe('idle')
    expect(personaStateFor('listening', false)).toBe('idle')
    expect(personaStateFor('thinking', false)).toBe('idle')
    expect(formStateForStatus('speaking')).toBe('speak')
    expect(formStateForStatus('thinking')).toBe('idle')
    const t = setup()
    t.host.setProfile('avatar')
    const f = t.forms[0]!
    t.host.facade.setStatus('thinking')
    expect(f.getState()).toBe('idle')
    t.host.facade.setStatus('speaking')
    expect(f.getState()).toBe('speak')
    t.host.facade.setStatus('listening')
    expect(f.getState()).toBe('idle')
  })

  it('tool-status chunk -> act until the next token / done / error / status change', () => {
    const t = setup()
    t.host.setProfile('moss-verdin')
    const f = t.forms[0]!
    t.host.facade.setStatus('thinking')
    t.host.noteChunk('status')
    expect(f.getState()).toBe('act')
    t.host.noteChunk('status')
    expect(f.getState()).toBe('act')
    t.host.noteChunk('token')
    expect(f.getState()).toBe('speak')
    t.host.noteChunk('status')
    expect(f.getState()).toBe('act')
    t.host.noteChunk('done')
    expect(f.getState()).toBe('speak') // tokens were streamed before the tool line
    t.host.facade.setStatus('idle')
    t.host.noteChunk('status')
    expect(f.getState()).toBe('act')
    t.host.noteChunk('error')
    expect(f.getState()).toBe('idle')
    t.host.noteChunk('status')
    t.host.facade.setStatus('listening')
    expect(f.getState()).toBe('idle')
  })

  it('chunk notifications never reach the cube', () => {
    const t = setup()
    t.host.noteChunk('status')
    t.host.noteChunk('token')
    expect(t.initial.calls).toEqual([])
  })

  it('sibling style is inline, absolute and non-interactive', () => {
    const s = siblingCanvasStyle({ left: 0, top: 3, width: 420, height: 560 })
    expect(s).toBe('position:absolute;left:0px;top:3px;width:420px;height:560px;display:block;pointer-events:none')
  })
})

describe('form voice drive', () => {
  it('scales RMS, holds setVoiceAmp for 300 ms and follows a pushed clip envelope', () => {
    let now = 1000
    const v = new FormVoiceDrive(() => now)
    expect(voiceDriveFromRms(0.1)).toBeCloseTo(0.5)
    expect(voiceDriveFromRms(5)).toBe(1)
    expect(v.current()).toBeNull()
    v.setVoiceAmp(0.1)
    expect(v.current()).toBeCloseTo(0.5)
    now += 301
    expect(v.current()).toBeNull()
    const clip = new Float32Array(24000).fill(0.2)
    v.pushVoice(clip, 24000)
    expect(v.current()).toBeCloseTo(1)
    now += 1100
    expect(v.current()).toBeNull()
    v.pushVoice(clip, 24000)
    v.onStatus('listening')
    expect(v.current()).toBeNull()
  })
})

// ---------- governor (ported from qa/governor.test.mjs of both prototypes) ----------
function run(
  g: ReturnType<typeof createGovernor>,
  t0: number,
  ms: number,
  dt: number | ((tier: TierName) => number),
  work: number
): { t: number; changes: Array<{ t: number; tier: TierName }> } {
  let t = t0
  const changes: Array<{ t: number; tier: TierName }> = []
  while (t < t0 + ms) {
    const d = typeof dt === 'function' ? dt(g.tier) : dt
    t += d
    if (g.onFrame(d, work, t)) changes.push({ t, tier: g.tier })
  }
  return { t, changes }
}

describe('persona governor', () => {
  it('tier tables match the briefs', () => {
    expect(LADDER).toEqual(['floor', 'low', 'std', 'high'])
    for (const T of [AVATAR_TIERS, MOSS_TIERS]) {
      expect([T.low.scale, T.low.maxPR, T.low.fps]).toEqual([0.5, 1.0, 30])
      expect([T.std.scale, T.std.maxPR, T.std.fps]).toEqual([0.85, 1.5, 60])
      expect([T.high.scale, T.high.maxPR, T.high.fps]).toEqual([1.0, 2.0, 60])
      expect([T.floor.scale, T.floor.maxPR, T.floor.fps]).toEqual([0.35, 0.6, 15])
    }
    expect(AVATAR_TIERS.low.steps).toBeLessThan(AVATAR_TIERS.std.steps)
    expect(AVATAR_TIERS.std.steps).toBeLessThan(AVATAR_TIERS.high.steps)
    for (const k of ['canopy', 'falling', 'blooms', 'motes'] as const) {
      expect(MOSS_TIERS.floor[k]).toBeLessThan(MOSS_TIERS.low[k])
      expect(MOSS_TIERS.low[k]).toBeLessThan(MOSS_TIERS.std[k])
      expect(MOSS_TIERS.std[k]).toBeLessThan(MOSS_TIERS.high[k])
      expect(MOSS_TIERS.high[k]).toBe(MOSS_CAPS_MAX[k])
    }
  })

  it('preview params: defaults, tier lock, auto ceiling, state, junk ignored', () => {
    const d = parsePreviewParams('')
    expect([d.ceiling, d.locked, d.forced, d.state, d.debug]).toEqual(['low', false, null, 'idle', false])
    expect(parsePreviewParams('?tier=high').locked).toBe(true)
    expect(parsePreviewParams('?tier=std&auto=1').locked).toBe(false)
    expect(parsePreviewParams('?tier=std&auto=1').ceiling).toBe('std')
    expect(parsePreviewParams('?tier=floor').ceiling).toBe('low')
    expect(parsePreviewParams('?tier=ultra').invalidTier).toBe('ultra')
    for (const s of ['idle', 'speak', 'act'] as const) expect(parsePreviewParams('?state=' + s).state).toBe(s)
    expect(parsePreviewParams('?state=dance').state).toBe('idle')
    expect(parsePreviewParams('?t=3').freeze).toBeNull()
    expect(parsePreviewParams('?test=1&t=3').freeze).toBe(3)
    expect(parsePreviewParams('?alpha=1').alpha).toBe(true)
  })

  it('pixel ratio per tier', () => {
    expect(pixelRatioFor('low', 1)).toBe(0.5)
    expect(pixelRatioFor('low', 2)).toBe(1.0)
    expect(pixelRatioFor('std', 2)).toBe(1.5)
    expect(pixelRatioFor('high', 3)).toBe(2.0)
    expect(pixelRatioFor('floor', 2)).toBe(0.6)
  })

  it('warm-up samples are ignored', () => {
    const g = createGovernor({ ceiling: 'low', now: 0 })
    const r = run(g, 0, GOV.warmupMs - 150, 100, 90)
    expect(r.changes).toHaveLength(0)
    expect(g.state.emaDt).toBeNull()
  })

  it('sustained overload steps down one tier at a time to floor, honouring sustain + cooldown', () => {
    const g = createGovernor({ ceiling: 'high', now: 0 })
    let r = run(g, 0, GOV.warmupMs + GOV.overSustainMs - 200, 40, 2)
    expect(g.tier).toBe('high')
    r = run(g, r.t, GOV.cooldownMs - r.t + 200, 40, 2)
    expect(g.tier).toBe('std')
    run(g, r.t, 60000, 200, 2)
    const times = g.state.changes.map((c) => c.at)
    for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(GOV.cooldownMs)
    expect(g.tier).toBe('floor')
  })

  it('short spikes do not step down', () => {
    const g = createGovernor({ ceiling: 'std', now: 0 })
    let t = 0
    for (let i = 0; i < 3000; i++) {
      const d = i % 60 === 0 ? 80 : 16.7
      t += d
      g.onFrame(d, 1, t)
    }
    expect(g.tier).toBe('std')
  })

  it('recovery is conservative: needs sustained headroom and time since the last step down', () => {
    const g = createGovernor({ ceiling: 'std', now: 0 })
    let r = run(g, 0, 6000, 40, 2)
    expect(g.tier).toBe('low')
    const onBudget = (tier: TierName): number => 1000 / AVATAR_TIERS[tier].fps + 0.05
    r = run(g, r.t, GOV.recoverSustainMs - 1000, onBudget, 1)
    expect(g.tier).toBe('low')
    run(g, r.t, GOV.recoverAfterDownMs, onBudget, 1)
    expect(g.tier).toBe('std')
    expect(g.state.changes).toHaveLength(2)
  })

  it('failed recovery doubles the backoff', () => {
    const g = createGovernor({ ceiling: 'std', now: 0 })
    let r = run(g, 0, 6000, 40, 2)
    r = run(g, r.t, GOV.recoverAfterDownMs + 1000, (tier) => 1000 / AVATAR_TIERS[tier].fps + 0.05, 1)
    expect(g.tier).toBe('std')
    run(g, r.t, 9000, 40, 2)
    expect(g.tier).toBe('low')
    expect(g.state.backoff).toBe(2)
  })

  it('locked tier never changes; battery ceiling caps auto mode', () => {
    const g = createGovernor({ ceiling: 'high', locked: true, now: 0 })
    run(g, 0, 30000, 200, 150)
    expect(g.tier).toBe('high')
    expect(g.state.state).toBe('locked')
    const a = createGovernor({ ceiling: 'std', now: 0 })
    expect(a.setBatteryCeiling('low', 10)).toBe(true)
    expect(a.tier).toBe('low')
    const b = createGovernor({ ceiling: 'std', now: 0 })
    b.setBatteryCeiling('floor', 10)
    expect(b.tier).toBe('floor')
  })
})

describe('deterministic motion functions', () => {
  it('avatar: speech envelope bounded with pauses and crests; pulses + lock-in deterministic', () => {
    let min = 1
    let max = 0
    let zeros = 0
    for (let t = 0; t < 35; t += 0.01) {
      const e = speechEnv(t)
      min = Math.min(min, e)
      max = Math.max(max, e)
      if (e === 0) zeros++
    }
    expect(min).toBeGreaterThanOrEqual(0)
    expect(max).toBeLessThanOrEqual(1)
    expect(max).toBeGreaterThan(0.8)
    expect(zeros).toBeGreaterThan(100)
    const p = actPulses(0.33)
    expect(Math.abs(p[0]!.r - 0.495)).toBeLessThan(1e-9)
    expect(p[0]!.i).toBeGreaterThan(0.5)
    expect(p[1]!.i).toBe(0)
    expect(lockIn(0)).toBe(0)
    expect(lockIn(ACT.lockStep * ACT.lockSteps + 0.01)).toBe(0)
    expect(lockIn(0.45)).toBeGreaterThan(lockIn(0.2))
    expect(actBeat(0)).toBe(1)
    expect(actBeat(0.5)).toBeLessThan(0.05)
    for (const t of [0.1, 1.7, 4.2]) expect(speechEnv(t)).toBe(speechEnv(t))
  })

  it('moss: same speech cadence; cascade, completion wave and sap deterministic', () => {
    for (let t = 0; t < 10; t += 0.37) expect(mossSpeechEnv(t)).toBe(speechEnv(t))
    expect(bloomProgress(0)).toBe(0)
    expect(bloomProgress(MOSS_ACT.cascade / 2)).toBeGreaterThan(0.5)
    expect(bloomProgress(MOSS_ACT.cascade / 2)).toBeLessThan(0.6)
    expect(bloomProgress(MOSS_ACT.cascade)).toBeGreaterThanOrEqual(1)
    expect(bloomProgress(100)).toBe(1.25)
    let prev = 0
    for (let t = 0; t < 30; t += 0.05) {
      const b = bloomProgress(t)
      expect(b).toBeGreaterThanOrEqual(prev)
      prev = b
    }
    expect(completionWave(MOSS_ACT.cascade - 0.01)).toBe(-1)
    expect(completionWave(MOSS_ACT.cascade + MOSS_ACT.wave / 2)).toBeGreaterThan(0.4)
    expect(sapFront(0)).toBe(-1)
    expect(sapFront(MOSS_ACT.sap * 0.5)).toBeCloseTo(0.5, 9)
  })
})

describe('Moss Verdin LDVE-7 blossoms', () => {
  it('kind mix per tier cap: floor 24 = 14/10, low 40 = 22/18, std 64 = 36/28, high 96 = 53/43', () => {
    const tree = buildTree(11)
    expect(BLOOD_FRAC).toBe(0.45)
    expect(tree.blooms).toHaveLength(96)
    const mix = (cap: number): [number, number] => {
      const slice = tree.blooms.slice(0, cap)
      const red = slice.filter((b) => b.kind === 1).length
      return [slice.length - red, red]
    }
    expect(mix(MOSS_TIERS.floor.blooms)).toEqual([14, 10])
    expect(mix(MOSS_TIERS.low.blooms)).toEqual([22, 18])
    expect(mix(MOSS_TIERS.std.blooms)).toEqual([36, 28])
    expect(mix(MOSS_TIERS.high.blooms)).toEqual([53, 43])
  })

  it('blossom positions, sizes and kinds are seed-deterministic', () => {
    const a = buildTree(11)
    const b = buildTree(11)
    expect(JSON.stringify(a.blooms)).toBe(JSON.stringify(b.blooms))
    expect(JSON.stringify(a.leaves)).toBe(JSON.stringify(b.leaves))
    const c = buildTree(12)
    expect(JSON.stringify(c.blooms)).not.toBe(JSON.stringify(a.blooms))
  })
})

describe('portrait framing helpers', () => {
  it('avatar focal keeps the landscape focal in landscape and narrows in portrait', () => {
    expect(avatarFocalFor(1920, 1080)).toBe(1.4)
    expect(avatarFocalFor(420, 640)).toBeCloseTo(1.4 * (420 / 640) / 0.8, 6)
  })

  it('moss fit is width-limited in portrait (aspect < 0.8) and further away than a landscape fit', () => {
    const bounds = buildTree(11).bounds
    const portrait = mossCameraDistance(bounds, 420 / 640, 26)
    const landscape = mossCameraDistance(bounds, 16 / 9, 26)
    expect(portrait).toBeGreaterThan(landscape)
    const halfW = Math.max(-bounds.minX, bounds.maxX) * 1.1
    const tv = Math.tan((26 * Math.PI) / 360)
    expect(portrait).toBeCloseTo(Math.max(((bounds.maxY - bounds.minY) / 2) * 1.36 / tv, halfW / (tv * (420 / 640))) + 0.6, 9)
  })
})

describe('source guards', () => {
  const files = [
    'src/renderer/src/avatar/AvatarPersonaForm.ts',
    'src/renderer/src/avatar/MossVerdinForm.ts',
    'src/renderer/src/personaFormHost.ts',
    'src/renderer/src/avatar/personaForms/formGovernor.ts',
    'src/renderer/src/avatar/personaForms/formCommon.ts',
    'src/renderer/src/avatar/personaForms/avatarShaders.ts',
    'src/renderer/src/avatar/personaForms/avatarMotion.ts',
    'src/renderer/src/avatar/personaForms/mossShaders.ts',
    'src/renderer/src/avatar/personaForms/mossMotion.ts',
    'src/renderer/src/avatar/personaForms/mossTree.ts'
  ]

  it('new files never import overlay.css or OrdisAvatar, and carry no window hooks or owner name', () => {
    for (const f of files) {
      const src = read(f)
      const imports = src.split('\n').filter((l) => /^\s*(?:import|export)\b.*\bfrom\b|\bimport\s*\(/.test(l)).join('\n')
      expect(imports, f).not.toMatch(/overlay\.css/)
      expect(imports, f).not.toMatch(/OrdisAvatar/)
      expect(src, f).not.toMatch(/__ordis/)
      expect(src, f).not.toMatch(/Pr"'ince/)
    }
  })

  it('sealed files stay byte-identical', () => {
    expect(sha('src/renderer/src/avatar/OrdisAvatar.ts')).toBe('c5ec1b5b4956f5897bff9c3d27feb6180dc6dc35eb03e8460faee97e8ff246c4')
    expect(sha('src/renderer/src/overlay.css')).toBe('66d99203f57a1f64742d831f41cc9417a2dfb1c05619466d90afbb472681bebe')
  })

  it('profileTheme still exposes setAvatar for cube recreation', () => {
    expect(read('src/renderer/src/profileTheme.ts')).toMatch(/setAvatar\(avatar: ThemableAvatar\): void/)
  })
})
