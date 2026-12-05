import { app, BrowserWindow, globalShortcut, ipcMain, Menu, nativeImage, powerMonitor, session, systemPreferences, Tray, screen, shell, type NativeImage, type Session } from 'electron'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { AppSettings, ChatMessage, PublicSettings } from '../shared/types'
import { DEFAULT_MEMORY, DEFAULT_SETTINGS, OVERLAY_REASONING_EFFORT, type OperatorMemory } from '../shared/types'
import { canonicalReply, composeMessages, greeting, LiveCaptionGuard, newMessage, offlineReply, streamText } from '../shared/personality/engine'
import { loadPersonalityPack } from '../shared/personality/pack'
import { guardOutgoing } from '../shared/personality/traps'
import { ingestOperatorUtterance } from '../shared/memory/operatorMemory'
import { health, streamChatCompletion, LlmError } from '../shared/llm/provider'
import { loadMemory, loadSettings, loadTasks, saveMemory, saveSettings, saveTasks, toPublicSettings } from './store'
import { PlaintextKeyRefused } from '../shared/secrets'
import { cancelTtsQueue, enqueueSynthesize, primePackagedEspeakEnv, ttsAvailable } from './tts'
import { applyLiveDelta, SpeechChunker, splitSentences } from '../shared/voice/sentences'
import { SpeechQueue } from '../shared/voice/speechQueue'
import { logSpeechDebug } from '../shared/voice/speechDebug'
import { startOsPlayback } from './playback'
import { createTaskClock, formatFireLine, handleHabitatTurn } from '../shared/habitat/tasks'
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

let overlay: BrowserWindow | null = null
let settingsWin: BrowserWindow | null = null
let tray: Tray | null = null
let settings: AppSettings = { ...DEFAULT_SETTINGS }
let memory: OperatorMemory = { ...DEFAULT_MEMORY, likes: [], dislikes: [], notes: [], facts: {} }
let history: ChatMessage[] = []
let abort: AbortController | null = null
let interactive = false
let hitHover = false
let hoverArmed = true
let cursorPoll: ReturnType<typeof setInterval> | null = null
let pendingGreeting = ''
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

