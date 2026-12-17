import { app, BrowserWindow, dialog, globalShortcut, ipcMain, Menu, nativeImage, powerMonitor, session, systemPreferences, Tray, screen, shell, type NativeImage, type Session } from 'electron'
import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { AppSettings, ChatMessage, PublicSettings } from '../shared/types'
import { DEFAULT_MEMORY, DEFAULT_SETTINGS, OVERLAY_REASONING_EFFORT, type OperatorMemory } from '../shared/types'
import { BLANK_REPLY_LINE, canonicalReply, composeMessages, greeting, tagReplyPersona, isBlankReply, LiveCaptionGuard, newMessage, offlineReply, streamText } from '../shared/personality/engine'
import { loadPersonalityPack, setActiveCharacterProfile } from '../shared/personality/pack'
import { activeCharacterProfileFor, applyCharacterProfileSettings, resolveCharacterProfilePatch } from '../shared/personality/profiles'
import { TRAY_PERSONA_MENU_LABEL, applyTrayPersonaChoice, trayPersonaItems, trayPersonaSelection, type TrayPersonaChoice } from './trayPersona'
import { guardOutgoing } from '../shared/personality/traps'
import {
  addProposals,
  confirmProposal,
  handleProposalTurn,
  proposalPrompt,
  proposalsFromUtterance,
  rejectProposal,
  type MemoryProposal
} from '../shared/memory/proposals'
import { health, LlmError } from '../shared/llm/provider'
import { HARBOR_UNLINKED, streamWithFallback, type ChainEvent, type ProviderTier } from '../shared/llm/chain'
import { normalizeLocalSettings, probeLocal, resolveLocalBaseUrl } from '../shared/llm/localEndpoint'
import { createConfirmBroker } from '../shared/agent/confirmBroker'
import { CONFIRM_TIMEOUT_MS } from '../shared/agent/confirmUi'
import { createFileTools, FILE_TOOL_NAMES, setFileReferenceObserver } from './fileTools'
import { MAX_ROOTS, rejectRoot } from './fileSandbox'
import { buildToolRegistry, selectChatMode } from '../shared/agent/toolset'
import { runAgentTurn } from '../shared/agent/turn'
import type { ToolRunRecord } from '../shared/agent/executor'
import { turnUsedLocalFiles } from '../shared/llm/localOnly'
import { checkApiBaseUrl } from '../shared/llm/apiBaseUrl'
import { createAuditLog, toolRecordSink, type AuditLog } from './auditLog'
import { resolveApiBaseUrlPatch } from './settingsPatch'
import {
  clearHistory,
  loadHistory,
  loadMemory,
  degradedDataFiles,
  memoryDegradedReason,
  loadProposals,
  loadSettings,
  loadTasks,
  saveHistory,
  saveMemory,
  saveProposals,
  saveSettings,
  saveTasks,
  toPublicSettings
} from './store'
import { IpcSenderRejected, isAllowedSender, isTrustedEvent, type GuardedChannel, type SenderEvent } from './ipcSender'
import { capHistory } from '../shared/memory/chatHistory'
import { PlaintextKeyRefused } from '../shared/secrets'
import { cancelTtsQueue, enqueueSynthesize, primePackagedEspeakEnv, ttsAvailable } from './tts'
import { applyLiveDelta, SpeechChunker, splitSentences } from '../shared/voice/sentences'
import { SpeechQueue } from '../shared/voice/speechQueue'
import { logSpeechDebug } from '../shared/voice/speechDebug'
import { startOsPlayback } from './playback'
import { cephalonEffectActive, clampCephalonIntensity } from '../shared/audio/cephalonVoice'
import type { SpeechStream } from '../shared/voice/speechQueue'
import {
  applyVoiceEffect,
  cancelSpeechAndRenderer,
  overlaySpeakersFlag,
  routePlayback,
  startRendererTimedPlayback,
  VOICE_STOP_CHANNEL,
  VoiceStopper,
  personaClipDurationMs,
  personaClipNeedsRenderer,
  personaClipUsesCephalon,
  personaTagForClip,
  personaVoicePayload,
  startRendererTimedPlaybackFor,
  tagPersonaClip,
  type PersonaClipTag
} from './speechRouting'
import { personaVoiceFor } from '../shared/audio/personaVoice'
import { handleForgetConfirmTurn, type PendingForgetConfirm } from '../shared/memory/operatorMemory'
import {
  createTaskClock,
  formatFireLine,
  handleHabitatTurn,
  handleTaskCancelConfirmTurn,
  isPendingTaskCancelActive,
  type PendingTaskCancel
} from '../shared/habitat/tasks'
import { answerClockQuery } from '../shared/habitat/clockQuery'
import { persistSetupNoticeSeen, setupNoticeText, shouldShowSetupNotice } from '../shared/setupNotice'
import { setKokoroCache, warmupKokoro } from './kokoro'
import { canSpeak, consumeGreeting, createVoiceGate, unlock } from '../shared/audio/voiceGate'
import { isHabitatRequestAllowed, overlayContentSecurityPolicy, type HabitatAllowOrigins } from '../shared/security/habitatRequest'
import { isOverHit, isOverWindow } from '../shared/overlay/hitTest'
import { resolvePreload } from './preloadPath'
import { overlayPageUrl, resolveMercuryFlag } from './overlayUrl'
import { effectiveVoiceIn, micPermissionAllowed } from '../shared/voice/policy'
import { createVoiceIn } from './voice/voiceIn'
import { createSileroVad, findSileroModel } from './voice/sileroVad'
import { createWhisperStt, findWhisperCli, findWhisperModel } from './voice/whisperCpp'
import { parseVoiceInWhisperModel } from '../shared/voice/whisperModels'
import { VizTap } from './viz/vizTap'
import { VizController } from './viz/controller'
import { resolveVizHelper } from './viz/helperPath'
import { spawnVizHelper } from './viz/helperProcess'
import { applyVizSettings, parseVizEnabled, resolveVizPatch } from '../shared/viz/settings'
import { vizPersonaFor } from '../shared/viz/persona'
import { classifyCitations } from './viz/citations'
import { itemsFromMemory } from '../shared/memory/retrieval'

