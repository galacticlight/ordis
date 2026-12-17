/**
 * Visualizer persona accents (XDE-17). Enum only crosses the process boundary; the colours live here and in
 * the viz page (src/vizWindow/palette.ts), pinned equal by tests/vizPersona.test.ts and derived from the
 * XDE-15 palettes (src/shared/personality/profiles.ts). No red anywhere: red is reserved for hibernation.
 */
export const VIZ_PERSONAS = ['ordis', 'ship-cephalon', 'avatar', 'moss-verdin'] as const
export type VizPersona = (typeof VIZ_PERSONAS)[number]

export interface VizAccent {
  /** The single restrained accent. */
  accent: number
  /** A quieter companion tone (silver / steel / pale violet). */
  secondary: number
}

export const VIZ_ACCENTS: Readonly<Record<VizPersona, Readonly<VizAccent>>> = {
  // Muted gold #C4A46A (ORDIS_PALETTE.gold, the cube frame) with the ordis skin's mercury silver.
  ordis: { accent: 0xc4a46a, secondary: 0xc3ccd2 },
  // Ship Cephalon: steel-cyan core with the steel frame tone.
  'ship-cephalon': { accent: 0x3fc7d9, secondary: 0x8ea4b8 },
  // Avatar: deep violet frame with its pale violet highlight.
  avatar: { accent: 0x8c6fd6, secondary: 0xb39cf0 },
  // Moss Verdin: muted sage frame (CHARACTER_PROFILE_PALETTES['moss-verdin'].gold) with its pale sage highlight.
  'moss-verdin': { accent: 0x809e80, secondary: 0xb3ccb0 }
}

export function isVizPersona(value: unknown): value is VizPersona {
  return typeof value === 'string' && (VIZ_PERSONAS as readonly string[]).includes(value)
}

/** Profiles off (null) shows the default Ordis look. */
export function vizPersonaFor(active: string | null | undefined): VizPersona {
  return isVizPersona(active) ? active : 'ordis'
}
