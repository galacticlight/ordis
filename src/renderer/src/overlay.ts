import './overlay.css'
import { OrdisAvatar } from './avatar/OrdisAvatar'
import { harborLinkCue } from '../../shared/harborCue'
import type { CompanionStatus, PublicSettings } from '../../shared/types'
import type { ConfirmPrompt } from '../../shared/agent/confirmBroker'
import { confirmCaption, confirmKeyDecision } from '../../shared/agent/confirmUi'
import { createPushToTalk } from './pushToTalk'
import { pcm16leToFloat32, sampleRms } from './avatar/voiceEnvelope'
import { CaptionFollow } from './captionFollow'
import { CephalonGraph } from './cephalonGraph'
import { RendererPlayback } from './rendererPlayback'
import { cephalonEffectActive, cephalonGraphParams } from '../../shared/audio/cephalonVoice'
import { activeCharacterProfileFor, characterVoiceParams } from '../../shared/personality/profiles'
import { ProfileTheme } from './profileTheme'
import { DomBadgeHost, type BadgeDocument } from './profileBadge'
import {
  fadeOutAndStopPersonaClip,
  personaPlaybackModeFor,
  startPersonaClip,
  type ActivePersonaClip,
  type PersonaPlaybackMode
} from './personaGraph'
import { PERSONA_VOICE_PROFILES } from '../../shared/audio/personaVoice'
import { AvatarPersonaForm } from './avatar/AvatarPersonaForm'
import { MossVerdinForm } from './avatar/MossVerdinForm'
import { createPersonaFormHost, type AvatarCanvasLike, type CanvasLike } from './personaFormHost'

function must<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id)
  if (!el) {
    throw new Error(`Missing #${id}`)
  }
  return el as T
}

const canvas = must<HTMLCanvasElement>('avatar')
const caption = must<HTMLDivElement>('caption')
const captionFollow = new CaptionFollow()
const form = must<HTMLFormElement>('chat')
const promptInput = must<HTMLInputElement>('prompt')
const hit = must<HTMLDivElement>('hit')
const chrome = must<HTMLDivElement>('chrome')
const btnSettings = must<HTMLButtonElement>('btn-settings')
const btnTuck = must<HTMLButtonElement>('btn-tuck')
const harborCue = must<HTMLDivElement>('harbor-cue')
const btnPtt = must<HTMLButtonElement>('btn-ptt')

const cubeAvatar = new OrdisAvatar(canvas, { renderPath: OrdisAvatar.resolveRenderPath() })
// Character profiles (opt-in): themes the avatar and overlay chrome from outside the sealed files. No-op while off.
const profileTheme = new ProfileTheme(cubeAvatar, document.documentElement.style, new DomBadgeHost(document as unknown as BadgeDocument))
// Persona replacement forms (XDE-18): 'avatar' / 'moss-verdin' swap the cube for a 3D form on a sibling canvas.
// Nothing is created while profiles are off or for 'ordis' / 'ship-cephalon'. `scene` is a stable facade that
// routes setStatus / setVoiceAmp / pushVoice / resize to whichever renderer is active.
const personaHost = createPersonaFormHost<OrdisAvatar>({
  avatarCanvas: canvas as unknown as AvatarCanvasLike,
  createCanvas: () => document.createElement('canvas') as unknown as CanvasLike,
  createCube: (c) => new OrdisAvatar(c as unknown as HTMLCanvasElement, { renderPath: OrdisAvatar.resolveRenderPath() }),
  createForm: (kind, c, w, h) => {
    const opts = { width: w, height: h, autoResize: false }
    const el = c as unknown as HTMLCanvasElement
    return kind === 'avatar' ? new AvatarPersonaForm(el, opts) : new MossVerdinForm(el, opts)
  },
  initialCube: cubeAvatar,
  onCubeChanged: (c) => profileTheme.setAvatar(c),
  // XDE-18 L3: the host already fell back to the cube; the persona's palette, badge and voice still apply.
  onFormError: (kind, error) => console.warn('Ordis persona form unavailable, showing the cube:', kind, error instanceof Error ? error.message : error)
})
const scene = personaHost.facade
let captionsEnabled = true
let spoken = ''
let audioCtx: AudioContext | null = null
const playback = new RendererPlayback<AudioBuffer, AudioBufferSourceNode>()
let cephalonGraph: CephalonGraph | null = null
let cephalonOn = true
let cephalonIntensity = 0.5
// Per-persona playback (XDE-18): mode per queued buffer; empty for today's payloads.
const personaModes = new WeakMap<AudioBuffer, PersonaPlaybackMode>()
let activePersonaClip: ActivePersonaClip | null = null

