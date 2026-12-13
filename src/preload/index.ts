import { contextBridge, ipcRenderer } from 'electron'
import type { PublicSettings, StreamChunk } from '../shared/types'
import type { MemoryProposal } from '../shared/memory/proposals'
import type { ConfirmPrompt } from '../shared/agent/confirmBroker'

export interface OrdisBridge {
  getSettings: () => Promise<PublicSettings>
  saveSettings: (patch: Partial<PublicSettings> & { apiKey?: string; clearApiKey?: boolean }) => Promise<PublicSettings>
  testConnection: () => Promise<{ ok: boolean; error?: string }>
  clearHistory: () => Promise<{ ok: boolean }>
  memoryStatus: () => Promise<{ degraded: string | null; files: string[] }>
  listProposals: () => Promise<MemoryProposal[]>
  confirmProposal: (id: string) => Promise<MemoryProposal[]>
  rejectProposal: (id: string) => Promise<MemoryProposal[]>
  sendChat: (text: string) => Promise<void>
  setInteractive: (next: boolean) => Promise<void>
  setHitHover: (over: boolean) => Promise<void>
  openSettings: () => Promise<void>
  ready: () => Promise<void>
  quit: () => Promise<void>
  onChunk: (cb: (chunk: StreamChunk) => void) => () => void
  onStatus: (cb: (status: string) => void) => () => void
  onGreeting: (cb: (text: string) => void) => () => void
  onInteractive: (cb: (next: boolean) => void) => () => void
  onCaptions: (cb: (enabled: boolean) => void) => () => void
  onSettings: (cb: (settings: PublicSettings) => void) => () => void
  /** G2 confirm prompt: a pending request, or null to clear it. */
  onConfirm: (cb: (prompt: ConfirmPrompt | null) => void) => () => void
  /** Opens the folder dialog in main (Settings window only) and returns the updated settings. */
  addAgentRoot: () => Promise<PublicSettings>
  /** Removes an already-shared folder (exact match only). */
  removeAgentRoot: (root: string) => Promise<PublicSettings>
  /** Answer the pending prompt. Main ignores any id it did not issue. */
  respondConfirm: (confirmId: string, approved: boolean) => Promise<void>
  onVoice: (cb: (payload: { sampleRate: number; pcm: Uint8Array; speakers?: boolean }) => void) => () => void
  onVoiceStop: (cb: () => void) => () => void
  /** G6 push-to-talk. Main refuses all of these unless voice-in is released and enabled. */
  pttStart: () => Promise<boolean>
  pttChunk: (pcm16k: Float32Array) => void
  pttEnd: () => Promise<void>
  pttCancel: () => Promise<void>
  onHeard: (cb: (text: string) => void) => () => void
}

function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_event: unknown, payload: T) => cb(payload)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

const bridge: OrdisBridge = {
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (patch) => ipcRenderer.invoke('settings:save', patch),
  testConnection: () => ipcRenderer.invoke('settings:test'),
  clearHistory: () => ipcRenderer.invoke('history:clear'),
  memoryStatus: () => ipcRenderer.invoke('memory:status'),
  listProposals: () => ipcRenderer.invoke('proposals:list'),
  confirmProposal: (id) => ipcRenderer.invoke('proposals:confirm', id),
  rejectProposal: (id) => ipcRenderer.invoke('proposals:reject', id),
  sendChat: (text) => ipcRenderer.invoke('chat:send', text),
  setInteractive: (next) => ipcRenderer.invoke('overlay:set-interactive', next),
  setHitHover: (over) => ipcRenderer.invoke('overlay:hit-hover', over),
  openSettings: () => ipcRenderer.invoke('overlay:open-settings'),
  ready: () => ipcRenderer.invoke('overlay:ready'),
  quit: () => ipcRenderer.invoke('app:quit'),
  onChunk: (cb) => subscribe('ordis:chunk', cb),
  onStatus: (cb) => subscribe('ordis:status', cb),
  onGreeting: (cb) => subscribe('ordis:greeting', cb),
  onInteractive: (cb) => subscribe('ordis:interactive', cb),
  onCaptions: (cb) => subscribe('ordis:captions', cb),
  onSettings: (cb) => subscribe('ordis:settings', cb),
  onConfirm: (cb) => subscribe('ordis:confirm', cb),
  addAgentRoot: () => ipcRenderer.invoke('agent:add-root'),
  removeAgentRoot: (root) => ipcRenderer.invoke('agent:remove-root', root),
  respondConfirm: (confirmId, approved) => ipcRenderer.invoke('agent:confirm', confirmId, approved === true),
  onVoice: (cb) => subscribe('ordis:voice', cb),
  onVoiceStop: (cb) => subscribe('ordis:voice-stop', cb),
  pttStart: () => ipcRenderer.invoke('voice:ptt-start'),
  pttChunk: (pcm16k) => ipcRenderer.send('voice:ptt-chunk', pcm16k),
  pttEnd: () => ipcRenderer.invoke('voice:ptt-end'),
  pttCancel: () => ipcRenderer.invoke('voice:ptt-cancel'),
  onHeard: (cb) => subscribe('ordis:heard', cb)
}

contextBridge.exposeInMainWorld('ordis', bridge)
