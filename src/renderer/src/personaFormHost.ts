/**
 * Persona form host (XDE-18): swaps the overlay's cube avatar for a replacement 3D persona form
 * (AvatarPersonaForm or MossVerdinForm) on a sibling transparent canvas, and back.
 *
 * - Only the opt-in profiles 'avatar' and 'moss-verdin' activate a form. While profiles are off (null) or the
 *   profile is 'ordis' / 'ship-cephalon', nothing is created and #avatar is untouched: the cube constructed by
 *   overlay.ts stays exactly as today.
 * - Activating a form: create a sibling <canvas> (createElement, inline styles only, CSP-safe), hide #avatar with
 *   an inline style, dispose the cube (OrdisAvatar has no public pause; dispose(), OrdisAvatar.ts:541-546).
 * - Deactivating: dispose the form, remove the sibling canvas, unhide #avatar, construct a new cube on #avatar
 *   through the injected factory and hand it to the theme layer (ProfileTheme.setAvatar).
 * - Exposes a stable facade so overlay.ts call sites (setStatus / setVoiceAmp / pushVoice / resize) always reach
 *   whichever renderer is active. The cube receives exactly the statuses it receives today.
 *
 * DOM and factories are injected so the host is unit-testable without WebGL.
 */
import type { CompanionStatus } from '../../shared/types'
import type { ActiveCharacterProfile } from '../../shared/personality/profiles'
import type { FormState, PersonaForm } from './avatar/personaForms/formCommon'

export type PersonaFormKind = 'avatar' | 'moss-verdin'

/** The subset of OrdisAvatar the overlay drives. */
export interface CubeLike {
  setStatus(status: CompanionStatus): void
  setVoiceAmp(rms: number): void
  pushVoice(samples: Float32Array, sampleRate: number): void
  resize(width: number, height: number): void
  dispose(): void
}

export interface StyleLike {
  cssText: string
  visibility: string
}

export interface ElementLike {
  readonly style: StyleLike
}

export interface CanvasLike extends ElementLike {
  width: number
  height: number
  clientWidth: number
  clientHeight: number
  offsetLeft: number
  offsetTop: number
  offsetWidth: number
  offsetHeight: number
  setAttribute(name: string, value: string): void
  remove(): void
}

export interface ParentLike {
  insertBefore(node: CanvasLike, ref: CanvasLike | null): unknown
}

export interface AvatarCanvasLike extends CanvasLike {
  readonly parentElement: ParentLike | null
  readonly nextSibling: CanvasLike | null
}

/** Stream chunk kinds the overlay receives (overlay.ts onChunk). */
export type PersonaChunkType = 'token' | 'done' | 'error' | 'status' | string

export interface PersonaHostDeps<C extends CubeLike = CubeLike> {
  avatarCanvas: AvatarCanvasLike
  createCanvas: () => CanvasLike
  createCube: (canvas: AvatarCanvasLike) => C
  createForm: (kind: PersonaFormKind, canvas: CanvasLike, width: number, height: number) => PersonaForm
  /** The cube overlay.ts constructed at startup. */
  initialCube: C
  /** Called with every newly constructed cube so the theme layer can re-point at it. */
  onCubeChanged?: (cube: C) => void
}

export interface PersonaFacade {
  setStatus(status: CompanionStatus): void
  setVoiceAmp(rms: number): void
  pushVoice(samples: Float32Array, sampleRate: number): void
  resize(width: number, height: number): void
}

export interface PersonaFormHost<C extends CubeLike = CubeLike> {
  readonly facade: PersonaFacade
  /** Apply the active profile (null = profiles off). Idempotent. */
  setProfile(profile: ActiveCharacterProfile): void
  /** Stream chunk notifications; only affects an active replacement form. */
  noteChunk(type: PersonaChunkType): void
  activeKind(): PersonaFormKind | null
  activeForm(): PersonaForm | null
  currentCube(): C | null
  formState(): FormState | null
  dispose(): void
}

export function personaKindFor(profile: ActiveCharacterProfile): PersonaFormKind | null {
  return profile === 'avatar' || profile === 'moss-verdin' ? profile : null
}

/**
 * Form state from companion status + tool activity.
 * speaking -> speak; tool-status line -> act (until the next token / done / error);
 * idle / listening -> idle; thinking -> idle (held). ASSUMPTION: 'thinking' -> idle is a product call.
 */
export function personaStateFor(status: CompanionStatus, toolActive: boolean): FormState {
  if (toolActive) return 'act'
  return status === 'speaking' ? 'speak' : 'idle'
}