let overlay: BrowserWindow | null = null
let settingsWin: BrowserWindow | null = null
let tray: Tray | null = null
let settings: AppSettings = { ...DEFAULT_SETTINGS }
let memory: OperatorMemory = { ...DEFAULT_MEMORY, likes: [], dislikes: [], notes: [], facts: {} }
let history: ChatMessage[] = []
/** Security audit log (userData/audit.jsonl, 0600). A no-op until app ready; never throws. */
let audit: AuditLog = { record: () => undefined }
// Neural context visualizer (XDE-17, opt-in): the tap has no listener and nothing is spawned while vizEnabled is off.
const vizTap = new VizTap()
let viz: VizController | null = null
/** Hard cap on how long quit waits for the viz helper to exit. */
const VIZ_QUIT_CAP_MS = 2000
/** EOF grace used on quit (toggle-off keeps the 1500 ms default). */
const VIZ_QUIT_GRACE_MS = 300
// File references reach the tap only while it has a listener (fileRef returns at once otherwise).
setFileReferenceObserver((realPath, tool) => vizTap.fileRef(realPath, tool))
let pendingProposals: MemoryProposal[] = []
let pendingForget: PendingForgetConfirm | undefined
let pendingTaskCancel: PendingTaskCancel | undefined
let abort: AbortController | null = null
let interactive = false
let hitHover = false
let hoverArmed = true
let cursorPoll: ReturnType<typeof setInterval> | null = null
let pendingGreeting = ''
let setupNoticePending = false
const voiceGate = createVoiceGate()

function packagedResources(): string | undefined {
  return typeof process.resourcesPath === 'string' && process.resourcesPath.length > 0 ? process.resourcesPath : undefined
}

// G6 push-to-talk. Dormant while VOICE_IN_RELEASED is false (src/shared/voice/policy.ts).
const voiceIn = createVoiceIn({
  voiceInSetting: () => settings.voiceInEnabled,
  loadVad: async () => {
    const model = findSileroModel(packagedResources(), app.getPath('userData'))
    if (!model) return null
    try {
      return await createSileroVad(model)
    } catch (error) {
      console.error('Ordis voice-in: Silero VAD failed to load', error)
      return null
    }
  },
  loadStt: () => {
    const bin = findWhisperCli(packagedResources())
    const model = findWhisperModel(packagedResources(), app.getPath('userData'), settings.voiceInWhisperModel)
    if (!bin || !model) return null
    return createWhisperStt({ bin, model, scratchDir: join(app.getPath('userData'), 'voice-in-scratch') })
  },
  sttKey: () => settings.voiceInWhisperModel,
  onStatus: (status) => sendOverlay('ordis:status', status),
  onCaption: (text) => {
    for (const chunk of streamText(text)) sendOverlay('ordis:chunk', chunk)
  },
  onTranscript: async (text) => {
    sendOverlay('ordis:heard', text)
    await runChat(text)
  }
})

function captionAndSpeak(text: string): void {
  const full = guardOutgoing(text)
  if (!full.trim()) return
  sendOverlay('ordis:status', 'speaking')
  for (const chunk of streamText(full)) sendOverlay('ordis:chunk', chunk)
  speak(full)
  sendOverlay('ordis:status', 'idle')
}

const habitatClock = createTaskClock({
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
  persist: (next) => saveTasks(next),
  onFire: (task) => {
    cancelSpeech()
    setInteractive(true, { skipGreeting: true })
    captionAndSpeak(formatFireLine(task))
  }
})

// G2 confirmation broker: the renderer can only answer a prompt main issued (`agent:confirm`), default deny.
const confirmBroker = createConfirmBroker({
  send: (prompt) => {
    if (!overlay || overlay.isDestroyed()) throw new Error('overlay unavailable')
    setInteractive(true, { skipGreeting: true })
    sendOverlay('ordis:confirm', prompt)
  },
  dismiss: () => sendOverlay('ordis:confirm', null),
  newId: () => randomUUID(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>)
})

let habitatPinned = false

function habitatAllowOrigins(): HabitatAllowOrigins {
  return {
    devOrigin: process.env.ELECTRON_RENDERER_URL || null,
    vocalizerOrigin: null
  }
}

function pinHabitatSession(): Session {
  const ses = session.fromPartition('persist:ordis-habitat')
  if (habitatPinned) {
    return ses
  }
  habitatPinned = true
  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    const mediaTypes = (details as { mediaTypes?: string[] } | undefined)?.mediaTypes
    callback(
      micPermissionAllowed({
        permission,
        mediaTypes,
        fromOverlay: Boolean(overlay && !overlay.isDestroyed() && wc === overlay.webContents),
        voiceInEnabled: effectiveVoiceIn(settings.voiceInEnabled),
        pttActive: voiceIn.isCapturing()
      })
    )
  })
  ses.webRequest.onBeforeRequest((details, callback) => {
    const allowed = isHabitatRequestAllowed(details.url, habitatAllowOrigins())
    callback(allowed ? {} : { cancel: true })
  })
  ses.webRequest.onHeadersReceived((details, callback) => {
    const csp = overlayContentSecurityPolicy(habitatAllowOrigins())
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [csp]
      }
    })
  })
  return ses
}

function isDev(): boolean {
  return Boolean(process.env.ELECTRON_RENDERER_URL)
}

function personalityDir(): string {
  const packaged = app.isPackaged ? join(process.resourcesPath, 'personality') : null
  const fromMain = join(__dirname, '../../personality')
  const fromCwd = join(process.cwd(), 'personality')
  for (const dir of [process.env.ORDIS_PERSONALITY_DIR, packaged, fromMain, fromCwd]) {
    if (dir && existsSync(join(dir, 'ordis.v1.yaml'))) return dir
  }
  return fromCwd
}

function preloadPath(): string {
  return resolvePreload(join(__dirname, '../preload'))
}

function sendOverlay(channel: string, payload: unknown): void {
  if (overlay && !overlay.isDestroyed()) overlay.webContents.send(channel, payload)
}

function sendSettingsWindow(channel: string, payload: unknown): void {
  if (settingsWin && !settingsWin.isDestroyed()) settingsWin.webContents.send(channel, payload)
}

/** Tray menu with the Persona submenu (XDE-19); rebuilt whenever the persona changes so the radio stays in sync. */
function refreshTrayMenu(): void {
  if (!tray || tray.isDestroyed()) return
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Interact', click: () => setInteractive(true) },
      { label: 'Settings…', click: () => openSettings() },
      { label: TRAY_PERSONA_MENU_LABEL, submenu: trayPersonaItems(trayPersonaSelection(settings), pickTrayPersona) },
      { type: 'separator' },
      { label: 'Quit Ordis', click: () => app.quit() }
    ])
  )
}

/**
 * Tray persona pick: same storage rule and the same live effects as settings:save (pack, prompt style layer, voice,
 * overlay form + theme, context-viz accent), no restart. Settings, if open, follows along on 'ordis:settings'.
 */
function pickTrayPersona(choice: TrayPersonaChoice): void {
  const previous = settings
  const next: AppSettings = { ...settings }
  if (!applyTrayPersonaChoice(next, choice)) {
    refreshTrayMenu()
    return
  }
  try {
    settings = next
    saveSettings(settings)
  } catch (error) {
    settings = previous
    console.error('Ordis: persona switch not stored:', error instanceof Error ? error.message : error)
    refreshTrayMenu()
    return
  }
  setActiveCharacterProfile(activeCharacterProfileFor(settings.characterProfilesEnabled, settings.characterProfile))
  vizTap.persona(currentVizPersona())
  const pub = toPublicSettings(settings)
  sendOverlay('ordis:settings', pub)
  sendSettingsWindow('ordis:settings', pub)
  refreshTrayMenu()
}

