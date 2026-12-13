/**
 * Safety-relevant speech: habitat confirmations, timers, reminders, errors, and offline honesty.
 * It never receives a theatrical slip (traps.ts rejects a slip here at runtime) and never receives
 * the slip flutter (cephalonVoice.ts). Pure: no I/O, no Web Audio, no network.
 */
export function isSafetySpeech(text: string): boolean {
  return (
    /\b(forget(?:ting)?|delete|deleted|timer|reminder|cancelled|postponed|rescheduled|snooze)\b/i.test(text) ||
    /\b(erasing|erased|removing|removed)\b/i.test(text) ||
    /\b(offline|errors?)\b/i.test(text) ||
    /\b(cannot reach|can't reach|unable to reach)\b/i.test(text) ||
    /\b(can't answer that|cannot answer that|live link failed|there is no pending)\b/i.test(text) ||
    /\b(muted, operator|voice restored|shall ordis cancel|keep it|kept, operator)\b/i.test(text) ||
    /Ordis will chime/i.test(text) ||
    /matching habitat note/i.test(text)
  )
}