function audioContext(): AudioContext {
  if (!audioCtx) audioCtx = new AudioContext()
  return audioCtx
}

function graphFor(ac: AudioContext): CephalonGraph {
  if (!cephalonGraph) cephalonGraph = new CephalonGraph(ac)
  cephalonGraph.apply(characterVoiceParams(cephalonGraphParams(cephalonIntensity), profileTheme.profile))
  return cephalonGraph
}

function stopRendererPlayback(): void {
  playback.stop()
  const active = activePersonaClip
  if (active) {
    // Persona clip: playback.stop() cleared the queue; fade out over the persona's fadeMs (20 ms), then stop.
    activePersonaClip = null
    fadeOutAndStopPersonaClip(audioContext(), active, active.persona?.fadeMs ?? 20)
  }
}

function pumpPlayback(): void {
  const ac = audioContext()
  if (ac.state !== 'running') {
    playback.playing = false
    return
  }
  const next = playback.queue.shift()
  if (!next) {
    playback.playing = false
    return
  }
  playback.playing = true
  const src = ac.createBufferSource()
  src.buffer = next
  playback.current = src
  const personaMode = personaModes.get(next)
  if (personaMode && personaMode.kind !== 'default') {
    const clip = startPersonaClip(ac, {
      buffer: next,
      mode: personaMode,
      onEnded: () => {
        if (activePersonaClip === clip) activePersonaClip = null
        if (playback.current === src) playback.current = null
        playback.playing = false
        pumpPlayback()
      }
    })
    activePersonaClip = clip
    playback.current = null
    // playback.current stays null so the unchanged playback.stop() never hard-stops a persona clip.
    scene.pushVoice(next.getChannelData(0), next.sampleRate)
    return
  }
  if (cephalonOn && cephalonIntensity > 0) {
    graphFor(ac).attach(src)
  } else {
    src.connect(ac.destination)
  }
  src.onended = () => {
    if (playback.current === src) playback.current = null
    playback.playing = false
    pumpPlayback()
  }
  src.start()
  // Renderer Web Audio path: key the envelope to the real start of this buffer.
  // Tap the dry buffer (before the Cephalon graph) so mercury flux still follows speech.
  scene.pushVoice(next.getChannelData(0), next.sampleRate)
}

let resumeMissLogged = false

async function resumePlayback(): Promise<void> {
  const ac = audioContext()
  if (ac.state === 'suspended') {
    try {
      await ac.resume()
    } catch (error) {
      console.error('Ordis overlay AudioContext resume failed', error)
    }
    const after = ac.state as string
    if (after !== 'running' && !resumeMissLogged) {
      resumeMissLogged = true
      console.error(`Ordis overlay AudioContext still ${after}; renderer speakers may be silent`)
    }
  }
  if (ac.state === 'running') resumeMissLogged = false
  if (ac.state === 'running' && !playback.playing && playback.queue.length > 0) pumpPlayback()
}

function enqueueVoice(
  sampleRate: number,
  pcm: Uint8Array,
  speakers = false,
  personaMode: PersonaPlaybackMode = { kind: 'default' }
): void {
  if (pcm.byteLength < 2 || sampleRate < 1) return
  const samples = pcm16leToFloat32(pcm)
  if (samples.length === 0) return
  void resumePlayback()
  if (speakers) {
    // Main's native player (afplay/paplay) starts this clip now: onset kick plus a windowed RMS
    // envelope keyed to receipt, so the core follows the whole clip (not one whole-clip RMS).
    scene.setVoiceAmp(sampleRms(samples))
    scene.pushVoice(samples, sampleRate)
    return
  }
  const ac = audioContext()
  const buf = ac.createBuffer(1, samples.length, sampleRate)
  buf.getChannelData(0).set(samples)
  if (personaMode.kind !== 'default') personaModes.set(buf, personaMode)
  playback.queue.push(buf)
  void resumePlayback()
}