function loadPage(win: BrowserWindow, page: 'index' | 'settings'): void {
  const file = pathToFileURL(join(__dirname, `../renderer/${page}.html`)).toString()
  void win.loadURL(overlayPageUrl(page, process.env.ELECTRON_RENDERER_URL, file, resolveMercuryFlag()))
}

function setClickThrough(ignore: boolean): void {
  if (!overlay || overlay.isDestroyed()) return
  if (ignore) overlay.setIgnoreMouseEvents(true, { forward: true })
  else overlay.setIgnoreMouseEvents(false)
}

function applyClickThrough(): void {
  setClickThrough(settings.clickThroughIdle && !interactive && !hitHover)
}

function speakGreetingIfDue(): void {
  if (!pendingGreeting) return
  if (!consumeGreeting(voiceGate)) return
  speak(pendingGreeting)
}

/** The notice counts as shown once the Operator wakes the overlay (the caption is hidden while it idles). */
function markSetupNoticeSeen(): void {
  if (!setupNoticePending) return
  setupNoticePending = false
  settings = { ...settings, setupNoticeShown: true }
  persistSetupNoticeSeen(persist, (message, error) => console.error(message, error))
}

/** First launch with no tier: one caption (no speech, no new UI) saying what to set up. */
async function maybeShowSetupNotice(): Promise<void> {
  if (settings.setupNoticeShown || settings.apiKey.trim() || !settings.captionsEnabled) return
  const localReachable = settings.localEnabled
    ? (await probeLocal(resolveLocalBaseUrl(settings.localBackend, settings.localBaseUrl))).ok
    : false
  if (!shouldShowSetupNotice({ shown: settings.setupNoticeShown, hasApiKey: Boolean(settings.apiKey.trim()), localEnabled: settings.localEnabled, localReachable })) return
  setupNoticePending = true
  sendOverlay('ordis:chunk', { type: 'done', value: setupNoticeText() })
}

function setInteractive(next: boolean, opts?: { skipGreeting?: boolean }): void {
  if (interactive && !next) hoverArmed = false
  interactive = next
  if (next) hitHover = false
  applyClickThrough()
  sendOverlay('ordis:interactive', interactive)
  if (next) {
    markSetupNoticeSeen()
    unlock(voiceGate)
    if (!opts?.skipGreeting) speakGreetingIfDue()
    if (overlay && !overlay.isDestroyed()) {
      overlay.focus()
      overlay.webContents.focus()
    }
  }
}


function pollCursor(): void {
  if (!overlay || overlay.isDestroyed()) return
  const point = screen.getCursorScreenPoint()
  const bounds = overlay.getBounds()
  if (!isOverWindow(point.x, point.y, bounds)) {
    hoverArmed = true
    if (hitHover) {
      hitHover = false
      applyClickThrough()
    }
    return
  }
  const over = isOverHit(point.x - bounds.x, point.y - bounds.y, bounds.width, bounds.height)
  if (over !== hitHover) {
    hitHover = over
    applyClickThrough()
  }
  if (over && hoverArmed && !interactive) {
    setInteractive(true)
  }
}

function startCursorPoll(): void {
  if (cursorPoll !== null) return
  cursorPoll = setInterval(pollCursor, 80)
}

function stopCursorPoll(): void {
  if (cursorPoll === null) return
  clearInterval(cursorPoll)
  cursorPoll = null
}

/** Clear in-memory chat history and history.json (atomic write). Operator memory is untouched. */
function clearConversationHistory(): void {
  history = []
  clearHistory()
}

function newProposalId(): string {
  return `prop-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`
}

function setPendingProposals(next: MemoryProposal[]): void {
  pendingProposals = next
  saveProposals(pendingProposals)
}

function persist(): void {
  saveSettings(settings)
  saveMemory(memory)
  saveTasks(habitatClock.snapshot())
  saveHistory(history)
}

function speechGateOpen(): boolean {
  if (!interactive) {
    console.error('Ordis playback missed: overlay is click-through')
    return false
  }
  if (!canSpeak(voiceGate) || !settings.voiceOutEnabled || !ttsAvailable()) {
    if (!canSpeak(voiceGate)) console.error('Ordis playback missed: voice gated')
    return false
  }
  return true
}

/**
 * Sentence-by-sentence speech (G6): each sentence is synthesized as soon as it is queued and the
 * first one starts playing immediately while later ones synthesize at most two ahead. Order is preserved,
 * already-synthesized sentences are joined so a backlog plays without player-restart gaps, and
 * cancelSpeech() stops the player and drops everything queued (barge-in hook).
 */
function voiceEffectOn(): boolean {
  return cephalonEffectActive(settings.cephalonVoiceEnabled, settings.cephalonVoiceIntensity)
}

const sendVoiceStop = (): void => sendOverlay(VOICE_STOP_CHANNEL, true)
const voiceStopper = new VoiceStopper({ effectOn: voiceEffectOn, sendStop: sendVoiceStop })

/** Persona voice for speech: null while character profiles are off or for ordis / ship-cephalon (today's path). */
function activeSpeechPersona(): ReturnType<typeof personaVoiceFor> {
  return personaVoiceFor(activeCharacterProfileFor(settings.characterProfilesEnabled, settings.characterProfile))
}

