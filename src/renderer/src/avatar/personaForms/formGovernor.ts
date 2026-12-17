// Persona replacement forms (Avatar, Moss Verdin): tier tables + adaptive frame-time governor.
// Ported to TypeScript from the standalone prototypes (logic unchanged):
//   /workspace/ordis-avatar-persona/src/governor.mjs and /workspace/ordis-mossverdin-persona/src/governor.mjs
// The governor logic is identical in both prototypes; only the tier tables differ, so one governor is shared.
// Pure module (no DOM, no GL): unit-tested in tests/personaForms.test.ts.

export type TierName = 'floor' | 'low' | 'std' | 'high'
export type UserTier = 'low' | 'std' | 'high'
export type FormState = 'idle' | 'speak' | 'act'

export interface TierBase {
  name: TierName
  scale: number
  maxPR: number
  fps: number
  quality: number
}
/** Avatar: steps = raymarch iterations; quality 0..2 gates AO taps, orbit shards, glow, extra env lobes. */
export interface AvatarTier extends TierBase {
  steps: number
}
/** Moss Verdin: instance caps (canopy leaves, falling leaves, act blossoms, act pollen motes). */
export interface MossTier extends TierBase {
  canopy: number
  falling: number
  blooms: number
  motes: number
}

// Tier ladder, lowest first. "floor" is not user-selectable: the governor's last resort.
// pixelRatio = min(devicePixelRatio * scale, maxPR)
export const AVATAR_TIERS: Record<TierName, AvatarTier> = {
  floor: { name: 'floor', scale: 0.35, maxPR: 0.6, fps: 15, steps: 40, quality: 0 },
  low: { name: 'low', scale: 0.5, maxPR: 1.0, fps: 30, steps: 56, quality: 0 },
  std: { name: 'std', scale: 0.85, maxPR: 1.5, fps: 60, steps: 80, quality: 1 },
  high: { name: 'high', scale: 1.0, maxPR: 2.0, fps: 60, steps: 110, quality: 2 }
}
export const MOSS_TIERS: Record<TierName, MossTier> = {
  floor: { name: 'floor', scale: 0.35, maxPR: 0.6, fps: 15, canopy: 900, falling: 16, blooms: 24, motes: 24, quality: 0 },
  low: { name: 'low', scale: 0.5, maxPR: 1.0, fps: 30, canopy: 1500, falling: 36, blooms: 40, motes: 60, quality: 0 },
  std: { name: 'std', scale: 0.85, maxPR: 1.5, fps: 60, canopy: 2700, falling: 80, blooms: 64, motes: 140, quality: 1 },
  high: { name: 'high', scale: 1.0, maxPR: 2.0, fps: 60, canopy: 4200, falling: 140, blooms: 96, motes: 240, quality: 2 }
}
export const MOSS_CAPS_MAX = { canopy: 4200, falling: 140, blooms: 96, motes: 240 } as const
export const LADDER: readonly TierName[] = ['floor', 'low', 'std', 'high']
export const USER_TIERS: readonly UserTier[] = ['low', 'std', 'high']
export const FORM_STATES: readonly FormState[] = ['idle', 'speak', 'act']
export const REDUCED_MOTION = { fpsCap: 15, timeScale: 0.2 } as const

export interface GovernorOptions {
  ceiling?: TierName
  locked?: boolean
  now?: number
}

export interface GovernorChange {
  at: number
  from: TierName
  to: TierName
  why: string
}

export interface GovernorState {
  tier: TierName
  userCeiling: TierName
  batteryCeiling: TierName | null
  locked: boolean
  emaDt: number | null
  emaWork: number | null
  overSince: number | null
  okSince: number | null
  lastChange: number
  lastDown: number
  lastUp: number
  warmUntil: number
  backoff: number
  changes: GovernorChange[]
  state: string
}

export interface Governor {
  readonly state: GovernorState
  readonly tier: TierName
  budgetMs(): number
  resume(now: number): void
  setBatteryCeiling(tier: TierName | null, now: number): boolean
  onFrame(dt: number, work: number, now: number, budgetMs?: number): boolean
}

/** Preview-only URL parameters (the app build never parses the URL). */
export interface PreviewParams {
  forced: UserTier | null
  locked: boolean
  ceiling: TierName
  state: FormState
  invalidState: string | null
  debug: boolean
  test: boolean
  alpha: boolean
  freeze: number | null
  invalidTier: string | null
}

export function parsePreviewParams(search: string, defaultTier: UserTier = 'low'): PreviewParams {
  const q = new URLSearchParams(search || '')
  const tierQ = (q.get('tier') || '').toLowerCase()
  const forced = (USER_TIERS as readonly string[]).includes(tierQ) ? (tierQ as UserTier) : null
  const auto = q.get('auto') === '1'
  const stateQ = (q.get('state') || '').toLowerCase()
  const validState = (FORM_STATES as readonly string[]).includes(stateQ)
  return {
    forced,
    // ?tier=X locks X. ?tier=X&auto=1 starts at X and lets the governor step down / back up to X.
    locked: !!forced && !auto,
    ceiling: forced || defaultTier,
    state: validState ? (stateQ as FormState) : 'idle',
    invalidState: stateQ && !validState ? stateQ : null,
    debug: q.get('debug') === '1',
    test: q.get('test') === '1',
    alpha: q.get('alpha') === '1',
    freeze: q.get('test') === '1' && q.has('t') ? Math.max(0, +(q.get('t') || 0) || 0) : null,
    invalidTier: tierQ && !forced ? tierQ : null
  }
}

