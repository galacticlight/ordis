/**
 * Character profile theme layer for the overlay window (XDE-15).
 *
 * Drives the cube avatar and the overlay chrome from OUTSIDE the sealed files
 * (avatar/OrdisAvatar.ts and overlay.css stay byte-identical):
 * - avatar: recolours materials found by name on the public `seal` / `scene` objects, and swaps the
 *   two colour constants in the ripple and raymarched-mercury fragment shaders;
 * - overlay chrome: sets the CSS custom properties overlay.css already reads from :root.
 *
 * It also shows the profile badge (profileBadge.ts) through an optional BadgeHost.
 *
 * Strict no-op while profiles are off (null), the default: no material, style or badge call at all.
 * Switching off after a profile was on restores the captured originals and removes the badge.
 */
import type * as THREE from 'three'
import {
  CHARACTER_PROFILE_PALETTES,
  ORDIS_PALETTE,
  type ActiveCharacterProfile,
  type ProfilePalette
} from '../../shared/personality/profiles'
import type { BadgeHost } from './profileBadge'

/** The public parts of OrdisAvatar this layer reads (readonly fields on the class). */
export interface ThemableAvatar {
  readonly seal: THREE.Object3D
  readonly scene: THREE.Object3D
}

/** The style surface of document.documentElement this layer writes. */
export interface ThemableStyle {
  setProperty(name: string, value: string): void
  removeProperty(name: string): string
}

/** Shader colour literals as they appear today in the ripple (OrdisAvatar.ts) and mercury (mercuryRaymarch.ts) shaders. */
export const SHADER_GOLD_LITERAL = 'vec3 gold = vec3(0.769, 0.643, 0.416);'
export const SHADER_CYAN_LITERAL = 'vec3 cyan = vec3(0.494, 0.722, 0.706);'

/** overlay.css :root tokens and the palette key each one follows. */
export const CSS_TOKENS: ReadonlyArray<readonly [string, keyof ProfilePalette]> = [
  ['--ivory', 'ivory'],
  ['--cream', 'cream'],
  ['--gold', 'gold'],
  ['--gold-hi', 'goldHi'],
  ['--cyan', 'cyan'],
  ['--cyan-hi', 'cyanHi'],
  ['--ink', 'ink']
]
/** overlay.css --hairline is the gold token at alpha 0x47. */
export const HAIRLINE_ALPHA = '47'

export function hex6(value: number): string {
  return '#' + (value & 0xffffff).toString(16).padStart(6, '0')
}

function vec3Literal(name: 'gold' | 'cyan', value: number): string {
  const c = (shift: number) => (((value >> shift) & 0xff) / 255).toFixed(3)
  return 'vec3 ' + name + ' = vec3(' + c(16) + ', ' + c(8) + ', ' + c(0) + ');'
}

export function cssVariablesFor(palette: ProfilePalette): Array<readonly [string, string]> {
  const vars: Array<readonly [string, string]> = CSS_TOKENS.map(([token, key]) => [token, hex6(palette[key])] as const)
  vars.push(['--hairline', hex6(palette.gold) + HAIRLINE_ALPHA])
  return vars
}

type Original = { color?: number; emissive?: number; attenuationColor?: number; fragmentShader?: string }

/** Material role inside the seal, by the object names OrdisAvatar.createSeal() assigns. */
type Role = 'gold' | 'glass' | 'mercury' | 'glow' | 'ripple' | 'volume'

function collect(avatar: ThemableAvatar): Array<{ role: Role; material: THREE.Material }> {
  const out: Array<{ role: Role; material: THREE.Material }> = []
  const seen = new Set<THREE.Material>()
  const add = (role: Role, obj: THREE.Object3D | undefined) => {
    obj?.traverse((child) => {
      const mesh = child as THREE.Mesh
      if (!mesh.isMesh) return
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
      for (const material of mats) {
        if (!material || seen.has(material)) continue
        seen.add(material)
        out.push({ role, material })
      }
    })
  }
  add('gold', avatar.seal.getObjectByName('filigree'))
  add('gold', avatar.seal.getObjectByName('arabesque'))
  add('gold', avatar.seal.getObjectByName('halo'))
  add('glass', avatar.seal.getObjectByName('glass'))
  add('mercury', avatar.seal.getObjectByName('mercury'))
  add('glow', avatar.seal.getObjectByName('core-glow'))
  add('volume', avatar.seal.getObjectByName('mercury-volume'))
  for (const child of avatar.scene.children) {
    if (child.name === 'ripple') add('ripple', child)
  }
  return out
}