function setInteractive(next: boolean, opts?: { skipGreeting?: boolean }): void {
  if (interactive && !next) hoverArmed = false
  interactive = next
  if (next) hitHover = false
  applyClickThrough()
  sendOverlay('ordis:interactive', interactive)
  if (next) {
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

function persist(): void {
  saveSettings(settings)
  saveMemory(memory)
  saveTasks(habitatClock.snapshot())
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
const speechQueue = new SpeechQueue({
  synth: (sentence) => enqueueSynthesize(sentence),
  cancelSynth: cancelTtsQueue,
  play: (clip) => {
    if (!interactive) {
      console.error('Ordis playback missed: overlay is click-through')
      return { done: Promise.resolve(), stop: () => undefined }
    }
    // startOsPlayback returns null when no afplay/paplay/aplay exists; the renderer then plays it.
    return startOsPlayback(clip.pcm, clip.sampleRate, app.getPath('userData'))
  },
  onPlay: ({ pcm, started }) => {
    if (!interactive) return
    if (!started) console.error('Ordis playback missed: native player unavailable')
    else voiceIn.noteAudioStarted()
    const bytes = Buffer.from(pcm.pcm.buffer, pcm.pcm.byteOffset, pcm.pcm.byteLength)
    sendOverlay('ordis:voice', { sampleRate: pcm.sampleRate, pcm: bytes, speakers: started })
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
  speechQueue.cancel()
}

function speak(text: string): void {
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
  for (const sentence of splitSentences(trimmed)) speechQueue.enqueue(sentence)
}

function speakChunks(sentences: string[]): void {
  if (sentences.length === 0 || !speechGateOpen()) return
  for (const sentence of sentences) speechQueue.enqueue(sentence)
}

function speakLiveDelta(spoken: string, prefix: { value: string }, chunker: SpeechChunker): void {
  const { sentences, reset } = applyLiveDelta(chunker, spoken, prefix)
  if (reset) cancelSpeech()
  speakChunks(sentences)
}

/** End of a streamed reply: speak whatever short tail this stream's chunker was still holding. */
function speakLiveEnd(chunker: SpeechChunker): void {
  speakChunks(chunker.flush())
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
  cancelSpeech()
  sendOverlay('ordis:status', 'thinking')
  const canned = canonicalReply(trimmed)
  if (canned) {
    history.push(newMessage('operator', trimmed))
    const full = guardOutgoing(canned)
    sendOverlay('ordis:status', 'speaking')
    for (const chunk of streamText(full)) sendOverlay('ordis:chunk', chunk)
    speak(full)
    history.push(newMessage('ordis', full))
    if (history.length > 40) history = history.slice(-40)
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
    hasApiKey: Boolean(settings.apiKey.trim())
  })
  if (habitat.handled) {
    memory = habitat.memory
    saveMemory(memory)
    habitatClock.replace(habitat.tasks)
    if (typeof habitat.voiceOutEnabled === 'boolean' && habitat.voiceOutEnabled !== settings.voiceOutEnabled) {
      settings = { ...settings, voiceOutEnabled: habitat.voiceOutEnabled }
      saveSettings(settings)
      if (!settings.voiceOutEnabled) cancelSpeech()
      sendOverlay('ordis:settings', toPublicSettings(settings))
    }
    history.push(newMessage('operator', trimmed))
    const full = guardOutgoing(habitat.reply)
    sendOverlay('ordis:status', 'speaking')
    for (const chunk of streamText(full)) sendOverlay('ordis:chunk', chunk)
    speak(full)
    history.push(newMessage('ordis', full))
    if (history.length > 40) history = history.slice(-40)
    persist()
    sendOverlay('ordis:status', 'idle')
    return
  }
  memory = ingestOperatorUtterance(memory, trimmed)
  saveMemory(memory)
  history.push(newMessage('operator', trimmed))
  const config = { apiKey: settings.apiKey, apiBaseUrl: settings.apiBaseUrl }
  let full = ''
  try {
    if (!settings.apiKey.trim() || !settings.apiBaseUrl.trim()) {
      full = guardOutgoing(offlineReply(trimmed, config))
      sendOverlay('ordis:status', 'speaking')
      for (const chunk of streamText(full)) sendOverlay('ordis:chunk', chunk)
      speak(full)
    } else {
      sendOverlay('ordis:status', 'speaking')
      const messages = composeMessages(memory, history.slice(0, -1), trimmed)
      const live = new LiveCaptionGuard()
      const prefix = { value: '' }
      const chunker = new SpeechChunker()
      for await (const token of streamChatCompletion({
        apiBaseUrl: settings.apiBaseUrl,
        apiKey: settings.apiKey,
        model: settings.model,
        temperature: settings.temperature,
        reasoningEffort: OVERLAY_REASONING_EFFORT,
        messages,
        signal: abort.signal
      })) {
        for (const chunk of live.push(token)) sendOverlay('ordis:chunk', chunk)
        speakLiveDelta(live.text, prefix, chunker)
      }
      for (const chunk of live.finish()) sendOverlay('ordis:chunk', chunk)
      speakLiveDelta(live.text, prefix, chunker)
      speakLiveEnd(chunker)
      full = live.text
    }
  } catch (error) {
    if (abort.signal.aborted) return
    const message = error instanceof LlmError ? error.message : error instanceof Error ? error.message : 'Vocalizer fault'
    full = guardOutgoing(`Operator, the live link failed (${message}). ${offlineReply(trimmed, config)}`)
    sendOverlay('ordis:status', 'speaking')
    for (const chunk of streamText(full)) sendOverlay('ordis:chunk', chunk)
    speak(full)
  }
  history.push(newMessage('ordis', full))
  if (history.length > 40) history = history.slice(-40)
  persist()
  sendOverlay('ordis:status', 'idle')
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
  ipcMain.handle('settings:get', (): PublicSettings => toPublicSettings(settings))
  ipcMain.handle('settings:save', (_e, patch: Partial<PublicSettings> & { apiKey?: string; clearApiKey?: boolean }) => {
    const next: AppSettings = { ...settings }
    if (typeof patch.apiBaseUrl === 'string') next.apiBaseUrl = patch.apiBaseUrl.trim()
    if (typeof patch.model === 'string') next.model = patch.model.trim()
    if (typeof patch.temperature === 'number') next.temperature = patch.temperature
    if (typeof patch.alwaysOnTop === 'boolean') next.alwaysOnTop = patch.alwaysOnTop
    if (typeof patch.clickThroughIdle === 'boolean') next.clickThroughIdle = patch.clickThroughIdle
    if (typeof patch.captionsEnabled === 'boolean') next.captionsEnabled = patch.captionsEnabled
    if (typeof patch.chatterFrequency === 'number') next.chatterFrequency = patch.chatterFrequency
    if (typeof patch.voiceOutEnabled === 'boolean') next.voiceOutEnabled = patch.voiceOutEnabled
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
    sendOverlay('ordis:settings', toPublicSettings(settings))
    sendOverlay('ordis:captions', settings.captionsEnabled)
    return toPublicSettings(settings)
  })
  ipcMain.handle('settings:test', async () => {
    if (!settings.apiKey.trim()) return { ok: false, error: 'No key stored. Ordis will speak from local precepts.' }
    return health(settings.apiBaseUrl, settings.apiKey)
  })
  ipcMain.handle('chat:send', async (_e, text: string) => {
    await runChat(String(text ?? ''))
  })
  ipcMain.handle('overlay:set-interactive', (_e, next: boolean) => setInteractive(Boolean(next)))
  ipcMain.handle('overlay:hit-hover', (_e, over: boolean) => {
    hitHover = Boolean(over)
    applyClickThrough()
  })
  ipcMain.handle('overlay:open-settings', () => openSettings())
  ipcMain.handle('overlay:ready', () => {
    const greetingText = greeting()
    pendingGreeting = greetingText
    sendOverlay('ordis:greeting', greetingText)
    sendOverlay('ordis:status', 'idle')
    sendOverlay('ordis:interactive', interactive)
    sendOverlay('ordis:captions', settings.captionsEnabled)
    sendOverlay('ordis:settings', toPublicSettings(settings))
    habitatClock.restore(loadTasks())
    speakGreetingIfDue()
  })
  ipcMain.handle('app:quit', () => app.quit())
  const fromOverlay = (sender: Electron.WebContents): boolean =>
    Boolean(overlay && !overlay.isDestroyed() && sender === overlay.webContents)
  ipcMain.handle('voice:ptt-start', async (e) => {
    if (!fromOverlay(e.sender) || !effectiveVoiceIn(settings.voiceInEnabled)) return false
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
    if (fromOverlay(e.sender)) voiceIn.chunk(chunk)
  })
  ipcMain.handle('voice:ptt-end', async (e) => {
    if (!fromOverlay(e.sender)) return
    await voiceIn.end()
  })
  ipcMain.handle('voice:ptt-cancel', (e) => {
    if (fromOverlay(e.sender)) voiceIn.cancel()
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
    memory = loadMemory()
    setKokoroCache(join(app.getPath('userData'), 'kokoro'))
    primePackagedEspeakEnv()
    warmupKokoro()
    registerIpc()
    Menu.setApplicationMenu(null)
    overlay = createOverlay()
    startCursorPoll()
    settingsWin = createSettings()
    tray = new Tray(trayIcon())
    tray.setToolTip('Ordis')
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: 'Interact', click: () => setInteractive(true) },
        { label: 'Settings…', click: () => openSettings() },
        { type: 'separator' },
        { label: 'Quit Ordis', click: () => app.quit() }
      ])
    )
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

  app.on('before-quit', () => {
    stopCursorPoll()
    habitatClock.stop()
    persist()
    if (settingsWin && !settingsWin.isDestroyed()) {
      settingsWin.removeAllListeners('close')
      settingsWin.close()
    }
  })
  app.on('window-all-closed', () => app.quit())
  app.on('will-quit', () => globalShortcut.unregisterAll())
}
