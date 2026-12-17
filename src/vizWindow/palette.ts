/**
 * Viz page palette (XDE-17). Mirrors src/shared/viz/persona.ts VIZ_ACCENTS (tests/vizPersona.test.ts pins them equal)
 * so the page bundle stays free of main-process imports. No red anywhere: red is reserved for hibernation.
 */
export const INK = 0x0b0a09

export type PagePersona = 'ordis' | 'ship-cephalon' | 'avatar' | 'moss-verdin'
export const PAGE_PERSONAS: readonly PagePersona[] = ['ordis', 'ship-cephalon', 'avatar', 'moss-verdin']

export const PAGE_ACCENTS: Readonly<Record<PagePersona, { accent: number; secondary: number }>> = {
  ordis: { accent: 0xc4a46a, secondary: 0xc3ccd2 },
  'ship-cephalon': { accent: 0x3fc7d9, secondary: 0x8ea4b8 },
  avatar: { accent: 0x8c6fd6, secondary: 0xb39cf0 },
  'moss-verdin': { accent: 0x809e80, secondary: 0xb3ccb0 }
}

export function isPagePersona(v: unknown): v is PagePersona {
  return typeof v === 'string' && (PAGE_PERSONAS as readonly string[]).includes(v)
}

export function rgb(hex: number): [number, number, number] {
  return [((hex >> 16) & 0xff) / 255, ((hex >> 8) & 0xff) / 255, (hex & 0xff) / 255]
}