export class ProfileTheme {
  private current: ActiveCharacterProfile = null
  private readonly originals = new Map<THREE.Material | THREE.Light, Original>()
  private themedCss = false

  constructor(
    private avatar: ThemableAvatar,
    private readonly style: ThemableStyle | null,
    private readonly badge: BadgeHost | null = null
  ) {}

  get profile(): ActiveCharacterProfile {
    return this.current
  }

  /**
   * Re-point at a newly constructed cube (XDE-18 persona host recreates OrdisAvatar on #avatar after a
   * replacement persona form is switched off). Captured originals belonged to the previous cube, so they
   * are dropped; if a profile is currently on, it is painted onto the new cube. CSS tokens and badge are
   * untouched here.
   */
  setAvatar(avatar: ThemableAvatar): void {
    if (avatar === this.avatar) return
    this.avatar = avatar
    this.originals.clear()
    if (this.current !== null) this.paintAvatar(CHARACTER_PROFILE_PALETTES[this.current])
  }

  /** Returns true when anything changed. null (off) before any profile was on changes nothing at all. */
  apply(profile: ActiveCharacterProfile): boolean {
    if (profile === this.current) return false
    this.current = profile
    if (profile === null) {
      this.restore()
      this.badge?.hide()
      return true
    }
    const palette = CHARACTER_PROFILE_PALETTES[profile]
    this.paintAvatar(palette)
    this.paintCss(palette)
    this.badge?.show(profile)
    return true
  }

  private remember(key: THREE.Material | THREE.Light, snapshot: () => Original): void {
    if (!this.originals.has(key)) this.originals.set(key, snapshot())
  }

  private paintAvatar(palette: ProfilePalette): void {
    for (const { role, material } of collect(this.avatar)) {
      if (role === 'ripple' || role === 'volume') {
        const shader = material as THREE.ShaderMaterial
        this.remember(shader, () => ({ fragmentShader: shader.fragmentShader }))
        const source = this.originals.get(shader)!.fragmentShader ?? shader.fragmentShader
        const next = source
          .replace(SHADER_GOLD_LITERAL, vec3Literal('gold', palette.gold))
          .replace(SHADER_CYAN_LITERAL, vec3Literal('cyan', palette.cyan))
        if (next !== shader.fragmentShader) {
          shader.fragmentShader = next
          shader.needsUpdate = true
        }
        continue
      }
      const mat = material as THREE.MeshPhysicalMaterial
      this.remember(mat, () => ({
        color: mat.color?.getHex(),
        emissive: mat.emissive?.getHex(),
        attenuationColor: mat.attenuationColor?.getHex()
      }))
      if (role === 'gold') mat.color.setHex(palette.gold)
      if (role === 'glass') {
        mat.color.setHex(palette.ivory)
        mat.attenuationColor?.setHex(palette.ivory)
      }
      if (role === 'mercury') mat.emissive.setHex(palette.cyan)
      if (role === 'glow') mat.color.setHex(palette.cyan)
    }
    const light = this.avatar.seal.getObjectByName('core-light') as THREE.PointLight | undefined
    if (light?.isLight) {
      this.remember(light, () => ({ color: light.color.getHex() }))
      light.color.setHex(palette.cyan)
    }
  }

  private paintCss(palette: ProfilePalette): void {
    if (!this.style) return
    for (const [name, value] of cssVariablesFor(palette)) this.style.setProperty(name, value)
    this.themedCss = true
  }

  private restore(): void {
    for (const [key, original] of this.originals) {
      if ((key as THREE.Light).isLight) {
        if (original.color !== undefined) (key as THREE.Light).color.setHex(original.color)
        continue
      }
      const mat = key as THREE.MeshPhysicalMaterial & THREE.ShaderMaterial
      if (original.fragmentShader !== undefined) {
        if (mat.fragmentShader !== original.fragmentShader) {
          mat.fragmentShader = original.fragmentShader
          mat.needsUpdate = true
        }
        continue
      }
      if (original.color !== undefined) mat.color.setHex(original.color)
      if (original.emissive !== undefined) mat.emissive.setHex(original.emissive)
      if (original.attenuationColor !== undefined) mat.attenuationColor.setHex(original.attenuationColor)
    }
    if (this.style && this.themedCss) {
      for (const [name] of cssVariablesFor(ORDIS_PALETTE)) this.style.removeProperty(name)
      this.themedCss = false
    }
  }
}