const speechQueue = new SpeechQueue({
  synth: async (sentence) => {
    const persona = activeSpeechPersona()
    if (!persona) {
      const clip = await enqueueSynthesize(sentence)
      if (!clip) return null
      return applyVoiceEffect(clip, sentence, voiceEffectOn(), settings.cephalonVoiceIntensity)
    }
    // Persona captured here, when the job enters the tts queue.
    const clip = await enqueueSynthesize(sentence, persona)
    if (!clip) return null
    const tag: PersonaClipTag = { persona, engine: clip.engine ?? 'kokoro' }
    const out = personaClipUsesCephalon(tag)
      ? applyVoiceEffect(clip, sentence, voiceEffectOn(), settings.cephalonVoiceIntensity)
      : { sampleRate: clip.sampleRate, pcm: clip.pcm }
    tagPersonaClip(out, tag)
    return out
  },
  cancelSynth: cancelTtsQueue,
  play: (clip) => {
    if (!interactive) {
      console.error('Ordis playback missed: overlay is click-through')
      return { done: Promise.resolve(), stop: () => undefined }
    }
    const personaTag = personaTagForClip(clip)
    if (personaClipNeedsRenderer(personaTag)) {
      // Avatar (detune/DSP) and Moss Verdin (raw) play in the renderer Web Audio path: afplay cannot detune or fade.
      return startRendererTimedPlaybackFor(clip, { sendStop: sendVoiceStop, durationMs: personaClipDurationMs(clip, personaTag) })
    }
    return routePlayback(clip, {
      effectOn: voiceEffectOn(),
      startRenderer: (c) => startRendererTimedPlayback(c, { sendStop: sendVoiceStop }),
      // startOsPlayback returns null when no afplay/paplay/aplay exists; the renderer then plays it.
      startNative: (c) => startOsPlayback(c.pcm, c.sampleRate, app.getPath('userData'))
    })
  },
  onPlay: ({ pcm, started }) => {
    if (!interactive) return
    const personaTag = personaTagForClip(pcm)
    const personaRenderer = personaClipNeedsRenderer(personaTag)
    const rendererSpeakers = voiceEffectOn() || personaRenderer
    if (!started && !rendererSpeakers) console.error('Ordis playback missed: native player unavailable')
    else voiceIn.noteAudioStarted()
    const bytes = Buffer.from(pcm.pcm.buffer, pcm.pcm.byteOffset, pcm.pcm.byteLength)
    // speakers:true means main already started afplay; the overlay must not double-play.
    const speakers = personaRenderer ? false : overlaySpeakersFlag(started, rendererSpeakers)
    voiceStopper.noteClip(speakers)
    const personaFields = personaVoicePayload(personaTag)
    if (personaFields) sendOverlay('ordis:voice', { sampleRate: pcm.sampleRate, pcm: bytes, speakers, ...personaFields })
    else sendOverlay('ordis:voice', { sampleRate: pcm.sampleRate, pcm: bytes, speakers })
  },
  onSkip: (_text, reason) => {
    if (reason === 'synth-failed') console.error('Ordis playback missed: synthesizer returned empty')
  },
  onError: (error) => {
    console.error('Ordis speech queue', error)
  },
  onTiming: (timing) => logSpeechDebug(timing)
})

function cancelSpeech(): void {
  // F-5: the queue stops only a handle that is still current; renderer audio can outlive main's timer.
  cancelSpeechAndRenderer(speechQueue, voiceStopper)
}

/**
 * One reply's speech. runChat opens it right after cancelSpeech(); every sentence that reply
 * speaks goes through its stream, so once a newer reply starts or cancelSpeech() runs (barge-in,
 * voice-out off), late chunks from this one are dropped instead of speaking over the new reply.
 * Callers outside a reply (greeting, task fire) pass none and enqueue directly.
 */
interface ReplySpeech {
  stream: SpeechStream
}

function beginReplySpeech(): ReplySpeech {
  return { stream: speechQueue.beginStream() }
}

function enqueueSentence(sentence: string, speech?: ReplySpeech): void {
  if (speech) speech.stream.enqueue(sentence)
  else speechQueue.enqueue(sentence)
}

function speak(text: string, speech?: ReplySpeech): void {
  if (speech && !speech.stream.active) return
  if (!interactive) {
    console.error('Ordis playback missed: overlay is click-through')
    return
  }
  if (!canSpeak(voiceGate) || !settings.voiceOutEnabled || !ttsAvailable()) {
    if (!canSpeak(voiceGate)) console.error('Ordis playback missed: voice gated')
    return
  }
  const trimmed = text.trim()
  if (!trimmed) {
    sendOverlay('ordis:status', 'idle')
    return
  }
  for (const sentence of splitSentences(trimmed)) enqueueSentence(sentence, speech)
}

function speakChunks(sentences: string[], speech?: ReplySpeech): void {
  if (sentences.length === 0 || !speechGateOpen()) return
  for (const sentence of sentences) enqueueSentence(sentence, speech)
}

function speakLiveDelta(spoken: string, prefix: { value: string }, chunker: SpeechChunker, speech: ReplySpeech): void {
  // A superseded or cancelled reply must not touch the queue at all, including the reset's cancel,
  // which would otherwise cut off the newer reply that is now speaking.
  if (!speech.stream.active) return
  const { sentences, reset } = applyLiveDelta(chunker, spoken, prefix)
  if (reset) {
    cancelSpeech()
    speech.stream = speechQueue.beginStream() // same reply, restarted from the rewritten text
  }
  speakChunks(sentences, speech)
}

/** End of a streamed reply: speak whatever short tail this stream's chunker was still holding. */
function speakLiveEnd(chunker: SpeechChunker, speech: ReplySpeech): void {
  speakChunks(chunker.flush(), speech)
}

function createOverlay(): BrowserWindow {
  pinHabitatSession()
  const display = screen.getPrimaryDisplay().workArea
  const width = 420
  const height = 640
  const win = new BrowserWindow({
    width,
    height,
    x: display.x + display.width - width - 80,
    y: display.y + 32,
    frame: false,
    transparent: true,
    alwaysOnTop: settings.alwaysOnTop,
    skipTaskbar: true,
    hasShadow: false,
    resizable: false,
    fullscreenable: false,
    minimizable: false,
    maximizable: false,
    backgroundColor: '#00000000',
    show: false,
    webPreferences: {
      preload: preloadPath(),
      partition: 'persist:ordis-habitat',
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: true,
      devTools: isDev()
    }
  })
  win.setMenuBarVisibility(false)
  if (settings.alwaysOnTop) win.setAlwaysOnTop(true, 'screen-saver')
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  win.setIgnoreMouseEvents(true, { forward: true })
  win.webContents.setWindowOpenHandler((details) => {
    void shell.openExternal(details.url)
    return { action: 'deny' }
  })
  loadPage(win, 'index')
  win.once('ready-to-show', () => win.showInactive())
  win.on('closed', () => confirmBroker.denyAll())
  return win
}

function createSettings(): BrowserWindow {
  const win = new BrowserWindow({
    width: 520,
    height: 720,
    frame: true,
    show: false,
    autoHideMenuBar: true,
    title: 'Ordis — Settings',
    backgroundColor: '#14121c',
    webPreferences: {
      preload: preloadPath(),
      partition: 'persist:ordis-habitat',
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: isDev()
    }
  })
  win.setMenuBarVisibility(false)
  loadPage(win, 'settings')
  win.on('close', (event) => {
    event.preventDefault()
    win.hide()
  })
  return win
}

function openSettings(): void {
  if (!settingsWin || settingsWin.isDestroyed()) settingsWin = createSettings()
  settingsWin.show()
  settingsWin.focus()
}

