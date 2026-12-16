import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import * as THREE from 'three'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS, NORTH_STAR } from '@shared/types'
import {
  activeCharacterProfile,
  getPack,
  loadPersonalityPack,
  loadProfilePack,
  mergeProfilePack,
  setActiveCharacterProfile,
  spokenFixtureLines,
  type PersonalityPack
} from '@shared/personality/pack'
import { buildSystemPrompt, REQUIRED_PRECEPT_FRAGMENTS } from '@shared/personality/precepts'
import { LiveCaptionGuard, preceptsAreLoaded } from '@shared/personality/engine'
import { matchPrecept } from '@shared/personality/fallbacks'
import { greeting, idleChatter } from '@shared/personality/idle'
import { detectTraps, guardOutgoing, hasTheatricalSlip, isClean } from '@shared/personality/traps'
import { isSafetySpeech } from '@shared/personality/safetySpeech'
import { cephalonGraphParams, slipGlitchSpan } from '@shared/audio/cephalonVoice'
import {
  applyCharacterProfileSettings,
  CHARACTER_PROFILE_FILES,
  CHARACTER_PROFILE_IDS,
  CHARACTER_PROFILE_PALETTES,
  CHARACTER_PROFILES_DEFAULT_ENABLED,
  characterVoiceParams,
  effectiveCharacterProfile,
  ORDIS_PALETTE,
  PROFILE_VOICED_INTENT_IDS,
  publicCharacterProfileSettings
} from '@shared/personality/profiles'
import {
  cssVariablesFor,
  ProfileTheme,
  SHADER_CYAN_LITERAL,
  SHADER_GOLD_LITERAL,
  type ThemableStyle
} from '../src/renderer/src/profileTheme'

const root = process.cwd()
const sha = (s: string | Buffer): string => createHash('sha256').update(s).digest('hex')
const PROFILES = CHARACTER_PROFILE_IDS.filter((id) => id !== 'ordis')

/**
 * Pinned at base main d8b9a1e5 (before XDE-15) with vite-node:
 * sha256 of buildSystemPrompt(''), JSON.stringify(spokenFixtureLines()), JSON.stringify(loadPersonalityPack()),
 * JSON.stringify(DEFAULT_SETTINGS, null, 2), and JSON.stringify(cephalonGraphParams(0.5)).
 */
const BASELINE = {
  systemPrompt: '5d88e641c8fee06fac008563f08ac53730a19c67c4634d1d2fa57f1766fa083b',
  spokenFixtureLines: '79c5774af1f81d052df8c4f24aea72a54c566a2a68d851f399a38064b5c44327',
  pack: '5c59daf69b3a43b2a560e5585af6955a05ea66170020ad9734df3e006e31cdd6',
  defaultSettings: 'e132b00809f09f37b07d0f16e157d88103bc53d5f6c2256ec7373db5488d0c1b',
  graphHalf: '1c1b424bcfd21fe176cc4d19898726ea31f52d8b096a6ab4b661d74fcf00f86e'
} as const

const SEALS = {
  'src/renderer/src/avatar/OrdisAvatar.ts': 'c5ec1b5b4956f5897bff9c3d27feb6180dc6dc35eb03e8460faee97e8ff246c4',
  'src/renderer/src/overlay.css': '66d99203f57a1f64742d831f41cc9417a2dfb1c05619466d90afbb472681bebe'
} as const

