/**
 * Keep the overlay caption pinned to the newest text while a reply streams, unless the
 * Operator has scrolled up to read earlier lines. Pure scroll-box math; no DOM globals.
 *
 * Layout: the caption may grow to CAPTION_MAX_HEIGHT_PX (6 lines at 22px) and then scroll.
 * That budget, plus caption padding/margin and the chat row, stays well under the 640px overlay.
 */
export type ScrollBox = {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
}

export const CAPTION_LINE_HEIGHT_PX = 22
export const CAPTION_MAX_LINES = 6
export const CAPTION_MAX_HEIGHT_PX = CAPTION_LINE_HEIGHT_PX * CAPTION_MAX_LINES
export const OVERLAY_HEIGHT_PX = 640
/** Vertical space used by caption padding (6px*2), caption margin-bottom (16px), chat min-height and margin. */
export const CAPTION_CHAT_CHROME_PX = 12 + 16 + 52 + 14
/** Within this many pixels of the bottom counts as "at the bottom". */
export const CAPTION_PIN_THRESHOLD_PX = 8

export function isCaptionPinnedToBottom(box: ScrollBox, threshold = CAPTION_PIN_THRESHOLD_PX): boolean {
  return box.scrollHeight - box.clientHeight - box.scrollTop <= threshold
}

export function pinCaptionToBottom(box: ScrollBox): void {
  box.scrollTop = Math.max(0, box.scrollHeight - box.clientHeight)
}

export class CaptionFollow {
  private pinned = true

  get isPinned(): boolean {
    return this.pinned
  }

  reset(): void {
    this.pinned = true
  }

  /** Operator scroll: pause follow when they leave the bottom; resume when they return to it. */
  onScroll(box: ScrollBox): void {
    this.pinned = isCaptionPinnedToBottom(box)
  }

  /**
   * After the caption text is written. Streaming extensions keep the current pin.
   * A replacement (new turn, confirm prompt, heard line) re-pins to the newest text.
   */
  afterText(box: ScrollBox, previous: string, next: string): void {
    if (!previous || !next.startsWith(previous)) this.pinned = true
    if (this.pinned) pinCaptionToBottom(box)
  }
}
