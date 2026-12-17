/**
 * Character profile badge (XDE-15 ADDENDUM 2): a small top-right badge, original glyph + uppercase label, so the
 * active profile reads by shape and text, not colour alone. Used by the overlay window (which hosts the cube avatar
 * and the captions, the accepted "viz window" mapping) and by the Settings window, with the same glyph and label.
 *
 * Built with createElement/createElementNS and inline styles only (no innerHTML, no stylesheet edits, CSP-safe).
 * Nothing is created while profiles are off.
 */
import {
  CHARACTER_PROFILE_BADGES,
  CHARACTER_PROFILE_PALETTES,
  type ActiveCharacterProfile,
  type BadgeShape,
  type CharacterProfileId
} from '../../shared/personality/profiles'

const SVG_NS = 'http://www.w3.org/2000/svg'
export const BADGE_CLASS = 'ordis-profile-badge'

/** The DOM surface this module uses (a real Document in the app, a small fake in tests). */
export interface BadgeElement {
  style: { setProperty(name: string, value: string): void }
  setAttribute(name: string, value: string): void
  appendChild(child: BadgeElement): unknown
  remove(): void
  textContent: string | null
}
export interface BadgeDocument {
  createElement(tag: string): BadgeElement
  createElementNS(ns: string, tag: string): BadgeElement
  body: { appendChild(child: BadgeElement): unknown }
}

export interface BadgeHost {
  show(profile: CharacterProfileId): void
  hide(): void
}

function hex6(value: number): string {
  return '#' + (value & 0xffffff).toString(16).padStart(6, '0')
}

function shapeElement(doc: BadgeDocument, shape: BadgeShape): BadgeElement {
  const el = doc.createElementNS(SVG_NS, shape.kind)
  if (shape.kind === 'polygon' || shape.kind === 'polyline') el.setAttribute('points', shape.points)
  if (shape.kind === 'circle') {
    el.setAttribute('cx', String(shape.cx))
    el.setAttribute('cy', String(shape.cy))
    el.setAttribute('r', String(shape.r))
  }
  if (shape.kind === 'line') {
    el.setAttribute('x1', String(shape.x1))
    el.setAttribute('y1', String(shape.y1))
    el.setAttribute('x2', String(shape.x2))
    el.setAttribute('y2', String(shape.y2))
  }
  return el
}

/** Placement: top-right, below the overlay's own top-right chrome buttons (overlay.css .chrome: top 10px, right 12px). */
export interface BadgePosition {
  top: string
  right: string
}
export const BADGE_POSITION: Readonly<BadgePosition> = { top: '44px', right: '12px' }

export function createBadge(
  doc: BadgeDocument,
  profile: CharacterProfileId,
  position: Readonly<BadgePosition> = BADGE_POSITION
): BadgeElement {
  const spec = CHARACTER_PROFILE_BADGES[profile]
  const palette = CHARACTER_PROFILE_PALETTES[profile]
  const root = doc.createElement('div')
  root.setAttribute('class', BADGE_CLASS)
  root.setAttribute('role', 'img')
  root.setAttribute('aria-label', 'Character profile: ' + spec.label)
  root.setAttribute('data-profile', profile)
  root.setAttribute('data-glyph', spec.glyph)
  if (spec.shortLabel) root.setAttribute('data-short-label', spec.shortLabel)
  const css: Array<[string, string]> = [
    ['position', 'fixed'],
    ['top', position.top],
    ['right', position.right],
    ['z-index', '9'],
    ['display', 'flex'],
    ['align-items', 'center'],
    ['gap', '5px'],
    ['padding', '2px 7px 2px 5px'],
    ['border', '1px solid ' + hex6(palette.goldHi)],
    ['border-radius', '3px'],
    ['background', hex6(palette.ink) + 'cc'],
    ['color', hex6(palette.ivory)],
    ['font', '600 10px/14px "IBM Plex Sans", Inter, "Segoe UI", sans-serif'],
    ['letter-spacing', '0.14em'],
    ['pointer-events', 'none'],
    ['user-select', 'none']
  ]
  for (const [name, value] of css) root.style.setProperty(name, value)
  const svg = doc.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('width', '14')
  svg.setAttribute('height', '14')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '2.2')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('stroke-linecap', 'round')
  for (const shape of spec.shapes) svg.appendChild(shapeElement(doc, shape))
  root.appendChild(svg)
  const text = doc.createElement('span')
  text.textContent = spec.label
  root.appendChild(text)
  return root
}

/** Mounts at most one badge on document.body; hide() removes it. */
export class DomBadgeHost implements BadgeHost {
  private el: BadgeElement | null = null
  private shown: CharacterProfileId | null = null

  constructor(
    private readonly doc: BadgeDocument,
    private readonly position: Readonly<BadgePosition> = BADGE_POSITION
  ) {}

  show(profile: CharacterProfileId): void {
    if (this.shown === profile && this.el) return
    this.hide()
    this.el = createBadge(this.doc, profile, this.position)
    this.doc.body.appendChild(this.el)
    this.shown = profile
  }

  hide(): void {
    this.el?.remove()
    this.el = null
    this.shown = null
  }
}

/** Show or hide a host for the active profile (null = off = no badge). */
export function syncBadge(host: BadgeHost, profile: ActiveCharacterProfile): void {
  if (profile === null) host.hide()
  else host.show(profile)
}
