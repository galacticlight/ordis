import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  CAPTION_CHAT_CHROME_PX,
  CAPTION_LINE_HEIGHT_PX,
  CAPTION_MAX_HEIGHT_PX,
  CAPTION_MAX_LINES,
  CaptionFollow,
  OVERLAY_HEIGHT_PX,
  isCaptionPinnedToBottom,
  pinCaptionToBottom
} from '../src/renderer/src/captionFollow'
import { OFFLINE_UNANSWERED_LINKED, OFFLINE_UNANSWERED_UNLINKED } from '@shared/personality/fallbacks'

const root = process.cwd()

function box(scrollTop: number, scrollHeight: number, clientHeight: number): {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
} {
  return { scrollTop, scrollHeight, clientHeight }
}

describe('caption follow', () => {
  it('pins to the newest text while a reply grows', () => {
    const el = box(0, 22, CAPTION_MAX_HEIGHT_PX)
    const follow = new CaptionFollow()
    follow.afterText(el, '', 'Operator, ')
    expect(follow.isPinned).toBe(true)
    expect(el.scrollTop).toBe(0)
    // The caption fills and then exceeds the max height, as a streamed reply does.
    el.scrollHeight = 220
    follow.afterText(el, 'Operator, ', 'Operator, the rest of a long spoken reply continues here.')
    expect(follow.isPinned).toBe(true)
    expect(el.scrollTop).toBe(220 - CAPTION_MAX_HEIGHT_PX)
    expect(isCaptionPinnedToBottom(el)).toBe(true)
  })

  it('pauses pinning after a manual scroll up, and does not jump on later text', () => {
    const el = box(0, 220, CAPTION_MAX_HEIGHT_PX)
    const follow = new CaptionFollow()
    follow.afterText(el, '', 'abcdefghij')
    expect(el.scrollTop).toBe(220 - CAPTION_MAX_HEIGHT_PX)
    // Operator scrolls up to reread earlier lines.
    el.scrollTop = 20
    follow.onScroll(el)
    expect(follow.isPinned).toBe(false)
    const held = el.scrollTop
    follow.afterText(el, 'abcdefghij', 'abcdefghijklmnop')
    expect(follow.isPinned).toBe(false)
    expect(el.scrollTop).toBe(held)
  })

  it('resumes pinning when the Operator scrolls back to the bottom', () => {
    const el = box(20, 220, CAPTION_MAX_HEIGHT_PX)
    const follow = new CaptionFollow()
    follow.onScroll(el)
    expect(follow.isPinned).toBe(false)
    el.scrollTop = 220 - CAPTION_MAX_HEIGHT_PX
    follow.onScroll(el)
    expect(follow.isPinned).toBe(true)
    el.scrollHeight = 280
    follow.afterText(el, 'already showing', 'already showing more')
    expect(el.scrollTop).toBe(280 - CAPTION_MAX_HEIGHT_PX)
  })

  it('re-pins on a new message even if the previous one was paused', () => {
    const el = box(10, 220, CAPTION_MAX_HEIGHT_PX)
    const follow = new CaptionFollow()
    follow.onScroll(el)
    expect(follow.isPinned).toBe(false)
    el.scrollHeight = 44
    follow.afterText(el, 'the previous reply', '…')
    expect(follow.isPinned).toBe(true)
    expect(el.scrollTop).toBe(0)
  })

  it('pinCaptionToBottom is a no-op when the text still fits', () => {
    const el = box(0, 40, CAPTION_MAX_HEIGHT_PX)
    pinCaptionToBottom(el)
    expect(el.scrollTop).toBe(0)
  })
})

describe('caption layout: 640px overlay and the HTTP 401 clipping nit', () => {
  const css = readFileSync(join(root, 'src/renderer/src/overlay.css'), 'utf8')
  const captionBlock = css.match(/\.caption \{[\s\S]*?\n\}/)?.[0] ?? ''
  const overlay = readFileSync(join(root, 'src/renderer/src/overlay.ts'), 'utf8')

  it('grows to 6 lines, then scrolls, and still leaves the cube most of the 640px overlay', () => {
    expect(captionBlock).toContain(`max-height: ${CAPTION_MAX_HEIGHT_PX}px`)
    expect(captionBlock).toContain('overflow-y: auto')
    expect(captionBlock).not.toContain('overflow: hidden')
    expect(captionBlock).not.toContain('3.6em')
    expect(CAPTION_MAX_LINES * CAPTION_LINE_HEIGHT_PX).toBe(CAPTION_MAX_HEIGHT_PX)
    const used = CAPTION_MAX_HEIGHT_PX + CAPTION_CHAT_CHROME_PX
    expect(used).toBeLessThanOrEqual(230)
    expect(OVERLAY_HEIGHT_PX - used).toBeGreaterThanOrEqual(400)
    expect(overlay).toContain('captionFollow.afterText')
    expect(overlay).toContain("caption.addEventListener('scroll'")
  })

  it("shows the 'live link failed (HTTP 401)' prefix plus the honest line without clipping (QA PR #10 N8)", () => {
    // Finding: /workspace/ordis-qa/RESULTS-merge-gate-pr10.md, sections C (N2) and H (N8).
    // Repro: "Operator, the live link failed (HTTP 401)." + OFFLINE_UNANSWERED_* wrapped to 3 lines
    // and was clipped at 2.45 visible lines in the old 280px / 3.6em / overflow:hidden caption
    // (Linux Chrome measure; M1 font unverified). src/main/index.ts speakCanned builds that string.
    const prefix = 'Operator, the live link failed (HTTP 401). '
    const unlinked = prefix + OFFLINE_UNANSWERED_UNLINKED
    const linked = prefix + OFFLINE_UNANSWERED_LINKED
    expect(unlinked).toContain('HTTP 401')
    expect(linked).toContain('HTTP 401')
    // The old 3.6em cap was 2.45 lines (54px / 22px). Four visible lines already cover the 3-line wrap;
    // the caption now shows six and can scroll for longer replies.
    expect(CAPTION_MAX_HEIGHT_PX).toBeGreaterThanOrEqual(CAPTION_LINE_HEIGHT_PX * 4)
    expect(captionBlock).toContain('overflow-y: auto')
  })
})
