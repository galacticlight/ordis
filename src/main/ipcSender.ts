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
