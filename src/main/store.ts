import { app, safeStorage } from 'electron'
import { leftoverPlain, packSecret, scrubSecretDisk, unpackSecret, type SecretBox } from '../shared/secrets'
import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeFileAtomic } from './atomicWrite'
import { ensureFileMode, ensurePrivateFileAndSidecars, PRIVATE_FILE_MODE } from './privateFile'
import { sanitizeApiBaseUrl } from '../shared/llm/apiBaseUrl'
import { readOrQuarantineChecked } from './quarantineCorrupt'
import { clearHistoryFile, historyDegraded, loadHistoryFile, saveHistoryFile } from './historyStore'
import { loadProposalsFile, proposalsDegraded, saveProposalsFile } from './proposalsStore'
import {
  loadMemoryGuarded,
  newMemoryDiskState,
  PRE_V2_BACKUP_NAME,
  type MemoryDegradedReason
} from './memoryMigration'
import { loadVectorCache, saveVectorCache, vectorCacheDegraded, syncVectorCache, type ModelSignature } from './vectorCache'
import { itemsFromMemory, type Embedder } from '../shared/memory/retrieval'
import type { MemoryProposal } from '../shared/memory/proposals'
import {
  DEFAULT_SETTINGS,
  type AppSettings,
  type OperatorMemory,
  type PublicSettings
} from '../shared/types'
import { localSettingsFromEnv, normalizeLocalSettings } from '../shared/llm/localEndpoint'
import { normalizeRoots } from './fileSandbox'
import { serializeMemoryJson } from '../shared/memory/operatorMemory'
import { normalizeTasks, type HabitatTask } from '../shared/habitat/tasks'
import { effectiveVoiceIn, VOICE_IN_RELEASED } from '../shared/voice/policy'
import { parseVoiceInWhisperModel } from '../shared/voice/whisperModels'
import { clampCephalonIntensity, parseCephalonVoiceEnabled } from '../shared/audio/cephalonVoice'
import {
  applyCharacterProfileSettings,
  CHARACTER_PROFILE_SETTING_KEYS,
  publicCharacterProfileSettings
} from '../shared/personality/profiles'
import { applyVizSettings, publicVizSettings, VIZ_SETTING_KEYS } from '../shared/viz/settings'
import type { ChatMessage } from '../shared/types'

function dir(): string {
  const d = app.getPath('userData')
  if (!existsSync(d)) mkdirSync(d, { recursive: true })
  return d
}

/** settings.json mode (confinement audit 1.7: it was the default 0644). */
export const SETTINGS_FILE_MODE = PRIVATE_FILE_MODE

function settingsFile(): string {
  return join(dir(), 'settings.json')
}

function secretsFile(): string {
  return join(dir(), 'secrets.json')
}

function memoryFile(): string {
  return join(dir(), 'memory.json')
}

function tasksFile(): string {
  return join(dir(), 'tasks.json')
}

function proposalsFile(): string {
  return join(dir(), 'proposals.json')
}

function historyFile(): string {
  return join(dir(), 'history.json')
}

function electronSecretBox(): SecretBox {
  return {
    isAvailable: () => {
      try {
        return safeStorage.isEncryptionAvailable()
      } catch {
        return false
      }
    },
    encrypt: (value: string) => safeStorage.encryptString(value).toString('base64'),
    decrypt: (enc: string) => safeStorage.decryptString(Buffer.from(enc, 'base64'))
  }
}