/** Inline style for the sibling canvas: exactly over #avatar, same paint order slot, never interactive. */
export function siblingCanvasStyle(box: { left: number; top: number; width: number; height: number }): string {
  return [
    'position:absolute',
    'left:' + box.left + 'px',
    'top:' + box.top + 'px',
    'width:' + Math.max(1, box.width) + 'px',
    'height:' + Math.max(1, box.height) + 'px',
    'display:block',
    'pointer-events:none'
  ].join(';')
}

export function createPersonaFormHost<C extends CubeLike>(deps: PersonaHostDeps<C>): PersonaFormHost<C> {
  const avatar = deps.avatarCanvas
  let cube: C | null = deps.initialCube
  let form: PersonaForm | null = null
  let sibling: CanvasLike | null = null
  let kind: PersonaFormKind | null = null
  let status: CompanionStatus = 'idle'
  let toolActive = false
  let lastW = 0
  let lastH = 0
  let hiddenBefore = ''

  const boxOf = (): { left: number; top: number; width: number; height: number } => ({
    left: avatar.offsetLeft,
    top: avatar.offsetTop,
    width: lastW || avatar.offsetWidth || avatar.clientWidth || 420,
    height: lastH || avatar.offsetHeight || avatar.clientHeight || 640
  })

  const applyFormState = (): void => {
    form?.setState(personaStateFor(status, toolActive))
  }

  const removeForm = (): void => {
    if (form) {
      form.dispose()
      form = null
    }
    if (sibling) {
      sibling.remove()
      sibling = null
    }
    kind = null
  }

  const restoreCube = (): void => {
    removeForm()
    avatar.style.visibility = hiddenBefore
    if (!cube) {
      cube = deps.createCube(avatar)
      const b = boxOf()
      cube.resize(Math.max(1, b.width), Math.max(1, b.height))
      cube.setStatus(status)
      deps.onCubeChanged?.(cube)
    }
  }

  const activate = (next: PersonaFormKind): void => {
    if (kind === next && form) return
    if (form) {
      // avatar <-> moss-verdin: dispose the first form, reuse the sibling canvas.
      form.dispose()
      form = null
    }
    if (!sibling) {
      const parent = avatar.parentElement
      if (!parent) return
      sibling = deps.createCanvas()
      sibling.setAttribute('aria-hidden', 'true')
      sibling.setAttribute('data-persona-form', next)
      sibling.style.cssText = siblingCanvasStyle(boxOf())
      parent.insertBefore(sibling, avatar.nextSibling)
      hiddenBefore = avatar.style.visibility
      avatar.style.visibility = 'hidden'
      if (cube) {
        cube.dispose()
        cube = null
      }
    } else {
      sibling.setAttribute('data-persona-form', next)
    }
    kind = next
    const b = boxOf()
    form = deps.createForm(next, sibling, Math.max(1, b.width), Math.max(1, b.height))
    applyFormState()
  }

  const facade: PersonaFacade = {
    setStatus(s) {
      status = s
      if (cube) {
        cube.setStatus(s)
        return
      }
      // A new status ends a tool act (thinking = new turn, idle = finished, listening = push-to-talk).
      toolActive = false
      form?.setStatus(s)
      applyFormState()
    },
    setVoiceAmp(rms) {
      if (cube) cube.setVoiceAmp(rms)
      else form?.setVoiceAmp(rms)
    },
    pushVoice(samples, sampleRate) {
      if (cube) cube.pushVoice(samples, sampleRate)
      else form?.pushVoice(samples, sampleRate)
    },
    resize(width, height) {
      lastW = width
      lastH = height
      if (cube) cube.resize(width, height)
      if (sibling) sibling.style.cssText = siblingCanvasStyle({ ...boxOf(), width, height })
      form?.resize(width, height)
    }
  }

  return {
    facade,
    setProfile(profile) {
      const next = personaKindFor(profile)
      if (next) activate(next)
      else if (kind || !cube) restoreCube()
    },
    noteChunk(type) {
      if (!form) return
      if (type === 'status') {
        toolActive = true
      } else if (type === 'token') {
        toolActive = false
        status = 'speaking'
      } else if (type === 'done' || type === 'error') {
        toolActive = false
      } else {
        return
      }
      applyFormState()
    },
    activeKind: () => kind,
    activeForm: () => form,
    currentCube: () => cube,
    formState: () => (form ? form.getState() : null),
    dispose() {
      removeForm()
    }
  }
}