export const GOV = {
  alpha: 0.08,            // EMA weight per rendered frame
  warmupMs: 1500,         // ignore samples after start / resume / tier change (shader compile)
  overDtRatio: 1.30,      // overload if EMA inter-frame time > 1.30 x frame budget
  overWorkRatio: 0.75,    // ... or EMA JS render time > 0.75 x frame budget
  overSustainMs: 2500,    // overload must persist this long before stepping down
  cooldownMs: 5000,       // minimum time between any two tier changes
  okDtRatio: 1.08,        // headroom: EMA dt within 8% of budget ...
  okWorkRatio: 0.35,      // ... and EMA work under 35% of budget
  recoverSustainMs: 30000,// headroom must persist this long before stepping back up
  recoverAfterDownMs: 60000, // and at least this long since the last step down
  failWindowMs: 20000,    // a step down within this window after a step up = failed recovery
  maxBackoff: 16          // recovery wait doubles per failed recovery, up to 16x (8 min)
};

export function pixelRatioFor(tier: TierName, dpr: number, tiers: Record<TierName, { scale: number; maxPR: number }> = AVATAR_TIERS): number {
  const t = tiers[tier];
  return Math.max(0.25, Math.min((dpr || 1) * t.scale, t.maxPR));
}

const idx = (t: TierName): number => LADDER.indexOf(t);

export function createGovernor(opts: GovernorOptions = {}, tiers: Record<TierName, TierBase> = AVATAR_TIERS): Governor {
  const o = Object.assign({ ceiling: 'low' as TierName, locked: false, now: 0 }, opts);
  const s = {
    tier: o.ceiling as TierName,
    userCeiling: o.ceiling as TierName,
    batteryCeiling: null as TierName | null,
    locked: o.locked,
    emaDt: null as number | null, emaWork: null as number | null,
    overSince: null as number | null, okSince: null as number | null,
    lastChange: o.now, lastDown: -Infinity, lastUp: -Infinity,
    warmUntil: o.now + GOV.warmupMs,
    backoff: 1, changes: [] as GovernorChange[], state: 'warmup'
  };

  function ceiling(): TierName {
    let c = s.userCeiling;
    if (s.batteryCeiling && idx(s.batteryCeiling) < idx(c)) c = s.batteryCeiling;
    return c;
  }
  function set(tier: TierName, now: number, why: string): boolean {
    if (tier === s.tier) return false;
    const down = idx(tier) < idx(s.tier);
    if (down && now - s.lastUp < GOV.failWindowMs && why === 'overload') s.backoff = Math.min(GOV.maxBackoff, s.backoff * 2);
    if (down) s.lastDown = now; else s.lastUp = now;
    s.changes.push({ at: Math.round(now), from: s.tier, to: tier, why });
    if (s.changes.length > 20) s.changes.shift();
    s.tier = tier; s.lastChange = now;
    s.emaDt = null; s.emaWork = null; s.overSince = null; s.okSince = null;
    s.warmUntil = now + GOV.warmupMs;
    return true;
  }

  return {
    get state() { return s; },
    get tier() { return s.tier; },
    budgetMs() { return 1000 / tiers[s.tier].fps; },
    resume(now: number) { s.emaDt = null; s.emaWork = null; s.overSince = null; s.okSince = null; s.warmUntil = now + GOV.warmupMs; s.state = s.locked ? 'locked' : 'warmup'; },
    setBatteryCeiling(tier: TierName | null, now: number) {
      s.batteryCeiling = tier;
      if (s.locked) return false;
      const c = ceiling();
      if (idx(s.tier) > idx(c)) return set(c, now, 'battery');
      return false;
    },
    onFrame(dt: number, work: number, now: number, budgetMs?: number) {
      const budget = budgetMs || 1000 / tiers[s.tier].fps;
      if (s.locked) { s.state = 'locked'; return false; }
      if (now < s.warmUntil) { s.state = 'warmup'; return false; }
      s.emaDt = s.emaDt == null ? dt : s.emaDt + GOV.alpha * (dt - s.emaDt);
      s.emaWork = s.emaWork == null ? work : s.emaWork + GOV.alpha * (work - s.emaWork);
      const over = s.emaDt > budget * GOV.overDtRatio || s.emaWork > budget * GOV.overWorkRatio;
      const ok = s.emaDt < budget * GOV.okDtRatio && s.emaWork < budget * GOV.okWorkRatio;
      const cool = now - s.lastChange >= GOV.cooldownMs;
      if (over) {
        s.okSince = null;
        if (s.overSince == null) s.overSince = now;
        s.state = 'overload';
        if (now - s.overSince >= GOV.overSustainMs && cool && idx(s.tier) > 0) {
          return set(LADDER[idx(s.tier) - 1], now, 'overload');
        }
        return false;
      }
      s.overSince = null;
      if (ok && idx(s.tier) < idx(ceiling())) {
        if (s.okSince == null) s.okSince = now;
        s.state = 'recovering';
        const wait = GOV.recoverSustainMs * s.backoff;
        if (now - s.okSince >= wait && now - s.lastDown >= GOV.recoverAfterDownMs && cool) {
          return set(LADDER[idx(s.tier) + 1], now, 'recover');
        }
        return false;
      }
      s.okSince = null;
      s.state = 'steady';
      return false;
    }
  };
}