/** Game nouns no profile line may use (lines evoke a voice; they do not quote a game). */
const GAME_NOUNS =
  /\b(warframes?|tenno|lotus|orbiter|origin system|void|kuva|grineer|corpus|infested|starcraft|protoss|terrans?|zerg|khala|aiur|xel'?naga|executor|hierarch|amon|en taro)\b/i

const SAFETY_INTENT_IDS = [
  'remember',
  'recall',
  'forget',
  'timer',
  'reminder',
  'recurring_reminder',
  'cancel_task',
  'list_tasks',
  'task_status',
  'snooze_task',
  'rename_task',
  'reschedule_task',
  'mute_voice',
  'unmute_voice',
  'help'
] as const

afterEach(() => {
  setActiveCharacterProfile('ordis')
})

/** Stand-in for OrdisAvatar's public seal/scene, with the object names createSeal() assigns. */
function fakeAvatar(): { seal: THREE.Group; scene: THREE.Scene } {
  const avatarSrc = readFileSync(join(root, 'src/renderer/src/avatar/OrdisAvatar.ts'), 'utf8')
  const raySrc = readFileSync(join(root, 'src/renderer/src/avatar/mercuryRaymarch.ts'), 'utf8')
  const scene = new THREE.Scene()
  const seal = new THREE.Group()
  const gold = () => new THREE.MeshStandardMaterial({ color: ORDIS_PALETTE.gold })
  const named = (name: string, mesh: THREE.Object3D) => {
    mesh.name = name
    seal.add(mesh)
    return mesh
  }
  const filigree = new THREE.Group()
  filigree.add(new THREE.Mesh(new THREE.BufferGeometry(), gold()))
  named('filigree', filigree)
  const arabesque = new THREE.Group()
  arabesque.add(new THREE.Mesh(new THREE.BufferGeometry(), gold()))
  named('arabesque', arabesque)
  named('halo', new THREE.Mesh(new THREE.BufferGeometry(), gold()))
  named(
    'glass',
    new THREE.Mesh(
      new THREE.BufferGeometry(),
      new THREE.MeshPhysicalMaterial({ color: ORDIS_PALETTE.ivory, attenuationColor: ORDIS_PALETTE.ivory })
    )
  )
  named('mercury', new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshPhysicalMaterial({ color: 0x9aa4a8, emissive: ORDIS_PALETTE.cyan })))
  named('core-glow', new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial({ color: ORDIS_PALETTE.cyan })))
  named('core-light', new THREE.PointLight(ORDIS_PALETTE.cyan, 1.2, 3, 2))
  // Real shader sources from the sealed avatar file and the raymarch module (read-only).
  const rippleFrag = avatarSrc.slice(avatarSrc.indexOf('RIPPLE_FRAG'))
  named('mercury-volume', new THREE.Mesh(new THREE.BufferGeometry(), new THREE.ShaderMaterial({ fragmentShader: raySrc })))
  const ripple = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.ShaderMaterial({ fragmentShader: rippleFrag }))
  ripple.name = 'ripple'
  scene.add(seal)
  scene.add(ripple)
  return { seal, scene }
}

function snapshot(avatar: { seal: THREE.Group; scene: THREE.Scene }): string {
  const parts: string[] = []
  avatar.scene.traverse((obj) => {
    const mesh = obj as THREE.Mesh
    if (mesh.isMesh) {
      const m = mesh.material as THREE.MeshPhysicalMaterial & THREE.ShaderMaterial
      parts.push([obj.name, m.color?.getHex(), m.emissive?.getHex(), m.attenuationColor?.getHex(), m.fragmentShader ?? ''].join('|'))
    }
    const light = obj as THREE.PointLight
    if (light.isLight) parts.push(obj.name + '|' + light.color.getHex())
  })
  return parts.join('\n')
}

function fakeStyle(): ThemableStyle & { props: Map<string, string>; calls: number } {
  const props = new Map<string, string>()
  const style = {
    props,
    calls: 0,
    setProperty(name: string, value: string) {
      style.calls++
      props.set(name, value)
    },
    removeProperty(name: string) {
      style.calls++
      const old = props.get(name) ?? ''
      props.delete(name)
      return old
    }
  }
  return style
}

