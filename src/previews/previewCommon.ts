/**
 * Shared boot for the standalone offline persona previews (avatar-preview.html, moss-verdin-preview.html).
 * Constructs the REAL ported form class on a full-window canvas. Preview-only URL params:
 *   state=idle|speak|act, tier=low|std|high (&auto=1 = governor ceiling), alpha=1 (transparent),
 *   test=1&t=<s> (pinned clock), hook=1 (window.__ordisPersonaPreview diagnostics). Keys 1 / 2 / 3 = idle / speak / act.
 * ?tier=X locks X; ?tier=X&auto=1 makes X a ceiling; no tier = ceiling low, governor may step down to floor.
 */
import { parsePreviewParams, type FormState } from '../renderer/src/avatar/personaForms/formGovernor'
import type { PersonaFormOptions } from '../renderer/src/avatar/personaForms/formCommon'

export interface PreviewForm {
  setState(state: FormState): FormState
  getState(): FormState
  getMetrics(): Record<string, unknown>
  setVoiceAmp(rms: number): number | void
}

export type PreviewFactory = (canvas: HTMLCanvasElement, opts: PersonaFormOptions) => PreviewForm

export function bootPreview(create: PreviewFactory): void {
  const P = parsePreviewParams(location.search, 'low')
  const canvas = document.getElementById('c') as HTMLCanvasElement | null
  if (!canvas) return
  if (P.alpha) document.body.classList.add('alpha')
  const form = create(canvas, {
    tier: P.ceiling,
    locked: P.locked,
    alpha: P.alpha,
    state: P.state,
    freeze: P.freeze,
    preserveDrawingBuffer: P.test,
    autoResize: true
  })
  window.addEventListener('keydown', (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return
    const map: Record<string, FormState> = { Digit1: 'idle', Digit2: 'speak', Digit3: 'act', Numpad1: 'idle', Numpad2: 'speak', Numpad3: 'act' }
    const s = map[e.code]
    if (s) form.setState(s)
  })
  const q = new URLSearchParams(location.search)
  if (q.get('hook') === '1' || P.test) {
(window as unknown as Record<string, unknown>).__ordisPersonaPreview = {
      setState: (s: FormState) => form.setState(s),
      getState: () => form.getState(),
      getMetrics: () => form.getMetrics(),
      setVoiceAmp: (rms: number) => form.setVoiceAmp(rms)
    }
  }
}