function resize(): void {
  const box = canvas.getBoundingClientRect()
  scene.resize(Math.max(1, box.width), Math.max(1, box.height))
}

function setInteractiveUi(next: boolean): void {
  document.body.classList.toggle('interactive', next)
  document.body.classList.toggle('idle', !next)
  // Do not toggle the HTML hidden attribute on chrome/chat: UA [hidden]
  // is display:none !important and fights body.interactive { display:flex }.
  form.removeAttribute('hidden')
  chrome.removeAttribute('hidden')
  if (next) {
    if (spoken) setCaption(spoken)
    promptInput.focus({ preventScroll: true })
  }
}

function writeCaption(text: string): void {
  const previous = caption.textContent ?? ''
  caption.hidden = false
  caption.textContent = text
  captionFollow.afterText(caption, previous, text)
}

function setCaption(text: string): void {
  if (!captionsEnabled || text.trim().length === 0) {
    caption.hidden = true
    caption.textContent = ''
    captionFollow.reset()
    return
  }
  writeCaption(text)
}

function applyHarborCue(settings: PublicSettings): void {
  harborCue.textContent = harborLinkCue(settings.hasApiKey)
  ptt.setEnabled(settings.voiceInReleased && settings.voiceInEnabled)
  cephalonOn = cephalonEffectActive(settings.cephalonVoiceEnabled, settings.cephalonVoiceIntensity)
  cephalonIntensity = settings.cephalonVoiceIntensity
  const activeProfile = activeCharacterProfileFor(settings.characterProfilesEnabled, settings.characterProfile)
  try {
    personaHost.setProfile(activeProfile)
  } catch (error) {
    // Belt and braces (XDE-18 L3): a renderer failure must never skip the theme and voice switch below.
    console.warn('Ordis persona switch failed:', error instanceof Error ? error.message : error)
  }
  profileTheme.apply(activeProfile)
  if (audioCtx && cephalonGraph) {
    cephalonGraph.apply(characterVoiceParams(cephalonGraphParams(cephalonIntensity), profileTheme.profile))
  }
}

const ptt = createPushToTalk(btnPtt, {
  onListening: (active) => {
    scene.setStatus(active ? 'listening' : 'idle')
    if (active) setCaption('Listening, Operator…')
  }
})

let hoverArmed = true
let lastHitHover: boolean | null = null

function pointInHit(x: number, y: number): boolean {
  const box = hit.getBoundingClientRect()
  return x >= box.left && x <= box.right && y >= box.top && y <= box.bottom
}

function reportHitHover(over: boolean): void {
  if (lastHitHover === over) return
  lastHitHover = over
  void window.ordis.setHitHover(over)
}

function wake(fromHover = false): void {
  void resumePlayback()
  if (fromHover && !hoverArmed) return
  if (document.body.classList.contains('interactive')) return
  setInteractiveUi(true)
  void window.ordis.setInteractive(true)
}

function tuck(): void {
  hoverArmed = false
  reportHitHover(false)
  setInteractiveUi(false)
  void window.ordis.setInteractive(false)
}

window.addEventListener('keydown', () => {
  void resumePlayback()
})
window.addEventListener('pointerdown', () => {
  void resumePlayback()
})
window.addEventListener('resize', resize)
new ResizeObserver(resize).observe(canvas)
resize()
hit.addEventListener('mouseenter', () => wake(true))
hit.addEventListener('click', () => wake(false))
hit.addEventListener('mousemove', () => wake(true))
caption.addEventListener('scroll', () => captionFollow.onScroll(caption), { passive: true })
caption.addEventListener('mouseenter', () => wake(true))
caption.addEventListener('click', () => wake(false))
window.addEventListener('mousemove', (event) => {
  const over = pointInHit(event.clientX, event.clientY)
  reportHitHover(over)
  if (over) wake(true)
})
document.documentElement.addEventListener('pointerleave', () => {
  hoverArmed = true
  reportHitHover(false)
})
// G2 confirm prompt: reuses the caption element and the existing keyboard focus; no new layout.
let pendingConfirm: { prompt: ConfirmPrompt; shownAt: number } | null = null