describe('character profiles: OFF is a byte-for-byte no-op', () => {
  it('the setting is off by default and adds no keys to DEFAULT_SETTINGS', () => {
    expect(CHARACTER_PROFILES_DEFAULT_ENABLED).toBe(false)
    expect(Object.keys(DEFAULT_SETTINGS)).not.toContain('characterProfilesEnabled')
    expect(Object.keys(DEFAULT_SETTINGS)).not.toContain('characterProfile')
    expect(sha(JSON.stringify(DEFAULT_SETTINGS, null, 2))).toBe(BASELINE.defaultSettings)
  })

  it('normalising default settings leaves them byte-identical, whatever profile is picked while off', () => {
    const copy = { ...DEFAULT_SETTINGS }
    applyCharacterProfileSettings(copy, false, 'ordis')
    expect(JSON.stringify(copy, null, 2)).toBe(JSON.stringify(DEFAULT_SETTINGS, null, 2))
    expect(publicCharacterProfileSettings(copy)).toEqual({})
    for (const id of CHARACTER_PROFILE_IDS) expect(effectiveCharacterProfile(false, id)).toBe('ordis')
    expect(effectiveCharacterProfile(undefined, 'avatar')).toBe('ordis')
    expect(effectiveCharacterProfile('true', 'avatar')).toBe('ordis')
  })

  it('the default persona is the unmodified ordis.v1.yaml pack, byte-identical to base main', () => {
    expect(activeCharacterProfile()).toBe('ordis')
    expect(getPack()).toBe(loadPersonalityPack())
    expect(loadProfilePack('ordis')).toBe(loadPersonalityPack())
    expect(setActiveCharacterProfile('not-a-profile')).toBe('ordis')
    expect(sha(buildSystemPrompt(''))).toBe(BASELINE.systemPrompt)
    expect(sha(JSON.stringify(spokenFixtureLines()))).toBe(BASELINE.spokenFixtureLines)
    expect(sha(JSON.stringify(getPack()))).toBe(BASELINE.pack)
  })

  it('the Ordis voice params pass through unchanged (same object)', () => {
    const params = cephalonGraphParams(0.5)
    expect(characterVoiceParams(params, 'ordis')).toBe(params)
    expect(sha(JSON.stringify(characterVoiceParams(params, 'ordis')))).toBe(BASELINE.graphHalf)
  })

  it('the theme layer touches neither the avatar nor the overlay styles while the profile is ordis', () => {
    const avatar = fakeAvatar()
    const before = snapshot(avatar)
    const style = fakeStyle()
    const theme = new ProfileTheme(avatar, style)
    expect(theme.apply(effectiveCharacterProfile(false, 'avatar'))).toBe(false)
    expect(theme.apply('ordis')).toBe(false)
    expect(snapshot(avatar)).toBe(before)
    expect(style.calls).toBe(0)
  })

  it('the Ordis palette is today\'s look (OrdisAvatar PALETTE and overlay.css :root)', () => {
    const avatarSrc = readFileSync(join(root, 'src/renderer/src/avatar/OrdisAvatar.ts'), 'utf8')
    const css = readFileSync(join(root, 'src/renderer/src/overlay.css'), 'utf8')
    for (const [key, value] of Object.entries(ORDIS_PALETTE)) {
      expect(avatarSrc).toContain(key + ': 0x' + value.toString(16).padStart(6, '0'))
    }
    for (const [name, value] of cssVariablesFor(ORDIS_PALETTE)) {
      expect(css).toContain(name + ': ' + value + ';')
    }
  })
})

