import { DEFAULT_VOICE_IN_WHISPER_MODEL, type VoiceInWhisperModel } from './voice/whisperModels'
export type { VoiceInWhisperModel } from './voice/whisperModels'
export { DEFAULT_VOICE_IN_WHISPER_MODEL, WHISPER_MODEL_IDS } from './voice/whisperModels'
import type { LocalBackend } from './llm/localEndpoint'
import type { LocalProfileId } from './llm/localProfiles'
import type { CharacterProfileSettings } from './personality/profiles'
import type { VizSettings } from './viz/settings'

export type CompanionStatus = 'idle' | 'listening' | 'thinking' | 'speaking'

export interface ChatMessage {
  id: string
  role: 'operator' | 'ordis' | 'system'
  content: string
  createdAt: number
  /**
   * True when the reply may carry shared-file contents (a local file tool ran that turn). Persisted in history.json;
   * such turns are replayed only to the local tier, never to Harbor (confinement audit S6, src/shared/llm/localOnly.ts).
   */
  localOnly?: boolean
  /**
   * XDE-19: the character profile active when an assistant reply was produced ('ordis', 'ship-cephalon', 'avatar',
   * 'moss-verdin'). Written only while character profiles are on; absent means the default Ordis. Lets the next turn
   * tell the model when the active persona changed mid-conversation.
   */
  persona?: string
}

export interface LlmSettings {
  apiBaseUrl: string
  apiKey: string
  model: string
  temperature: number
  /** G1: try a keyless loopback OpenAI-compatible server before Harbor. */
  localEnabled: boolean
  localBackend: LocalBackend
  /** RAM-tier model profile (G13); default is the 16 GB M1 profile. */
  localProfile: LocalProfileId
  /** Empty = backend default on 127.0.0.1. Non-loopback values are refused at call time. */
  localBaseUrl: string
  /** Overrides the profile's model; empty = profile model if the server lists it, else the server's first. */
  localModel: string
}

export interface OverlaySettings extends CharacterProfileSettings, VizSettings {
  alwaysOnTop: boolean
  clickThroughIdle: boolean
  captionsEnabled: boolean
  chatterFrequency: number
  voiceOutEnabled: boolean
  /** Cephalon voice effect: WebAudio warble on steward TTS. Default on. */
  cephalonVoiceEnabled: boolean
  /** 0..1 mix for the Cephalon warble. Default 0.5. */
  cephalonVoiceIntensity: number
  voiceInEnabled: boolean
  /** On-device whisper.cpp model id. Invalid disk values fall back to the default. */
  voiceInWhisperModel: VoiceInWhisperModel
  /** P1 (G2): let the model call read-only tools (list timers/reminders). Default off. */
  agentToolsEnabled: boolean
  /** P2 (G3): folders the file tools may read. Default none = no file tools. Set only via the main-process folder dialog. */
  agentFileRoots: string[]
  /** First-run setup notice (src/shared/setupNotice.ts) was seen. Persisted so it shows once. */
  setupNoticeShown: boolean
}

export interface AppSettings extends LlmSettings, OverlaySettings {}

export interface OperatorMemory {
  operatorName: string
  addressAs: string
  notes: string[]
  likes: string[]
  dislikes: string[]
  facts: Record<string, string>
  updatedAt: number
  /**
   * Schema v2 (additive): per-item metadata keyed by memoryItemKey() ("note:<text>", "like:<text>",
   * "dislike:<text>", "fact:<key>=<value>"). v1 files have none; old readers ignore it.
   */
  itemMeta?: Record<string, MemoryItemMeta>
  /**
   * Last deleted memory batch, and any foundry tasks cancelled through a forget phrase, kept so
   * the Operator can undo one forget. Additive; old readers ignore it. Only the most recent
   * forget is retained.
   */
  lastForgotten?: LastForgotten
}

export interface ForgottenMemoryItem {
  kind: 'like' | 'dislike' | 'note' | 'fact'
  text: string
  factKey?: string
  meta?: MemoryItemMeta
}

export interface ForgottenTask {
  id: string
  kind: 'timer' | 'reminder'
  dueAt: number
  prompt: string
  createdAt: number
  recurrence?: { cadence: 'daily' | 'weekdays'; hour: number; minute: number }
}

export interface LastForgotten {
  items: ForgottenMemoryItem[]
  /** Foundry tasks cancelled by a forget phrase; omitted for memory-only forgets. */
  tasks?: ForgottenTask[]
  forgottenAt: number
  utterance: string
}

export interface MemoryItemMeta {
  /** ms epoch when the item was saved. For items migrated from v1 this is an order-preserving estimate. */
  createdAt: number
  /** True when createdAt was estimated during the v1 -> v2 migration. */
  migrated?: boolean
}

export interface StreamChunk {
  type: 'token' | 'status' | 'done' | 'error'
  value: string
}

export const HARBOR_API_BASE_URL = 'https://api.x.ai/v1'
export const HARBOR_MODEL = 'grok-4.6'
export const OVERLAY_REASONING_EFFORT = 'low' as const

export const DEFAULT_SETTINGS: AppSettings = {
  apiBaseUrl: HARBOR_API_BASE_URL,
  apiKey: '',
  model: HARBOR_MODEL,
  temperature: 0.85,
  localEnabled: true,
  localBackend: 'llamacpp',
  localProfile: 'm1-16gb',
  localBaseUrl: '',
  localModel: '',
  alwaysOnTop: true,
  clickThroughIdle: true,
  captionsEnabled: true,
  chatterFrequency: 0,
  voiceOutEnabled: true,
  cephalonVoiceEnabled: true,
  cephalonVoiceIntensity: 0.5,
  voiceInEnabled: false,
  voiceInWhisperModel: DEFAULT_VOICE_IN_WHISPER_MODEL,
  agentToolsEnabled: false,
  agentFileRoots: [],
  setupNoticeShown: false
}

export const DEFAULT_MEMORY: OperatorMemory = {
  operatorName: 'Prince Thai',
  addressAs: 'Operator',
  notes: [],
  likes: [],
  dislikes: [],
  facts: {},
  updatedAt: 0
}

export const SIGNATURE_LINE =
  'I am Ordis, ship Cephalon. I serve the Operator. I make new memories.'

export const NORTH_STAR = SIGNATURE_LINE

/** Character profile keys (profiles.ts) are optional and present only when not at their defaults. */
export interface PublicSettings extends CharacterProfileSettings, VizSettings {
  apiBaseUrl: string
  model: string
  temperature: number
  localEnabled: boolean
  localBackend: LocalBackend
  localProfile: LocalProfileId
  localBaseUrl: string
  localModel: string
  alwaysOnTop: boolean
  clickThroughIdle: boolean
  captionsEnabled: boolean
  chatterFrequency: number
  voiceOutEnabled: boolean
  /** Cephalon voice effect: WebAudio warble on steward TTS. Default on. */
  cephalonVoiceEnabled: boolean
  /** 0..1 mix for the Cephalon warble. Default 0.5. */
  cephalonVoiceIntensity: number
  voiceInEnabled: boolean
  voiceInWhisperModel: VoiceInWhisperModel
  /** G6 release gate (src/shared/voice/policy.ts). False: voice-in UI stays hidden and locked. */
  voiceInReleased: boolean
  hasApiKey: boolean
  agentToolsEnabled: boolean
  agentFileRoots: string[]
}
