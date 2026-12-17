// Ordis Moss Verdin persona: pure motion functions (no DOM, no GL). Ported to TypeScript from
// the Moss Verdin persona prototype's src/motion.mjs (not in this repo; logic unchanged).
// Everything is a deterministic function of time so stills can be reproduced with ?test=1&t=<s>.

export const TAU = Math.PI * 2;
export const smooth = (x: number): number => { x = Math.min(1, Math.max(0, x)); return x * x * (3 - 2 * x); };
export function hash1(n: number): number { const s = Math.sin(n * 127.1 + 311.7) * 43758.5453; return s - Math.floor(s); }

// Synthetic speech-cadence envelope (standalone mode only; in the app the voice RMS drives it via setVoiceAmp).
// Same envelope as the Avatar prototype: phrases of 2.8 s speech + 0.7 s pause; syllables at 4.2-4.8 Hz.
export const SPEECH = { phrase: 3.5, voiced: 2.8 };
export function speechEnv(t: number): number {
  const pi = Math.floor(t / SPEECH.phrase), ph = t - pi * SPEECH.phrase;
  const gate = smooth(ph / 0.15) * (1 - smooth((ph - 2.55) / 0.3));
  if (gate <= 0) return 0;
  const rate = 4.2 + 0.6 * hash1(pi + 0.5);
  const s = ph * rate, si = Math.floor(s), f = s - si;
  const stress = 0.5 + 0.5 * hash1(si * 1.7 + pi * 31.3);
  const shape = Math.pow(Math.sin(Math.PI * f), 1.4);
  const contour = 0.82 + 0.18 * Math.sin((ph / SPEECH.voiced) * Math.PI);
  return Math.min(1, gate * contour * (0.25 + 0.75 * stress) * (0.35 + 0.65 * shape));
}

// Act (tool execution / completed work):
//  - bloomProgress: a cascade front (0..1 of normalised branch path length, root -> tips) opens blossoms in order
//    over ACT.cascade seconds; each blossom flashes as it opens, then holds a soft glow.
//  - completionWave: after the cascade, a soft "another process completed" wave re-runs root -> tips every ACT.wave s.
//  - sapFront: a luminous sap pulse that travels up the bark every ACT.sap s (drawn in the bark shader).
export const ACT = { cascade: 2.6, wave: 3.2, sap: 1.6 };
export function bloomProgress(ta: number): number { return ta <= 0 ? 0 : Math.min(1.25, (ta / ACT.cascade) * 1.1); }
export function completionWave(ta: number): number {
  if (ta < ACT.cascade) return -1;
  return (((ta - ACT.cascade) % ACT.wave) / ACT.wave) * 1.4 - 0.2;
}
export function sapFront(ta: number): number { return ta <= 0 ? -1 : ((ta % ACT.sap) / ACT.sap) * 1.3 - 0.15; }
