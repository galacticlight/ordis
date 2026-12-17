/**
 * Sender validation for ipcMain handlers. Same rule as `fromOverlay` on main (PR #3,
 * origin/main src/main/index.ts: `Boolean(overlay && !overlay.isDestroyed() && sender === overlay.webContents)`):
 * the call is trusted only when it comes from the exact WebContents of the window that is meant to use the channel.
 */
export interface SenderWindow {
  isDestroyed(): boolean
  webContents: unknown
}

export function isSenderWindow(sender: unknown, win: SenderWindow | null | undefined): boolean {
  return Boolean(win && !win.isDestroyed() && sender === win.webContents)
}

/** The parts of an Electron IpcMainEvent / IpcMainInvokeEvent this module reads. */
export interface SenderEvent {
  sender: unknown
  /** Electron: the frame that sent the message, null if it navigated away or was destroyed. */
  senderFrame?: { parent: unknown } | null
}

/**
 * `isSenderWindow` plus a frame check: the message must come from the window's top-level frame. A sub-frame
 * (an iframe that somehow got loaded) or a gone frame (null) is refused. An event with no `senderFrame`
 * property at all is refused too (fail closed; PR #20 QA N-2): Electron declares the property on every IpcMainEvent and
 * IpcMainInvokeEvent, so only a hand-made fake lacks it, and fakes must now pass `senderFrame: { parent: null }`.
 */
export function isTrustedEvent(event: SenderEvent, win: SenderWindow | null | undefined): boolean {
  if (!isSenderWindow(event.sender, win)) return false
  if (!('senderFrame' in event)) return false
  try {
    const frame = event.senderFrame
    return Boolean(frame) && frame!.parent === null
  } catch {
    return false
  }
}

export type OrdisWindowRole = 'overlay' | 'settings'

/**
 * Which window may call each of the 9 channels that had no sender check (confinement audit 1.3, channels
 * 1, 2, 8, 12-17). Derived from the renderer callers: overlay.ts uses getSettings, sendChat, setInteractive,
 * setHitHover, openSettings, ready; settings.ts uses getSettings, saveSettings, testConnection. No renderer calls
 * quit today; it stays callable from either Ordis window, never from anything else.
 */
export const IPC_SENDER_POLICY = {
  'settings:get': ['overlay', 'settings'],
  'settings:save': ['settings'],
  'settings:test': ['settings'],
  'chat:send': ['overlay'],
  'overlay:set-interactive': ['overlay'],
  'overlay:hit-hover': ['overlay'],
  'overlay:open-settings': ['overlay'],
  'overlay:ready': ['overlay'],
  'app:quit': ['overlay', 'settings']
} as const satisfies Record<string, readonly OrdisWindowRole[]>

export type GuardedChannel = keyof typeof IPC_SENDER_POLICY

export type OrdisWindows = Partial<Record<OrdisWindowRole, SenderWindow | null | undefined>>

/** True when the event comes from the top-level frame of a window the channel's policy allows. Unknown channel = false. */
export function isAllowedSender(channel: string, event: SenderEvent, windows: OrdisWindows): boolean {
  // Own keys only: 'constructor', 'toString' or '__proto__' must be an unknown channel, not an inherited function.
  if (!Object.prototype.hasOwnProperty.call(IPC_SENDER_POLICY, channel)) return false
  const roles = (IPC_SENDER_POLICY as Record<string, readonly OrdisWindowRole[]>)[channel]
  return roles.some((role) => isTrustedEvent(event, windows[role]))
}

export class IpcSenderRejected extends Error {
  constructor(channel: string) {
    super(`Ordis refused ${channel}: not sent by an Ordis window.`)
    this.name = 'IpcSenderRejected'
  }
}
