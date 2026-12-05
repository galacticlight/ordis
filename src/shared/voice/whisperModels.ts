/**
 * Allowed whisper.cpp models for G6 voice-in, plus published disk/memory figures.
 *
 * Disk: whisper.cpp models/README.md "Available models" table (ggml-org/whisper.cpp).
 * Memory: whisper.cpp README.md "Memory usage" table. That table lists size classes
 * (tiny, base, small, medium, large), not the .en or turbo filenames separately.
 * .en variants have the same published disk size as their multilingual twins, so the
 * matching size-class memory figure is used. large-v3-turbo has a published disk size
 * but no memory figure in that table (unverified).
 *
 * No URLs here: the voice-in privacy test forbids network strings in this directory.
 */
export const WHISPER_MODEL_IDS = ['tiny.en', 'base.en', 'small.en', 'medium.en', 'large-v3-turbo'] as const
export type VoiceInWhisperModel = (typeof WHISPER_MODEL_IDS)[number]

/**
 * Default is base.en: the smallest English model that kept command WER acceptable
 * on the box harness (synthetic fixtures; box-measured, non-M1). tiny.en is offered
 * as a lower-memory option but misheard "Mute yourself" / "Unmute" on that run.
 * Real M1 WER is still unmeasured. See docs/voice-in.md.
 */
export const DEFAULT_VOICE_IN_WHISPER_MODEL: VoiceInWhisperModel = 'base.en'

export interface WhisperModelInfo {
  id: VoiceInWhisperModel
  file: string
  /** Published ggml disk size. */
  disk: string
  /** Published working memory, or null when whisper.cpp does not publish one. */
  mem: string | null
  /** Size-class row in the Memory usage table, if this id is a variant of that row. */
  memRow: string | null
  note: string
}

export const WHISPER_MODEL_INFO: Record<VoiceInWhisperModel, WhisperModelInfo> = {
  'tiny.en': {
    id: 'tiny.en',
    file: 'ggml-tiny.en.bin',
    disk: '75 MiB',
    mem: '~273 MB',
    memRow: 'tiny',
    note: 'Smallest English model. Lower memory (~273 MB) on a 16 GB M1, but misheard mute/unmute on the box harness.'
  },
  'base.en': {
    id: 'base.en',
    file: 'ggml-base.en.bin',
    disk: '142 MiB',
    mem: '~388 MB',
    memRow: 'base',
    note: 'Default: smallest English model with acceptable command WER on the box harness. ~388 MB working memory.'
  },
  'small.en': {
    id: 'small.en',
    file: 'ggml-small.en.bin',
    disk: '466 MiB',
    mem: '~852 MB',
    memRow: 'small',
    note: 'Better accuracy, about 0.85 GB working memory — tight next to a local LLM on 16 GB.'
  },
  'medium.en': {
    id: 'medium.en',
    file: 'ggml-medium.en.bin',
    disk: '1.5 GiB',
    mem: '~2.1 GB',
    memRow: 'medium',
    note: 'Heavy on a 16 GB M1 shared with a local LLM; comfortable on a 64 GB machine.'
  },
  'large-v3-turbo': {
    id: 'large-v3-turbo',
    file: 'ggml-large-v3-turbo.bin',
    disk: '1.5 GiB',
    mem: null,
    memRow: null,
    note: 'Larger option for a 64 GB M5 Pro: same published disk as medium, faster than large-v3 (2.9 GiB disk, ~3.9 GB mem). Working memory is not in the Memory usage table.'
  }
}

export function isVoiceInWhisperModel(value: unknown): value is VoiceInWhisperModel {
  return typeof value === 'string' && (WHISPER_MODEL_IDS as readonly string[]).includes(value)
}

export function parseVoiceInWhisperModel(
  value: unknown,
  fallback: VoiceInWhisperModel = DEFAULT_VOICE_IN_WHISPER_MODEL
): VoiceInWhisperModel {
  return isVoiceInWhisperModel(value) ? value : fallback
}

export function whisperModelFile(id: VoiceInWhisperModel): string {
  return WHISPER_MODEL_INFO[id].file
}
