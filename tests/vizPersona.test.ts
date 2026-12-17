import { describe, expect, it } from 'vitest'
import { VizController } from '../src/main/viz/controller'
import type { VizHelperHandle } from '../src/main/viz/helperProcess'
import { VizTap } from '../src/main/viz/vizTap'
import { CHARACTER_PROFILE_PALETTES, ORDIS_PALETTE } from '../src/shared/personality/profiles'
import { VIZ_ACCENTS, VIZ_PERSONAS, vizPersonaFor } from '../src/shared/viz/persona'
import { INK, PAGE_ACCENTS, PAGE_PERSONAS } from '../src/vizWindow/palette'

function hueSat(value: number): { hue: number; sat: number } {
  const r = ((value >> 16) & 0xff) / 255
  const g = ((value >> 8) & 0xff) / 255
  const b = (value & 0xff) / 255
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const d = max - min
  let hue = 0
  if (d > 0) {
    if (max === r) hue = 60 * (((g - b) / d) % 6)
    else if (max === g) hue = 60 * ((b - r) / d + 2)
    else hue = 60 * ((r - g) / d + 4)
  }
  if (hue < 0) hue += 360
  return { hue, sat: max === 0 ? 0 : d / max }
}

describe('viz persona accents', () => {
  it('page palette mirrors the main-process palette exactly', () => {
    expect(PAGE_PERSONAS).toEqual([...VIZ_PERSONAS])
    expect(PAGE_ACCENTS).toEqual(VIZ_ACCENTS)
  })

  it('accents derive from the XDE-15 palettes (Ordis muted gold #C4A46A + silver, Ship steel-cyan, Avatar violet)', () => {
    expect(VIZ_ACCENTS.ordis.accent).toBe(ORDIS_PALETTE.gold)
    expect(VIZ_ACCENTS.ordis.accent).toBe(0xc4a46a)
    expect(VIZ_ACCENTS.ordis.secondary).toBe(CHARACTER_PROFILE_PALETTES.ordis.cyan)
    expect(VIZ_ACCENTS['ship-cephalon'].accent).toBe(CHARACTER_PROFILE_PALETTES['ship-cephalon'].cyan)
    expect(VIZ_ACCENTS['ship-cephalon'].secondary).toBe(CHARACTER_PROFILE_PALETTES['ship-cephalon'].gold)
    expect(VIZ_ACCENTS.avatar.accent).toBe(CHARACTER_PROFILE_PALETTES.avatar.gold)
    expect(VIZ_ACCENTS.avatar.secondary).toBe(CHARACTER_PROFILE_PALETTES.avatar.cyanHi)
    expect(INK).toBe(0x0b0a09)
  })

  it('no red: every saturated viz colour keeps its hue within 20..320 degrees', () => {
    for (const p of VIZ_PERSONAS) {
      for (const c of [VIZ_ACCENTS[p].accent, VIZ_ACCENTS[p].secondary]) {
        const { hue, sat } = hueSat(c)
        if (sat > 0.15) {
          expect(hue).toBeGreaterThanOrEqual(20)
          expect(hue).toBeLessThanOrEqual(320)
        }
      }
    }
  })

  it('profiles off maps to the default Ordis look', () => {
    expect(vizPersonaFor(null)).toBe('ordis')
    expect(vizPersonaFor('avatar')).toBe('avatar')
    expect(vizPersonaFor('crimson')).toBe('ordis')
  })

  it('the controller sends the active persona on start and follows switches (enum only)', async () => {
    const tap = new VizTap()
    const lines: string[] = []
    const handle: VizHelperHandle = {
      write: (l) => (lines.push(l), true),
      onDrain: () => undefined,
      onExit: () => undefined,
      close: async () => 'eof',
      exited: false
    }
    let current: 'ordis' | 'ship-cephalon' | 'avatar' = 'ship-cephalon'
    const c = new VizController({ tap, resolveHelper: () => ({ command: 'h', html: 'p' }), spawnHelper: () => handle, persona: () => current })
    c.setEnabled(true)
    current = 'avatar'
    tap.persona(current)
    tap.persona('ordis')
    tap.persona('crimson')
    await c.stop()
    const personas = lines.flatMap((l) => (JSON.parse(l) as { ev: Array<{ k: string; p?: string }> }).ev).filter((e) => e.k === 'persona')
    expect(personas.map((e) => e.p)).toEqual(['ship-cephalon', 'avatar', 'ordis'])
  })
})
