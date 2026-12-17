// Ordis Avatar persona: pure motion functions (no DOM, no GL). Ported to TypeScript from
// the Avatar persona prototype's src/motion.mjs (not in this repo; logic unchanged).
// Everything is a deterministic function of time so stills can be reproduced with ?test=1&t=<s>.

export const TAU = Math.PI * 2;
export const smooth = (x: number): number => { x = Math.min(1, Math.max(0, x)); return x * x * (3 - 2 * x); };
export function hash1(n: number): number { const s = Math.sin(n * 127.1 + 311.7) * 43758.5453; return s - Math.floor(s); }

// Synthetic speech-cadence envelope (standalone mode only; in the app the voice RMS drives it).
// Phrases of 2.8 s speech + 0.7 s pause; syllables at 4.2-4.8 Hz with per-syllable stress.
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

// Act (tool execution): scan pulses spawned on a fixed 0.9 s beat from the core, travelling outward.
// Returns 3 slots { r, i } (radius in form units, intensity 0..1). The shader quantises r into steps.
export const ACT = { period: 0.9, speed: 1.5, reach: 1.75, lockStep: 0.3, lockSteps: 3 };
export function actPulses(ta: number): Array<{ r: number; i: number }> {
  const out: Array<{ r: number; i: number }> = [];
  for (let j = 0; j < 3; j++) {
    const born = ta - j * ACT.period;
    if (ta < 0 || born < 0) { out.push({ r: 0, i: 0 }); continue; }
    const age = (ta % ACT.period) + j * ACT.period;
    const r = age * ACT.speed;
    const i = Math.pow(Math.max(0, 1 - r / ACT.reach), 1.5);
    out.push({ r, i });
  }
  return out;
}
// Act lock-in: on entering act the skirt plates turn 120 deg in three crisp 40 deg detents, then hold.
// (The skirt is 3-fold symmetric, so 120 deg returns to the rest pose.)
export function lockIn(ta: number): number {
  if (ta <= 0) return 0;
  const step = TAU / 9, n = ACT.lockSteps * ACT.lockStep;
  if (ta >= n) return 0;
  const k = Math.floor(ta / ACT.lockStep), f = (ta - k * ACT.lockStep) / ACT.lockStep;
  const e = smooth(Math.min(1, f / 0.55));
  return (k + e * e) * step;
}
// Act beat: 1 just after each pulse leaves the core, decaying (drives seam flare + plate detent).
export function actBeat(ta: number): number {
  if (ta < 0) return 0;
  const a = ta % ACT.period;
  return Math.exp(-a * 7);
}