async function runChat(text: string): Promise<void> {
  const trimmed = text.trim()
  if (!trimmed) {
    sendOverlay('ordis:status', 'idle')
    return
  }
  abort?.abort()
  abort = new AbortController()
  confirmBroker.denyAll()
  cancelSpeech()
  const speech = beginReplySpeech()
  sendOverlay('ordis:status', 'thinking')
  const canned = canonicalReply(trimmed)
  if (canned) {
    history.push(newMessage('operator', trimmed))
    const full = guardOutgoing(canned)
    sendOverlay('ordis:status', 'speaking')
    for (const chunk of streamText(full)) sendOverlay('ordis:chunk', chunk)
    speak(full, speech)
    history.push(tagReplyPersona(newMessage('ordis', full)))
    history = capHistory(history)
    persist()
    sendOverlay('ordis:status', 'idle')
    return
  }
  if (pendingForget && pendingForget.candidates.length > 0) {
    const forgetTurn = handleForgetConfirmTurn(trimmed, memory, pendingForget, Date.now())
    if (forgetTurn.handled) {
      pendingForget = forgetTurn.pending
      if (forgetTurn.memoryChanged) {
        memory = forgetTurn.memory
        saveMemory(memory)
      }
      history.push(newMessage('operator', trimmed))
      const full = guardOutgoing(forgetTurn.reply)
      sendOverlay('ordis:status', 'speaking')
      for (const chunk of streamText(full)) sendOverlay('ordis:chunk', chunk)
      speak(full, speech)
      history.push(tagReplyPersona(newMessage('ordis', full)))
      history = capHistory(history)
      persist()
      sendOverlay('ordis:status', 'idle')
      return
    }
    // A different command drops the pending forget confirm (nothing was deleted).
    pendingForget = undefined
  }
  // Expired confirms are not active, so a late "yes" is routed as a fresh command (QA PR #13 N-1).
  if (isPendingTaskCancelActive(pendingTaskCancel, Date.now())) {
    const cancelTurn = handleTaskCancelConfirmTurn(
      trimmed,
      memory,
      habitatClock.snapshot(),
      pendingTaskCancel,
      Date.now()
    )
    if (cancelTurn.handled) {
      pendingTaskCancel = cancelTurn.pending
      memory = cancelTurn.memory
      saveMemory(memory)
      habitatClock.replace(cancelTurn.tasks)
      history.push(newMessage('operator', trimmed))
      const full = guardOutgoing(cancelTurn.reply)
      sendOverlay('ordis:status', 'speaking')
      for (const chunk of streamText(full)) sendOverlay('ordis:chunk', chunk)
      speak(full, speech)
      history.push(tagReplyPersona(newMessage('ordis', full)))
      history = capHistory(history)
      persist()
      sendOverlay('ordis:status', 'idle')
      return
    }
    // A different command drops the pending task-cancel confirm (nothing was cancelled).
    pendingTaskCancel = undefined
  }
  const proposalTurn = handleProposalTurn(trimmed, { memory, pending: pendingProposals })
  if (proposalTurn.handled) {
    if (proposalTurn.memoryChanged) {
      memory = proposalTurn.memory
      saveMemory(memory)
    }
    setPendingProposals(proposalTurn.pending)
    history.push(newMessage('operator', trimmed))
    const full = guardOutgoing(proposalTurn.reply)
    sendOverlay('ordis:status', 'speaking')
    for (const chunk of streamText(full)) sendOverlay('ordis:chunk', chunk)
    speak(full, speech)
    history.push(tagReplyPersona(newMessage('ordis', full)))
    history = capHistory(history)
    persist()
    sendOverlay('ordis:status', 'idle')
    return
  }
  // Local time/date: answered from the system clock and locale, before the habitat router, the model and the offline path.
  const clockReply = answerClockQuery(trimmed)
  if (clockReply) {
    history.push(newMessage('operator', trimmed))
    const full = guardOutgoing(clockReply)
    sendOverlay('ordis:status', 'speaking')
    for (const chunk of streamText(full)) sendOverlay('ordis:chunk', chunk)
    speak(full, speech)
    history.push(tagReplyPersona(newMessage('ordis', full)))
    history = capHistory(history)
    persist()
    sendOverlay('ordis:status', 'idle')
    return
  }
  const habitat = handleHabitatTurn({
    text: trimmed,
    memory,
    tasks: habitatClock.snapshot(),
    now: Date.now(),
    voiceOutEnabled: settings.voiceOutEnabled,
    hasApiKey: Boolean(settings.apiKey.trim()),
    pendingForget,
    pendingTaskCancel
  })
  if (habitat.handled) {
    pendingForget = habitat.pendingForget
    pendingTaskCancel = habitat.pendingTaskCancel
    memory = habitat.memory
    saveMemory(memory)
    habitatClock.replace(habitat.tasks)
    if (typeof habitat.voiceOutEnabled === 'boolean' && habitat.voiceOutEnabled !== settings.voiceOutEnabled) {
      settings = { ...settings, voiceOutEnabled: habitat.voiceOutEnabled }
      saveSettings(settings)
      if (!settings.voiceOutEnabled) cancelSpeech()
      sendOverlay('ordis:settings', toPublicSettings(settings))
    }
    if (habitat.clearHistory) clearConversationHistory()
    else history.push(newMessage('operator', trimmed))
    const full = guardOutgoing(habitat.reply)
    sendOverlay('ordis:status', 'speaking')
    for (const chunk of streamText(full)) sendOverlay('ordis:chunk', chunk)
    speak(full, speech)
    if (!habitat.clearHistory) history.push(tagReplyPersona(newMessage('ordis', full)))
    history = capHistory(history)
    persist()
    sendOverlay('ordis:status', 'idle')
    return
  }
  pendingTaskCancel = undefined
  // Implicit statements ("I like jazz") become pending proposals; memory.json changes only on confirm.
  const freshProposals = proposalsFromUtterance(memory, trimmed, Date.now(), newProposalId)
  if (freshProposals.length > 0) setPendingProposals(addProposals(pendingProposals, freshProposals, memory))
  history.push(newMessage('operator', trimmed))
  const config = { apiKey: settings.apiKey, apiBaseUrl: settings.apiBaseUrl }
  let full = ''
  const speakCanned = (text: string): void => {
    full = guardOutgoing(text)
    sendOverlay('ordis:status', 'speaking')
    for (const chunk of streamText(full)) sendOverlay('ordis:chunk', chunk)
    speak(full, speech)
  }
  // Tool runs this turn: audited, and used to keep a file-derived reply out of Harbor's history (S6).
  const toolRecords: ToolRunRecord[] = []
  // Citation rails (OATE-11): null unless the visualizer is on, so vizEnabled=false does no extra work.
  const citeTurn = vizTap.beginCitationTurn()
  let citeTier: string | null = null
  let citeFailed = false
  try {
    const messages = composeMessages(memory, history.slice(0, -1), trimmed, vizTap.active ? (r) => vizTap.retrieval(r) : undefined)
    const live = new LiveCaptionGuard()
    const prefix = { value: '' }
    const chunker = new SpeechChunker()
    let tier: ProviderTier | null = null
    let harborFault: string | null = null
    const chainConfig = {
      local: {
        enabled: settings.localEnabled,
        backend: settings.localBackend,
        profile: settings.localProfile,
        baseUrl: settings.localBaseUrl,
        model: settings.localModel
      },
      harbor: {
        apiBaseUrl: settings.apiBaseUrl,
        apiKey: settings.apiKey,
        model: settings.model,
        reasoningEffort: OVERLAY_REASONING_EFFORT
      },
      temperature: settings.temperature,
      signal: abort.signal
    }
    const onChainEvent = (event: Extract<ChainEvent, { type: 'tier' | 'firstToken' }>): void => {
      vizTap.chain(event)
      if (event.type === 'tier') {
        tier = event.tier
        citeTier = event.tier
        harborFault = event.skipped.find((skip) => skip.tier === 'harbor' && skip.reason !== HARBOR_UNLINKED)?.reason ?? null
        if (event.tier !== 'offline') sendOverlay('ordis:status', 'speaking')
        return
      }
      // Local-only console mark for latency work (G1/R6); never sent off the machine.
      console.info(`[ordis] first token via ${event.tier}: ${event.msFromRequest} ms from request, ${event.msFromTurn} ms from turn`)
    }
    if (selectChatMode(settings) === 'agent') {
      // G2: agentToolsEnabled (default off). Tier choice and failure-before-output fallback are the chain's; no second fallback here.
      await runAgentTurn({
        chain: chainConfig,
        messages,
        // File tools exist only if the provider is loopback AND roots exist (buildToolRegistry + createFileTools).
        buildRegistry: (provider) =>
          buildToolRegistry({
            snapshot: () => habitatClock.snapshot(),
            now: () => Date.now(),
            provider,
            fileTools: createFileTools({ roots: settings.agentFileRoots })
          }),
        confirm: ({ toolName, summary }) => confirmBroker.request(toolName, summary, CONFIRM_TIMEOUT_MS),
        onChainEvent,
        onText: (text) => {
          vizTap.token()
          for (const chunk of live.push(text)) sendOverlay('ordis:chunk', chunk)
          speakLiveDelta(live.text, prefix, chunker, speech)
        },
        onToolStatus: (line) => sendOverlay('ordis:chunk', { type: 'status', value: line }),
        onRecord: toolRecordSink(audit, toolRecords, () => tier, (record) => vizTap.tool(record))
      })
    } else {
      for await (const event of streamWithFallback({ ...chainConfig, messages })) {
        if (event.type === 'tier' || event.type === 'firstToken') {
          onChainEvent(event)
          continue
        }
        if (event.type !== 'token') continue // tool_calls belong to an injected tools stream, not the plain caption path
        vizTap.token()
        for (const chunk of live.push(event.value)) sendOverlay('ordis:chunk', chunk)
        speakLiveDelta(live.text, prefix, chunker, speech)
      }
    }
    if (tier === 'offline') {
      // Keep the pre-G1 wording when a linked Harbor failed; unlinked stays a plain precept.
      speakCanned(
        harborFault
          ? `Operator, the live link failed (${harborFault}). ${offlineReply(trimmed, config)}`
          : offlineReply(trimmed, config)
      )
    } else {
      for (const chunk of live.finish()) sendOverlay('ordis:chunk', chunk)
      speakLiveDelta(live.text, prefix, chunker, speech)
      speakLiveEnd(chunker, speech)
      full = live.text
      // A live reply that is empty (for example only a dropped tool_call block) is never stored or shown as nothing.
      if (isBlankReply(full)) speakCanned(BLANK_REPLY_LINE)
    }
  } catch (error) {
    if (abort.signal.aborted) return
    citeFailed = true
    const message = error instanceof LlmError ? error.message : error instanceof Error ? error.message : 'Vocalizer fault'
    speakCanned(`Operator, the live link failed (${message}). ${offlineReply(trimmed, config)}`)
  }
  if (citeTurn && vizTap.active && !citeFailed) {
    // Observe only: classification never touches the reply, history or the prompt.
    try {
      const marks = classifyCitations(
        { reply: full, tier: citeTier, tools: citeTurn.tools, memory: citeTurn.memory },
        citeTurn.memory ? itemsFromMemory(memory) : []
      )
      for (const mark of marks) vizTap.citation(citeTurn.seq, mark)
    } catch {
      // a visualizer failure must never break the chat turn
    }
  }
  const reply = tagReplyPersona(newMessage('ordis', full))
  // A reply produced after a shared-file tool ran may paraphrase file contents: replay it to the local tier only.
  if (turnUsedLocalFiles(toolRecords, FILE_TOOL_NAMES)) reply.localOnly = true
  history.push(reply)
  history = capHistory(history)
  persist()
  sendOverlay('ordis:status', 'idle')
  if (freshProposals.length > 0) captionAndSpeak(proposalPrompt(freshProposals))
}