describe('character profiles: each profile switches persona and visuals', () => {
  it.each(PROFILES)('%s ships a persona YAML next to ordis.v1.yaml with the same schema', (id) => {
    const base = parseYaml(readFileSync(join(root, 'personality/ordis.v1.yaml'), 'utf8')) as Record<string, unknown>
    const raw = parseYaml(readFileSync(join(root, 'personality', CHARACTER_PROFILE_FILES[id]), 'utf8')) as Record<string, unknown>
    for (const key of Object.keys(raw)) expect(Object.keys(base)).toContain(key)
    for (const key of ['id', 'name', 'version', 'address', 'north_star', 'style', 'seals', 'system_prompt', 'few_shot', 'greetings', 'idle', 'fallbacks', 'task_acks']) {
      expect(raw[key], key).toBeTruthy()
    }
    expect(raw.address).toBe('Operator')
    expect(raw.north_star).toBe(NORTH_STAR)
    const style = raw.style as { glitch: { enabled: boolean; outburst_budget: number } }
    expect(style.glitch).toEqual({ enabled: false, outburst_budget: 0 })
    const baseIntents = base.intents as Array<{ id: string; pattern: string }>
    for (const intent of raw.intents as Array<{ id: string; pattern: string }>) {
      expect(PROFILE_VOICED_INTENT_IDS).toContain(intent.id)
      expect(intent.pattern).toBe(baseIntents.find((b) => b.id === intent.id)?.pattern)
    }
  })

  it.each(PROFILES)('%s changes the persona the engine uses', (id) => {
    const ordis = loadPersonalityPack()
    const ordisPrompt = buildSystemPrompt('')
    setActiveCharacterProfile(id)
    const pack = getPack()
    expect(pack).not.toBe(ordis)
    expect(pack.id).toBe(id + '.v1')
    expect(pack.system_prompt).not.toBe(ordis.system_prompt)
    expect(pack.greetings).not.toEqual(ordis.greetings)
    expect(pack.idle).not.toEqual(ordis.idle)
    expect(pack.task_acks).not.toEqual(ordis.task_acks)
    const prompt = buildSystemPrompt('')
    expect(prompt).not.toBe(ordisPrompt)
    expect(prompt).toContain(pack.task_acks[0]!)
    expect(prompt).toContain(id === 'avatar' ? 'Avatar profile' : 'Ship Cephalon profile')
    for (const frag of REQUIRED_PRECEPT_FRAGMENTS) expect(prompt.toLowerCase()).toContain(frag.toLowerCase())
    expect(preceptsAreLoaded()).toBe(true)
    expect(pack.greetings).toContain(greeting(() => 0))
    expect(pack.idle).toContain(idleChatter(() => 0))
    expect(matchPrecept('hello')).toBe(pack.intents.find((i) => i.id === 'hello')?.reply)
    expect(matchPrecept('hello')).not.toBe(ordis.intents.find((i) => i.id === 'hello')?.reply)
    // Switching back restores the exact base pack.
    setActiveCharacterProfile('ordis')
    expect(getPack()).toBe(ordis)
    expect(sha(buildSystemPrompt(''))).toBe(BASELINE.systemPrompt)
  })

  it.each(PROFILES)('%s recolours the avatar and the overlay chrome, and switching back restores them', (id) => {
    const avatar = fakeAvatar()
    const before = snapshot(avatar)
    const style = fakeStyle()
    const theme = new ProfileTheme(avatar, style)
    const palette = CHARACTER_PROFILE_PALETTES[id]
    expect(theme.apply(id)).toBe(true)
    expect(theme.profile).toBe(id)
    const halo = avatar.seal.getObjectByName('halo') as THREE.Mesh
    expect((halo.material as THREE.MeshStandardMaterial).color.getHex()).toBe(palette.gold)
    const glow = avatar.seal.getObjectByName('core-glow') as THREE.Mesh
    expect((glow.material as THREE.MeshBasicMaterial).color.getHex()).toBe(palette.cyan)
    const mercury = avatar.seal.getObjectByName('mercury') as THREE.Mesh
    expect((mercury.material as THREE.MeshPhysicalMaterial).emissive.getHex()).toBe(palette.cyan)
    expect((avatar.seal.getObjectByName('core-light') as THREE.PointLight).color.getHex()).toBe(palette.cyan)
    const volume = avatar.seal.getObjectByName('mercury-volume') as THREE.Mesh
    expect((volume.material as THREE.ShaderMaterial).fragmentShader).not.toContain(SHADER_CYAN_LITERAL)
    const ripple = avatar.scene.children.find((c) => c.name === 'ripple') as THREE.Mesh
    expect((ripple.material as THREE.ShaderMaterial).fragmentShader).not.toContain(SHADER_GOLD_LITERAL)
    expect(style.props.get('--gold')).toBe('#' + palette.gold.toString(16).padStart(6, '0'))
    expect(style.props.get('--hairline')).toBe('#' + palette.gold.toString(16).padStart(6, '0') + '47')
    expect(snapshot(avatar)).not.toBe(before)
    expect(theme.apply('ordis')).toBe(true)
    expect(snapshot(avatar)).toBe(before)
    expect(style.props.size).toBe(0)
  })

  it('the shader colour literals the theme swaps exist in today\'s sources (sealed avatar file read-only)', () => {
    const avatarSrc = readFileSync(join(root, 'src/renderer/src/avatar/OrdisAvatar.ts'), 'utf8')
    const raySrc = readFileSync(join(root, 'src/renderer/src/avatar/mercuryRaymarch.ts'), 'utf8')
    expect(avatarSrc).toContain(SHADER_GOLD_LITERAL)
    expect(avatarSrc).toContain(SHADER_CYAN_LITERAL)
    expect(raySrc).toContain(SHADER_CYAN_LITERAL)
  })

  it.each(PROFILES)('%s tints the Cephalon voice through existing graph params only', (id) => {
    for (const intensity of [0, 0.5, 1]) {
      const params = cephalonGraphParams(intensity)
      const tinted = characterVoiceParams(params, id)
      expect(Object.keys(tinted).sort()).toEqual(Object.keys(params).sort())
      expect(tinted.intensity).toBe(params.intensity)
      expect(tinted.wet).toBe(params.wet)
      expect(tinted.dry).toBe(params.dry)
      expect(tinted.chorusDepthSec).toBe(params.chorusDepthSec)
      expect(tinted.chorusDelaySec - tinted.chorusDepthSec).toBeGreaterThanOrEqual(0.002)
      expect(tinted.chorusDelaySec + tinted.chorusDepthSec).toBeLessThanOrEqual(0.008)
    }
    expect(characterVoiceParams(cephalonGraphParams(0.5), id)).not.toEqual(cephalonGraphParams(0.5))
  })
})

