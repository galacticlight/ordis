import './settings.css'
import { harborLinkCue } from '../../shared/harborCue'
import { HARBOR_API_BASE_URL, HARBOR_MODEL, type PublicSettings } from '../../shared/types'
import { WHISPER_MODEL_IDS, WHISPER_MODEL_INFO, type VoiceInWhisperModel } from '../../shared/voice/whisperModels'

const OPENAI_API_BASE_URL = 'https://api.openai.com/v1'
const OPENAI_MODEL = 'gpt-4o-mini'

const apiBaseUrl = document.getElementById('apiBaseUrl') as HTMLInputElement
const apiKey = document.getElementById('apiKey') as HTMLInputElement
const model = document.getElementById('model') as HTMLInputElement
const preset = document.getElementById('preset') as HTMLSelectElement
const alwaysOnTop = document.getElementById('alwaysOnTop') as HTMLInputElement
const clickThroughIdle = document.getElementById('clickThroughIdle') as HTMLInputElement
const captionsEnabled = document.getElementById('captionsEnabled') as HTMLInputElement
const agentToolsEnabled = document.getElementById('agentToolsEnabled') as HTMLInputElement
const voiceOutEnabled = document.getElementById('voiceOutEnabled') as HTMLInputElement
const rootsList = document.getElementById('roots') as HTMLDivElement
const addRootBtn = document.getElementById('addRoot') as HTMLButtonElement
const voiceInSection = document.getElementById('voiceInSection') as HTMLDivElement
const voiceInEnabled = document.getElementById('voiceInEnabled') as HTMLInputElement
const voiceInWhisperModel = document.getElementById('voiceInWhisperModel') as HTMLSelectElement
const keyStatus = document.getElementById('key-status') as HTMLParagraphElement
const note = document.getElementById('note') as HTMLParagraphElement
const saveBtn = document.getElementById('save') as HTMLButtonElement
const testBtn = document.getElementById('test') as HTMLButtonElement
const clearKeyBtn = document.getElementById('clearKey') as HTMLButtonElement

function renderRoots(settings: PublicSettings): void {
  rootsList.replaceChildren()
  for (const root of settings.agentFileRoots) {
    const row = document.createElement('div')
    row.className = 'row'
    const label = document.createElement('p')
    label.className = 'hint'
    label.textContent = root // textContent: a folder name is never parsed as HTML
    const remove = document.createElement('button')
    remove.type = 'button'
    remove.className = 'ghost'
    remove.textContent = 'Remove'
    remove.addEventListener('click', async () => {
      renderRoots(await window.ordis.removeAgentRoot(root))
    })
    row.append(label, remove)
    rootsList.append(row)
  }
}

addRootBtn.addEventListener('click', async () => {
  renderRoots(await window.ordis.addAgentRoot())
})

for (const id of WHISPER_MODEL_IDS) {
  const opt = document.createElement('option')
  opt.value = id
  const info = WHISPER_MODEL_INFO[id]
  const mem = info.mem ? `, ${info.mem} mem` : ', mem unpublished'
  opt.textContent = `${id} (${info.disk} disk${mem})`
  voiceInWhisperModel.append(opt)
}

function describeKey(settings: PublicSettings): string {
  return harborLinkCue(settings.hasApiKey)
}

function syncClearControl(settings: PublicSettings): void {
  clearKeyBtn.hidden = !settings.hasApiKey
  clearKeyBtn.disabled = !settings.hasApiKey
}

function detectPreset(base: string, modelId: string): string {
  if (base === HARBOR_API_BASE_URL && modelId === HARBOR_MODEL) return 'harbor'
  if (base === OPENAI_API_BASE_URL && modelId === OPENAI_MODEL) return 'openai'
  return 'custom'
}

function applyPreset(id: string): void {
  if (id === 'harbor') {
    apiBaseUrl.value = HARBOR_API_BASE_URL
    model.value = HARBOR_MODEL
    return
  }
  if (id === 'openai') {
    apiBaseUrl.value = OPENAI_API_BASE_URL
    model.value = OPENAI_MODEL
  }
}

preset.addEventListener('change', () => applyPreset(preset.value))
apiBaseUrl.addEventListener('input', () => {
  preset.value = detectPreset(apiBaseUrl.value.trim(), model.value.trim())
})
model.addEventListener('input', () => {
  preset.value = detectPreset(apiBaseUrl.value.trim(), model.value.trim())
})

async function load(): Promise<void> {
  const s = await window.ordis.getSettings()
  apiBaseUrl.value = s.apiBaseUrl
  model.value = s.model
  preset.value = detectPreset(s.apiBaseUrl, s.model)
  alwaysOnTop.checked = s.alwaysOnTop
  clickThroughIdle.checked = s.clickThroughIdle
  captionsEnabled.checked = s.captionsEnabled
  voiceOutEnabled.checked = s.voiceOutEnabled
  agentToolsEnabled.checked = s.agentToolsEnabled
  renderRoots(s)
  // G6: the push-to-talk controls only appear once the Operator releases voice-in.
  voiceInSection.hidden = !s.voiceInReleased
  voiceInEnabled.checked = s.voiceInEnabled
  voiceInWhisperModel.value = s.voiceInWhisperModel
  apiKey.value = ''
  keyStatus.textContent = describeKey(s)
  syncClearControl(s)
}

saveBtn.addEventListener('click', async () => {
  const patch: Parameters<typeof window.ordis.saveSettings>[0] = {
    apiBaseUrl: apiBaseUrl.value.trim(),
    model: model.value.trim(),
    alwaysOnTop: alwaysOnTop.checked,
    clickThroughIdle: clickThroughIdle.checked,
    captionsEnabled: captionsEnabled.checked,
    voiceOutEnabled: voiceOutEnabled.checked,
    agentToolsEnabled: agentToolsEnabled.checked,
    voiceInEnabled: voiceInEnabled.checked,
    voiceInWhisperModel: voiceInWhisperModel.value as VoiceInWhisperModel
  }
  const typed = apiKey.value.trim()
  if (typed) {
    patch.apiKey = typed
  }
  try {
    const saved = await window.ordis.saveSettings(patch)
    apiKey.value = ''
    keyStatus.textContent = describeKey(saved)
    syncClearControl(saved)
    note.textContent = 'It is done. Settings stored in the habitat.'
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Could not store precepts.'
    note.textContent = message
  }
})

clearKeyBtn.addEventListener('click', async () => {
  try {
    const saved = await window.ordis.saveSettings({ clearApiKey: true })
    apiKey.value = ''
    keyStatus.textContent = describeKey(saved)
    syncClearControl(saved)
    note.textContent = 'Harbor unlinked. Speaking from local precepts.'
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Could not unlink Harbor.'
    note.textContent = message
  }
})

testBtn.addEventListener('click', async () => {
  note.textContent = 'Consulting the vocalizer…'
  const result = await window.ordis.testConnection()
  note.textContent = result.ok
    ? 'Vocalizer link is sound. Wonderful.'
    : `Vocalizer quiet: ${result.error ?? 'unknown fault'}`
})

void load()