function currentVizPersona(): ReturnType<typeof vizPersonaFor> {
  return vizPersonaFor(activeCharacterProfileFor(settings.characterProfilesEnabled, settings.characterProfile))
}

function createViz(): VizController {
  return new VizController({
    tap: vizTap,
    resolveHelper: () =>
      resolveVizHelper({
        env: process.env,
        platform: process.platform,
        resourcesPath: typeof process.resourcesPath === 'string' ? process.resourcesPath : undefined,
        appPath: app.getAppPath(),
        exists: (p) => existsSync(p),
        // ORDIS_VIZ_HELPER / ORDIS_VIZ_HTML overrides are for dev only; packaged builds ignore them (QA XDE-17 F3).
        allowOverrides: !app.isPackaged
      }),
    spawnHelper: (command, args) => spawnVizHelper(command, args),
    persona: currentVizPersona,
    besideBounds: () => (overlay && !overlay.isDestroyed() ? overlay.getBounds() : null)
  })
}

function trayIcon(): NativeImage {
  const candidates = [
    join(__dirname, '../../resources/icon.png'),
    join(process.cwd(), 'resources/icon.png'),
    typeof process.resourcesPath === 'string' ? join(process.resourcesPath, 'icon.png') : ''
  ]
  for (const file of candidates) {
    if (file && existsSync(file)) {
      const image = nativeImage.createFromPath(file)
      if (!image.isEmpty()) return image
    }
  }
  return nativeImage.createEmpty()
}