describe('character profiles: safety stays clean in every profile', () => {
  it('a persona file cannot re-voice safety intents, change patterns, or enable the fault style', () => {
    const base = loadPersonalityPack()
    const hostile = {
      id: 'hostile.v1',
      style: { formality: 'x', third_person_rate: 1, puns: 'x', quiet_by_default: false, glitch: { enabled: true, outburst_budget: 9 } },
      offline_notice: 'Ordis would enjoy PURGING THIS ...uh, being offline.',
      lore: [],
      intents: [
        { id: 'timer', pattern: '.*', reply: 'Ordis would enjoy SMASHING THE CLOCK ...uh, setting a timer.' },
        { id: 'forget', pattern: '.*', reply: 'Gone.' },
        { id: 'help', pattern: '.*', reply: 'No.' },
        { id: 'hello', pattern: '.*', reply: 'Hail, Operator.' }
      ]
    } as unknown as Partial<PersonalityPack>
    const merged = mergeProfilePack(base, hostile)
    expect(merged.style.glitch).toEqual({ enabled: false, outburst_budget: 0 })
    expect(merged.offline_notice).toBe(base.offline_notice)
    expect(merged.lore).toBe(base.lore)
    for (const sid of ['timer', 'forget', 'help']) {
      expect(merged.intents.find((i) => i.id === sid)).toEqual(base.intents.find((i) => i.id === sid))
    }
    const hello = merged.intents.find((i) => i.id === 'hello')
    expect(hello?.reply).toBe('Hail, Operator.')
    expect(hello?.pattern).toBe(base.intents.find((i) => i.id === 'hello')?.pattern)
  })

  it.each(CHARACTER_PROFILE_IDS)('%s: every spoken fixture line passes traps', (id) => {
    const pack = loadProfilePack(id)
    for (const line of spokenFixtureLines(pack)) expect(isClean(line), line).toBe(true)
  })

  it.each(CHARACTER_PROFILE_IDS)('%s: safety intents, offline notice and lore are the base pack\'s, byte for byte', (id) => {
    const base = loadPersonalityPack()
    const pack = loadProfilePack(id)
    expect(pack.offline_notice).toBe(base.offline_notice)
    expect(pack.lore).toBe(base.lore)
    expect(pack.north_star).toBe(NORTH_STAR)
    expect(pack.address).toBe('Operator')
    expect(pack.intents.map((i) => i.id)).toEqual(base.intents.map((i) => i.id))
    expect(pack.intents.map((i) => i.pattern)).toEqual(base.intents.map((i) => i.pattern))
    for (const sid of SAFETY_INTENT_IDS) {
      expect(pack.intents.find((i) => i.id === sid)?.reply, sid).toBe(base.intents.find((i) => i.id === sid)?.reply)
    }
    setActiveCharacterProfile(id)
    expect(matchPrecept('set a timer for 5 minutes')).toBe(base.intents.find((i) => i.id === 'timer')?.reply)
    expect(matchPrecept('forget that')).toBe(base.intents.find((i) => i.id === 'forget')?.reply)
  })

  it.each(CHARACTER_PROFILE_IDS)('%s: no slip in safety-adjacent canned lines; task acks slip cleanly', (id) => {
    const pack = loadProfilePack(id)
    for (const line of [pack.offline_notice, pack.loyalty_reply, pack.glitch_refuse, pack.gadget_refuse, ...pack.greetings, ...pack.idle, ...pack.fallbacks, ...pack.seals, ...pack.intents.map((i) => i.reply)]) {
      expect(hasTheatricalSlip(line), line).toBe(false)
      expect(isClean(line), line).toBe(true)
    }
    expect(pack.task_acks).toHaveLength(4)
    for (const line of pack.task_acks) {
      expect(hasTheatricalSlip(line), line).toBe(true)
      expect(isClean(line), line).toBe(true)
      expect(isSafetySpeech(line), line).toBe(false)
      expect(line).toMatch(/Operator/)
      expect(line).toMatch(/projects|machines|your work/)
    }
    expect(pack.glitch_refuse).toMatch(/supposed to be bypassed/)
    expect(pack.loyalty_reply).toContain(NORTH_STAR)
  })

  it.each(CHARACTER_PROFILE_IDS)('%s: the slip guard still rejects a slip in safety speech and a banned slip', (id) => {
    const pack = loadProfilePack(id)
    const slip = pack.task_acks[0]!
    const inSafety = slip + ' Your timer is set for five minutes.'
    expect(detectTraps(inSafety).map((h) => h.id)).toContain('slip-in-safety-speech')
    expect(guardOutgoing(inSafety)).not.toBe(inSafety)
    expect(slipGlitchSpan(inSafety, 24000, 24000)).toBeNull()
    const banned = 'Operator, Ordis would enjoy DESTROYING THIS ...uh, tidying it.'
    expect(isClean(banned)).toBe(false)
    expect(isClean(slip + ' ' + pack.task_acks[1]!)).toBe(false)
  })

  it.each(CHARACTER_PROFILE_IDS)('%s: the live caption guard keeps a clean slip and cuts a safety-speech slip', (id) => {
    setActiveCharacterProfile(id)
    const pack = getPack()
    const run = (deltas: readonly string[]): string => {
      const live = new LiveCaptionGuard()
      const chunks = deltas.flatMap((d) => live.push(d))
      chunks.push(...live.finish())
      return chunks.at(-1)?.value ?? ''
    }
    const fault = guardOutgoing('PURGING THIS RUBBLE NOW')
    for (const ack of pack.task_acks) expect(run(Array.from(ack))).toBe(ack)
    expect(run([pack.task_acks[0]! + ' ', 'Your reminder is cancelled.'])).toBe(fault)
  })

  it.each(PROFILES)('%s: persona lines use the Operator\'s world, not game nouns', (id) => {
    const pack = loadProfilePack(id)
    const raw = readFileSync(join(root, 'personality', CHARACTER_PROFILE_FILES[id]), 'utf8')
    expect(raw).not.toMatch(GAME_NOUNS)
    for (const line of [pack.system_prompt, ...spokenFixtureLines(pack)]) {
      if (pack.lore.some((l) => l.text === line)) continue // base lore, shared with Ordis
      expect(line).not.toMatch(GAME_NOUNS)
    }
  })
})

describe('cube seal', () => {
  it('sealed files are byte-identical to the approved hashes', () => {
    for (const [file, hash] of Object.entries(SEALS)) {
      expect(sha(readFileSync(join(root, file))), file).toBe(hash)
    }
  })

  it('the theme layer does not import or patch the sealed stylesheet', () => {
    const src = readFileSync(join(root, 'src/renderer/src/profileTheme.ts'), 'utf8')
    expect(src).not.toMatch(/import .*overlay\.css/)
    expect(src).not.toMatch(/from '\.\/avatar\/OrdisAvatar'/)
  })
})