function answerConfirm(approved: boolean): void {
  const current = pendingConfirm
  if (!current) return
  pendingConfirm = null
  void window.ordis.respondConfirm(current.prompt.confirmId, approved)
  setCaption(spoken)
}

window.addEventListener(
  'keydown',
  (event) => {
    if (!pendingConfirm) return
    if (event.key === 'Enter' || event.key === 'Escape') {
      // Capture phase: keep Enter from submitting the composer while a confirmation is pending.
      event.preventDefault()
      event.stopPropagation()
    }
    const decision = confirmKeyDecision(event, pendingConfirm.shownAt, Date.now())
    if (decision) answerConfirm(decision === 'approve')
  },
  true
)

window.ordis.onConfirm((prompt) => {
  if (prompt === null) {
    // Main resolved it (timeout, new turn, close): drop the prompt without answering.
    if (pendingConfirm) {
      pendingConfirm = null
      setCaption(spoken)
    }
    return
  }
  pendingConfirm = { prompt, shownAt: Date.now() }
  // Shown even when captions are off: an unseen prompt would only time out into a denial.
  writeCaption(confirmCaption(prompt.summary, prompt.toolName))
})

form.addEventListener('submit', (event) => {
  event.preventDefault()
  if (pendingConfirm) return
  const text = promptInput.value.trim()
  if (!text) {
    scene.setStatus('idle')
    if (caption.textContent === '…') {
      setCaption('Ordis is listening, Operator.')
    }
    return
  }
  promptInput.value = ''
  spoken = ''
  setCaption('…')
  scene.setStatus('thinking')
  void window.ordis.sendChat(text)
})
btnSettings.addEventListener('click', () => {
  void window.ordis.openSettings()
})
btnTuck.addEventListener('click', () => {
  tuck()
})
window.ordis.onChunk((chunk) => {
  if (chunk.type === 'token') {
    spoken += chunk.value
    setCaption(spoken)
    scene.setStatus('speaking')
    personaHost.noteChunk('token')
  } else if (chunk.type === 'done') {
    spoken = chunk.value
    setCaption(spoken)
    personaHost.noteChunk('done')
  } else if (chunk.type === 'error') {
    setCaption(chunk.value)
    personaHost.noteChunk('error')
  } else if (chunk.type === 'status' && !pendingConfirm) {
    // Tool status line (e.g. "tool run: list_timers"): caption only, never part of `spoken`.
    setCaption(chunk.value)
    personaHost.noteChunk('status')
  }
})
window.ordis.onStatus((status) => {
  scene.setStatus(status as CompanionStatus)
})
window.ordis.onGreeting((text) => {
  spoken = text
  setCaption(text)
})
window.ordis.onInteractive((next) => {
  setInteractiveUi(next)
  if (next) void resumePlayback()
})
window.ordis.onVoice((payload) => {
  const pcm = payload.pcm instanceof Uint8Array ? payload.pcm : new Uint8Array(payload.pcm)
  enqueueVoice(
    payload.sampleRate,
    pcm,
    Boolean(payload.speakers),
    personaPlaybackModeFor(payload as { persona?: unknown; personaEngine?: unknown }, PERSONA_VOICE_PROFILES)
  )
})
window.ordis.onVoiceStop(() => {
  stopRendererPlayback()
})
window.ordis.onHeard((text) => {
  spoken = ''
  setCaption(`“${text}”`)
})
window.ordis.onCaptions((enabled) => {
  captionsEnabled = enabled
  if (!enabled) {
    caption.hidden = true
    captionFollow.reset()
  }
})
window.ordis.onSettings((settings) => {
  applyHarborCue(settings)
})
setInteractiveUi(false)
void window.ordis.getSettings().then(applyHarborCue)
void window.ordis.ready()