function registerIpc(): void {
  // Confinement audit 1.3: the 9 channels below had no sender check. Policy per channel: ipcSender.ts IPC_SENDER_POLICY.
  const allowed = (channel: GuardedChannel, event: SenderEvent): boolean => {
    if (isAllowedSender(channel, event, { overlay, settings: settingsWin })) return true
    audit.record({ kind: 'ipc-sender-rejected', channel })
    return false
  }
  ipcMain.handle('settings:get', (e): PublicSettings => {
    if (!allowed('settings:get', e)) throw new IpcSenderRejected('settings:get')
    return toPublicSettings(settings)
  })
  ipcMain.handle('settings:save', (e, patch: Partial<PublicSettings> & { apiKey?: string; clearApiKey?: boolean }) => {
    if (!allowed('settings:save', e)) throw new IpcSenderRejected('settings:save')
    const next: AppSettings = { ...settings }
    // Empty means "use the default"; anything else must pass the Harbor base URL check (the key is sent there).
    next.apiBaseUrl = resolveApiBaseUrlPatch(patch.apiBaseUrl, next.apiBaseUrl, DEFAULT_SETTINGS.apiBaseUrl, audit)
    if (typeof patch.model === 'string') next.model = patch.model.trim()
    if (typeof patch.temperature === 'number') next.temperature = patch.temperature
    Object.assign(next, normalizeLocalSettings(patch, next))
    if (typeof patch.alwaysOnTop === 'boolean') next.alwaysOnTop = patch.alwaysOnTop
    if (typeof patch.clickThroughIdle === 'boolean') next.clickThroughIdle = patch.clickThroughIdle
    if (typeof patch.captionsEnabled === 'boolean') next.captionsEnabled = patch.captionsEnabled
    if (typeof patch.chatterFrequency === 'number') next.chatterFrequency = patch.chatterFrequency
    if (typeof patch.voiceOutEnabled === 'boolean') next.voiceOutEnabled = patch.voiceOutEnabled
    if (typeof patch.cephalonVoiceEnabled === 'boolean') next.cephalonVoiceEnabled = patch.cephalonVoiceEnabled
    if (patch.cephalonVoiceIntensity !== undefined) next.cephalonVoiceIntensity = clampCephalonIntensity(patch.cephalonVoiceIntensity)
    if (typeof patch.agentToolsEnabled === 'boolean') next.agentToolsEnabled = patch.agentToolsEnabled
    // Character profiles (opt-in, off by default): only non-default values are stored.
    const profilePatch = resolveCharacterProfilePatch(patch, next)
    applyCharacterProfileSettings(next, profilePatch.enabled, profilePatch.profile)
    // Neural context visualizer (opt-in, off by default): only the non-default value is stored.
    applyVizSettings(next, resolveVizPatch(patch, next))
    // G6 release gate: stays false while VOICE_IN_RELEASED is false (src/shared/voice/policy.ts).
    next.voiceInEnabled = effectiveVoiceIn(typeof patch.voiceInEnabled === 'boolean' ? patch.voiceInEnabled : next.voiceInEnabled)
    if (patch.voiceInWhisperModel !== undefined) {
      next.voiceInWhisperModel = parseVoiceInWhisperModel(patch.voiceInWhisperModel)
    }
    // Explicit clear unlinks Harbor without wiping other prefs; omitted apiKey leaves the stored key.
    if (patch.clearApiKey === true) next.apiKey = ''
    else if (typeof patch.apiKey === 'string') next.apiKey = patch.apiKey.trim()
    const previous = settings
    try {
      settings = next
      persist()
    } catch (error) {
      settings = { ...next, apiKey: previous.apiKey }
      saveSettings(settings)
      if (error instanceof PlaintextKeyRefused) {
        throw error
      }
      throw error
    }
    overlay?.setAlwaysOnTop(settings.alwaysOnTop, 'screen-saver')
    setInteractive(interactive)
    if (!settings.voiceOutEnabled) cancelSpeech()
    setActiveCharacterProfile(activeCharacterProfileFor(settings.characterProfilesEnabled, settings.characterProfile))
    vizTap.persona(currentVizPersona())
    viz?.setEnabled(parseVizEnabled(settings.vizEnabled))
    sendOverlay('ordis:settings', toPublicSettings(settings))
    sendOverlay('ordis:captions', settings.captionsEnabled)
    refreshTrayMenu()
    return toPublicSettings(settings)
  })
  // history:clear, proposals:* and memory:status are Settings-window controls: same sender rule as fromOverlay.
  const fromSettings = (event: SenderEvent): boolean => isTrustedEvent(event, settingsWin)
  ipcMain.handle('history:clear', (e): { ok: boolean } => {
    if (!fromSettings(e)) return { ok: false }
    clearConversationHistory()
    return { ok: true }
  })
  ipcMain.handle('memory:status', (e): { degraded: string | null; files: string[] } => ({
    degraded: fromSettings(e) ? memoryDegradedReason() : null,
    // Other data files that are corrupt and could not be moved or copied aside (RAM-only this session).
    files: fromSettings(e) ? degradedDataFiles() : []
  }))
  ipcMain.handle('proposals:list', (e): MemoryProposal[] => (fromSettings(e) ? pendingProposals : []))
  ipcMain.handle('proposals:confirm', (e, id: string): MemoryProposal[] => {
    if (!fromSettings(e)) return []
    const result = confirmProposal({ memory, pending: pendingProposals }, String(id))
    if (result.applied) {
      memory = result.memory
      saveMemory(memory)
    }
    setPendingProposals(result.pending)
    return pendingProposals
  })
  ipcMain.handle('proposals:reject', (e, id: string): MemoryProposal[] => {
    if (!fromSettings(e)) return []
    setPendingProposals(rejectProposal(pendingProposals, String(id)))
    return pendingProposals
  })
  ipcMain.handle('settings:test', async (e) => {
    if (!allowed('settings:test', e)) throw new IpcSenderRejected('settings:test')
    const base = checkApiBaseUrl(settings.apiBaseUrl)
    if (settings.apiKey.trim() && !base.ok) return { ok: false, error: `Harbor base URL refused: ${base.reason}.` }
    if (!settings.apiKey.trim() && settings.localEnabled) {
      const local = await probeLocal(resolveLocalBaseUrl(settings.localBackend, settings.localBaseUrl))
      if (local.ok) return { ok: true }
    }
    if (!settings.apiKey.trim()) return { ok: false, error: 'No key stored. Ordis will speak from local precepts.' }
    return health(settings.apiBaseUrl, settings.apiKey)
  })
  ipcMain.handle('agent:confirm', (event, confirmId: unknown, approved: unknown): boolean => {
    // Only the overlay window may answer, and only a pending id that main issued (see confirmBroker).
    if (!isTrustedEvent(event, overlay)) return false
    return confirmBroker.resolve(confirmId as string, approved === true)
  })
  // G3 roots: chosen only through this main-process dialog, only from the Settings window; the model and the
  // renderer never supply a path. `settings:save` deliberately ignores agentFileRoots.
  ipcMain.handle('agent:add-root', async (event): Promise<PublicSettings> => {
    if (!settingsWin || !fromSettings(event)) return toPublicSettings(settings)
    const picked = await dialog.showOpenDialog(settingsWin, {
      title: 'Share a folder with Ordis (read-only, local model only)',
      properties: ['openDirectory']
    })
    const choice = picked.canceled ? undefined : picked.filePaths[0]
    if (!choice) return toPublicSettings(settings)
    try {
      const real = realpathSync(choice)
      if (!statSync(real).isDirectory()) return toPublicSettings(settings)
      const reason = rejectRoot(real, [app.getPath('userData')])
      if (reason || settings.agentFileRoots.includes(real) || settings.agentFileRoots.length >= MAX_ROOTS) {
        return toPublicSettings(settings)
      }
      settings = { ...settings, agentFileRoots: [...settings.agentFileRoots, real] }
      persist()
    } catch {
      // unreadable choice: keep the list as is
    }
    return toPublicSettings(settings)
  })
  ipcMain.handle('agent:remove-root', (event, root: unknown): PublicSettings => {
    if (!fromSettings(event)) return toPublicSettings(settings)
    if (typeof root === 'string' && settings.agentFileRoots.includes(root)) {
      settings = { ...settings, agentFileRoots: settings.agentFileRoots.filter((r) => r !== root) }
      persist()
    }
    return toPublicSettings(settings)
  })
  ipcMain.handle('chat:send', async (e, text: string) => {
    if (!allowed('chat:send', e)) return
    await runChat(String(text ?? ''))
  })
  ipcMain.handle('overlay:set-interactive', (e, next: boolean) => {
    if (allowed('overlay:set-interactive', e)) setInteractive(Boolean(next))
  })
  ipcMain.handle('overlay:hit-hover', (e, over: boolean) => {
    if (!allowed('overlay:hit-hover', e)) return
    hitHover = Boolean(over)
    applyClickThrough()
  })
  ipcMain.handle('overlay:open-settings', (e) => {
    if (allowed('overlay:open-settings', e)) openSettings()
  })
  ipcMain.handle('overlay:ready', (e) => {
    if (!allowed('overlay:ready', e)) return
    // F-5: the greeting goes through the same output filter as every other canned line. All shipped greetings are
    // clean (tests/characterProfiles.test.ts), so the filter returns them unchanged.
    const greetingText = guardOutgoing(greeting())
    pendingGreeting = greetingText
    sendOverlay('ordis:greeting', greetingText)
    sendOverlay('ordis:status', 'idle')
    sendOverlay('ordis:interactive', interactive)
    sendOverlay('ordis:captions', settings.captionsEnabled)
    sendOverlay('ordis:settings', toPublicSettings(settings))
    habitatClock.restore(loadTasks())
    speakGreetingIfDue()
    void maybeShowSetupNotice()
  })
  ipcMain.handle('app:quit', (e) => {
    if (allowed('app:quit', e)) app.quit()
  })
  const fromOverlay = (event: SenderEvent): boolean => isTrustedEvent(event, overlay)
  ipcMain.handle('voice:ptt-start', async (e) => {
    if (!fromOverlay(e) || !effectiveVoiceIn(settings.voiceInEnabled)) return false
    if (process.platform === 'darwin') {
      const status = systemPreferences.getMediaAccessStatus('microphone')
      if (status !== 'granted') {
        const granted = await systemPreferences.askForMediaAccess('microphone').catch(() => false)
        if (!granted) return false
      }
    }
    cancelSpeech()
    return voiceIn.start()
  })
  ipcMain.on('voice:ptt-chunk', (e, chunk: unknown) => {
    if (fromOverlay(e)) voiceIn.chunk(chunk)
  })
  ipcMain.handle('voice:ptt-end', async (e) => {
    if (!fromOverlay(e)) return
    await voiceIn.end()
  })
  ipcMain.handle('voice:ptt-cancel', (e) => {
    if (fromOverlay(e)) voiceIn.cancel()
  })
}