export function loadSettings(): AppSettings {
  const base: AppSettings = {
    ...DEFAULT_SETTINGS,
    apiBaseUrl: process.env.ORDIS_API_BASE_URL?.trim() || DEFAULT_SETTINGS.apiBaseUrl,
    model: process.env.ORDIS_MODEL?.trim() || DEFAULT_SETTINGS.model,
    apiKey: (process.env.ORDIS_API_KEY ?? '').trim(),
    ...localSettingsFromEnv(process.env, DEFAULT_SETTINGS)
  }
  try {
    if (existsSync(settingsFile())) {
      // settings.json was written 0644 before the confinement prerequisites; tighten an existing file to 0600.
      try {
        ensureFileMode(settingsFile(), SETTINGS_FILE_MODE)
      } catch {
        // best-effort: the next save writes 0600 anyway
      }
      const disk = JSON.parse(readFileSync(settingsFile(), "utf8")) as Record<string, unknown>
      delete disk.apiKey
      const allowed = new Set(Object.keys(DEFAULT_SETTINGS).filter((k) => k !== "apiKey"))
      // Opt-in character profile keys are not in DEFAULT_SETTINGS (absent = off), so allow them explicitly.
      for (const k of CHARACTER_PROFILE_SETTING_KEYS) allowed.add(k)
      // Same for the opt-in visualizer switch (XDE-17).
      for (const k of VIZ_SETTING_KEYS) allowed.add(k)
      const patch: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(disk)) {
        if (allowed.has(k)) patch[k] = v
      }
      Object.assign(base, patch, normalizeLocalSettings(patch, base))
    }
    if (existsSync(secretsFile())) {
      const raw = JSON.parse(readFileSync(secretsFile(), 'utf8')) as Record<string, unknown>
      const secret = scrubSecretDisk(raw)
      if (leftoverPlain(raw)) {
        writeFileAtomic(secretsFile(), JSON.stringify(secret, null, 2), 0o600)
        try {
          chmodSync(secretsFile(), 0o600)
        } catch {
          // best-effort
        }
      }
      const key = unpackSecret(secret, electronSecretBox())
      if (key) base.apiKey = key
    }
  } catch {
    // keep defaults
  }
  base.voiceInEnabled = effectiveVoiceIn(base.voiceInEnabled)
  base.voiceInWhisperModel = parseVoiceInWhisperModel(base.voiceInWhisperModel)
  base.cephalonVoiceEnabled = parseCephalonVoiceEnabled(base.cephalonVoiceEnabled)
  base.cephalonVoiceIntensity = clampCephalonIntensity(base.cephalonVoiceIntensity)
  base.setupNoticeShown = base.setupNoticeShown === true
  applyCharacterProfileSettings(base, base.characterProfilesEnabled, base.characterProfile)
  applyVizSettings(base, base.vizEnabled)
  base.agentFileRoots = normalizeRoots(base.agentFileRoots, [app.getPath('userData')])
  // The xAI key is sent to this URL: a stored or env value that fails validation is never used.
  const baseUrl = sanitizeApiBaseUrl(base.apiBaseUrl, DEFAULT_SETTINGS.apiBaseUrl)
  if (baseUrl.reason) console.warn(`Ordis: stored Harbor base URL refused (${baseUrl.reason}); using the default.`)
  base.apiBaseUrl = baseUrl.url
  return base
}

export function saveSettings(next: AppSettings): void {
  const packed = packSecret(next.apiKey, electronSecretBox())
  const publicBit = {
    ...next,
    apiKey: undefined,
    voiceInEnabled: effectiveVoiceIn(next.voiceInEnabled),
    voiceInWhisperModel: parseVoiceInWhisperModel(next.voiceInWhisperModel)
  }
  delete (publicBit as { apiKey?: string }).apiKey
  // Owner-only like secrets.json: it holds apiBaseUrl, agentToolsEnabled and the shared-folder paths.
  writeFileAtomic(settingsFile(), JSON.stringify(publicBit, null, 2), SETTINGS_FILE_MODE)
  writeFileAtomic(secretsFile(), JSON.stringify(packed, null, 2), 0o600)
  try {
    chmodSync(secretsFile(), 0o600)
  } catch {
    // best-effort
  }
}

export function toPublicSettings(settings: AppSettings): PublicSettings {
  return {
    apiBaseUrl: settings.apiBaseUrl,
    model: settings.model,
    temperature: settings.temperature,
    localEnabled: settings.localEnabled,
    localBackend: settings.localBackend,
    localProfile: settings.localProfile,
    localBaseUrl: settings.localBaseUrl,
    localModel: settings.localModel,
    alwaysOnTop: settings.alwaysOnTop,
    clickThroughIdle: settings.clickThroughIdle,
    captionsEnabled: settings.captionsEnabled,
    chatterFrequency: settings.chatterFrequency,
    voiceOutEnabled: settings.voiceOutEnabled,
    cephalonVoiceEnabled: parseCephalonVoiceEnabled(settings.cephalonVoiceEnabled),
    cephalonVoiceIntensity: clampCephalonIntensity(settings.cephalonVoiceIntensity),
    voiceInEnabled: effectiveVoiceIn(settings.voiceInEnabled),
    voiceInWhisperModel: parseVoiceInWhisperModel(settings.voiceInWhisperModel),
    voiceInReleased: VOICE_IN_RELEASED,
    hasApiKey: settings.apiKey.trim().length > 0,
    agentToolsEnabled: settings.agentToolsEnabled === true,
    agentFileRoots: [...settings.agentFileRoots],
    // Empty while the character profile setting is at its defaults, so default output is unchanged.
    ...publicCharacterProfileSettings(settings),
    // Empty while the visualizer is off (the default).
    ...publicVizSettings(settings)
  }
}

