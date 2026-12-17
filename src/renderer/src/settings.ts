import './settings.css'
import { harborLinkCue } from '../../shared/harborCue'
import { HARBOR_API_BASE_URL, HARBOR_MODEL, type PublicSettings } from '../../shared/types'
import { WHISPER_MODEL_IDS, WHISPER_MODEL_INFO, type VoiceInWhisperModel } from '../../shared/voice/whisperModels'
import { activeCharacterProfileFor, parseCharacterProfile, profileControlsState } from '../../shared/personality/profiles'
import { DomBadgeHost, syncBadge, type BadgeDocument } from './profileBadge'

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
const cephalonVoiceEnabled = document.getElementById('cephalonVoiceEnabled') as HTMLInputElement
const cephalonVoiceIntensity = document.getElementById('cephalonVoiceIntensity') as HTMLInputElement
const characterProfilesEnabled = document.getElementById('characterProfilesEnabled') as HTMLInputElement
const characterProfile = document.getElementById('characterProfile') as HTMLSelectElement
const vizEnabled = document.getElementById('vizEnabled') as HTMLInputElement
// Same badge as the overlay, top-right of the Settings window; none while profiles are off.
const profileBadge = new DomBadgeHost(document as unknown as BadgeDocument, { top: '10px', right: '12px' })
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
const clearHistoryBtn = document.getElementById('clearHistory') as HTMLButtonElement
const proposalsList = document.getElementById('proposals') as HTMLUListElement
const proposalsEmpty = document.getElementById('proposals-empty') as HTMLParagraphElement

type Proposal = Awaited<ReturnType<typeof window.ordis.listProposals>>[number]

function proposalLabel(p: Proposal): string {
  if (p.kind === 'like') return `Likes ${p.text}`
  if (p.kind === 'dislike') return `Dislikes ${p.text}`
  if (p.kind === 'fact') return `${p.key}: ${p.text}`
  return p.text
}

function renderProposals(list: Proposal[]): void {
  proposalsList.replaceChildren(
    ...list.map((p) => {
      const li = document.createElement('li')
      const label = document.createElement('span')
      label.textContent = proposalLabel(p)
      const log = document.createElement('button')
      log.type = 'button'
      log.textContent = 'Log'
      log.addEventListener('click', async () => renderProposals(await window.ordis.confirmProposal(p.id)))
      const discard = document.createElement('button')
      discard.type = 'button'
      discard.className = 'ghost'
      discard.textContent = 'Discard'
      discard.addEventListener('click', async () => renderProposals(await window.ordis.rejectProposal(p.id)))
      li.append(label, log, discard)
      return li
    })
  )
  proposalsEmpty.hidden = list.length > 0
}

async function refreshProposals(): Promise<void> {
  renderProposals(await window.ordis.listProposals())
}

window.addEventListener('focus', () => void refreshProposals())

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
function syncProfileControls(s: PublicSettings): void {
  const profileUi = profileControlsState(s)
  characterProfilesEnabled.checked = profileUi.checked
  characterProfile.value = profileUi.value
  characterProfile.disabled = profileUi.pickerDisabled
  syncBadge(profileBadge, activeCharacterProfileFor(s.characterProfilesEnabled, s.characterProfile))
}

/** XDE-19: a persona pick applies at once (no Save, no restart); only the two profile keys are sent. */
async function applyProfileNow(): Promise<void> {
  try {
    const saved = await window.ordis.saveSettings({
      characterProfilesEnabled: characterProfilesEnabled.checked,
      characterProfile: parseCharacterProfile(characterProfile.value)
    })
    syncProfileControls(saved)
  } catch (error) {
    note.textContent = error instanceof Error ? error.message : String(error)
  }
}

characterProfilesEnabled.addEventListener('change', () => {
  characterProfile.disabled = profileControlsState({ characterProfilesEnabled: characterProfilesEnabled.checked }).pickerDisabled
  void applyProfileNow()
})
characterProfile.addEventListener('change', () => {
  void applyProfileNow()
})
// The tray Persona submenu switches too; keep these controls in step with whatever main stored.
window.ordis.onSettings((s) => syncProfileControls(s))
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
  cephalonVoiceEnabled.checked = s.cephalonVoiceEnabled
  cephalonVoiceIntensity.value = String(Math.round(s.cephalonVoiceIntensity * 100))
  agentToolsEnabled.checked = s.agentToolsEnabled
  syncProfileControls(s)
  vizEnabled.checked = s.vizEnabled === true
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
    cephalonVoiceEnabled: cephalonVoiceEnabled.checked,
    cephalonVoiceIntensity: Number(cephalonVoiceIntensity.value) / 100,
    agentToolsEnabled: agentToolsEnabled.checked,
    characterProfilesEnabled: characterProfilesEnabled.checked,
    characterProfile: parseCharacterProfile(characterProfile.value),
    vizEnabled: vizEnabled.checked,
    voiceInEnabled: voiceInEnabled.checked,
    voiceInWhisperModel: voiceInWhisperModel.value as VoiceInWhisperModel
  }
  const typed = apiKey.value.trim()
  if (typed) {
    patch.apiKey = typed
  }
  try {
    const saved = await window.ordis.saveSettings(patch)
    syncBadge(profileBadge, activeCharacterProfileFor(saved.characterProfilesEnabled, saved.characterProfile))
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

clearHistoryBtn.addEventListener('click', async () => {
  if (!window.confirm('Clear the saved conversation history? Operator notes are kept.')) return
  try {
    const result = await window.ordis.clearHistory()
    note.textContent = result.ok
      ? 'Conversation history cleared. Operator notes kept.'
      : 'Could not clear conversation history.'
  } catch (error) {
    note.textContent = error instanceof Error ? error.message : 'Could not clear conversation history.'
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
void refreshProposals()
void window.ordis.memoryStatus().then(({ degraded, files }) => {
  const others = Array.isArray(files) ? files : []
  if (!degraded && others.length === 0) return
  const el = document.getElementById('memory-status') as HTMLParagraphElement
  const notes: string[] = []
  if (degraded === 'quarantine-failed') {
    notes.push(
      'Memory is read-only this session: memory.json is damaged and Ordis could not set it aside, so new memories will not be saved until the next start. Your existing file is untouched.'
    )
  } else if (degraded) {
    notes.push(
      'Memory is read-only this session: Ordis could not safely upgrade memory.json, so new memories will not be saved until the next start. Your existing file is untouched.'
    )
  }
  if (others.length > 0) {
    notes.push(
      `Read-only this session: ${others.join(', ')} ${others.length === 1 ? 'is' : 'are'} damaged and could not be set aside, so changes to ${others.length === 1 ? 'it' : 'them'} will not be saved until the next start. The existing ${others.length === 1 ? 'file is' : 'files are'} untouched.`
    )
  }
  el.textContent = notes.join(' ')
  el.hidden = false
})