app.commandLine.appendSwitch('enable-transparent-visuals')

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  void app.whenReady().then(() => {
    loadPersonalityPack(personalityDir())
    settings = loadSettings()
    // Off (the default) is null: the unmodified ordis.v1.yaml pack and today's prompt.
    setActiveCharacterProfile(activeCharacterProfileFor(settings.characterProfilesEnabled, settings.characterProfile))
    memory = loadMemory()
    history = loadHistory()
    pendingProposals = loadProposals()
    setKokoroCache(join(app.getPath('userData'), 'kokoro'), { appVersion: app.getVersion() })
    primePackagedEspeakEnv()
    warmupKokoro()
    audit = createAuditLog({ file: join(app.getPath('userData'), 'audit.jsonl'), onError: (m) => console.error(m) })
    registerIpc()
    Menu.setApplicationMenu(null)
    overlay = createOverlay()
    viz = createViz()
    viz.setEnabled(parseVizEnabled(settings.vizEnabled))
    startCursorPoll()
    settingsWin = createSettings()
    tray = new Tray(trayIcon())
    tray.setToolTip('Ordis')
    refreshTrayMenu()
    tray.on('click', () => setInteractive(!interactive))
    setInteractive(false)
    // Sleep pauses timer clocks on some platforms; re-check wall-clock due times on wake.
    powerMonitor.on('resume', () => habitatClock.resync())
    try {
      globalShortcut.register('CommandOrControl+Shift+O', () => setInteractive(!interactive))
      globalShortcut.register('CommandOrControl+,', () => openSettings())
    } catch {
      // headless / no accelerator host
    }
  })

  // Quit waits (bounded) for the viz helper to exit: EOF, then SIGTERM, then SIGKILL (QA XDE-17 F1).
  let vizQuitState: 'idle' | 'waiting' | 'done' = 'idle'
  app.on('before-quit', (event) => {
    if (viz?.running && vizQuitState !== 'done') {
      event.preventDefault()
      if (vizQuitState === 'idle') {
        vizQuitState = 'waiting'
        let cap: ReturnType<typeof setTimeout> | undefined
        const capped = new Promise<void>((resolve) => {
          cap = setTimeout(resolve, VIZ_QUIT_CAP_MS)
        })
        // Short EOF grace so SIGTERM (after 300 ms) and SIGKILL (after 300 + 1000 ms) both fit inside the cap.
        void Promise.race([viz.shutdown(VIZ_QUIT_GRACE_MS).catch(() => undefined), capped]).finally(() => {
          if (cap) clearTimeout(cap)
          vizQuitState = 'done'
          app.quit()
        })
      }
      return
    }
    // Ends the helper's stdin if it is still around (no-op once detached).
    void viz?.shutdown()
    confirmBroker.denyAll()
    stopCursorPoll()
    habitatClock.stop()
    persist()
    if (settingsWin && !settingsWin.isDestroyed()) {
      settingsWin.removeAllListeners('close')
      settingsWin.close()
    }
  })
  app.on('window-all-closed', () => app.quit())
  app.on('will-quit', () => {
    globalShortcut.unregisterAll()
    // Already shut down (and awaited) in before-quit when the helper was running; never start a second shutdown.
    if (vizQuitState === 'idle') void viz?.shutdown()
  })
}