export function loadMemory(): OperatorMemory {
  // Schema v2 upgrade (additive, pre-migration copy); corrupt files are still quarantined.
  // Never throws: a failed upgrade write puts memory in degraded (RAM-only) mode instead of aborting startup.
  return loadMemoryGuarded(memoryFile(), join(dir(), PRE_V2_BACKUP_NAME), memoryDiskState, (m) => console.error(m))
}

const memoryDiskState = newMemoryDiskState()

/** 'backup-failed' | 'write-failed' | 'load-failed' when memory is RAM-only this session, else null. */
export function memoryDegradedReason(): MemoryDegradedReason | null {
  return memoryDiskState.degraded
}

/** Files other than memory.json that are corrupt and could not be moved or copied aside (RAM-only this session). */
export type DegradedDataFile = 'history.json' | 'proposals.json' | 'tasks.json' | 'memory-vectors.json'

export function degradedDataFiles(): DegradedDataFile[] {
  const out: DegradedDataFile[] = []
  if (historyDegraded()) out.push('history.json')
  if (proposalsDegraded()) out.push('proposals.json')
  if (tasksDegraded) out.push('tasks.json')
  if (vectorCacheDegraded()) out.push('memory-vectors.json')
  return out
}

function vectorCacheFile(): string {
  return join(dir(), 'memory-vectors.json')
}

/** Off by default: no embedder is registered at runtime until the bundling decision (docs/memory-v2.md). */
let memoryEmbedder: { embedder: Embedder; sig: ModelSignature } | null = null

export function setMemoryEmbedder(next: { embedder: Embedder; sig: ModelSignature } | null): void {
  memoryEmbedder = next
}

/** Bring memory-vectors.json in line with the saved memory (embed new texts, prune removed ones). */
export async function refreshMemoryVectors(memory: OperatorMemory): Promise<void> {
  if (!memoryEmbedder) return
  const texts = itemsFromMemory(memory).map((i) => i.text)
  const { cache } = await syncVectorCache(loadVectorCache(vectorCacheFile()), texts, memoryEmbedder.embedder, memoryEmbedder.sig)
  saveVectorCache(vectorCacheFile(), cache)
}

export function saveMemory(memory: OperatorMemory): void {
  // Degraded (RAM-only) mode: never overwrite a memory.json that could not be upgraded safely.
  if (memoryDiskState.degraded) return
  writeFileAtomic(memoryFile(), serializeMemoryJson(memory), PRIVATE_FILE_MODE)
  if (memoryEmbedder) {
    refreshMemoryVectors(memory).catch((error: unknown) => {
      console.error('Ordis memory vector refresh missed:', error instanceof Error ? error.message : String(error))
    })
  }
}

function parseTaskDisk(raw: unknown): HabitatTask[] {
  if (Array.isArray(raw)) return normalizeTasks(raw)
  if (raw && typeof raw === 'object') {
    const rec = raw as { tasks?: unknown; timers?: unknown }
    if (Array.isArray(rec.tasks)) return normalizeTasks(rec.tasks)
    if (Array.isArray(rec.timers)) return normalizeTasks(rec.timers)
  }
  return []
}

let tasksDegraded = false

export function loadTasks(): HabitatTask[] {
  const { value: tasks, unpreserved } = readOrQuarantineChecked(
    tasksFile(),
    (raw) => parseTaskDisk(JSON.parse(raw) as unknown),
    []
  )
  // Corrupt and neither renamed nor copied aside: keep tasks RAM-only so the corrupt file survives.
  tasksDegraded = unpreserved
  if (unpreserved) {
    console.error(
      'Ordis tasks.json is corrupt and could not be moved or copied aside; tasks are in-memory only this session and tasks.json is left untouched'
    )
  }
  // tasks.json was 0644 before; tighten an existing file (and any corrupt sidecar) to 0600.
  ensurePrivateFileAndSidecars(tasksFile())
  return tasks
}

export function saveTasks(tasks: HabitatTask[]): void {
  if (tasksDegraded) return
  writeFileAtomic(tasksFile(), JSON.stringify(tasks, null, 2), PRIVATE_FILE_MODE)
}

export function loadHistory(): ChatMessage[] {
  return loadHistoryFile(historyFile())
}

export function saveHistory(history: readonly ChatMessage[]): void {
  saveHistoryFile(historyFile(), history)
}

export function clearHistory(): void {
  clearHistoryFile(historyFile())
}

export function loadProposals(): MemoryProposal[] {
  return loadProposalsFile(proposalsFile())
}

export function saveProposals(pending: readonly MemoryProposal[]): void {
  saveProposalsFile(proposalsFile(), pending)
}
