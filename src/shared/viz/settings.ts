/**
 * Neural context visualizer setting (XDE-17): `vizEnabled`, opt-in, off by default.
 *
 * Same shape as the character profile keys (personality/profiles.ts): absent means off, and only the
 * non-default value is ever stored, so an install that never opts in keeps a byte-identical settings
 * object (DEFAULT_SETTINGS, settings.json and PublicSettings carry no new key).
 */
export const VIZ_SETTING_KEYS = ['vizEnabled'] as const
export const VIZ_DEFAULT_ENABLED = false

export interface VizSettings {
  /** Opt-in switch for the companion visualizer window. Absent (the default) means off. */
  vizEnabled?: boolean
}

export function parseVizEnabled(value: unknown): boolean {
  return value === true
}

/** settings:save logic: a patch value wins only when it is a boolean; otherwise the current value stays. */
export function resolveVizPatch(patch: { vizEnabled?: unknown }, current: VizSettings): unknown {
  return typeof patch.vizEnabled === 'boolean' ? patch.vizEnabled : current.vizEnabled
}

/** Store only the non-default value, in place. */
export function applyVizSettings<T extends VizSettings>(target: T, enabled: unknown): T {
  delete target.vizEnabled
  if (parseVizEnabled(enabled)) target.vizEnabled = true
  return target
}

/** The keys PublicSettings carries: none while off. */
export function publicVizSettings(settings: VizSettings): VizSettings {
  return parseVizEnabled(settings.vizEnabled) ? { vizEnabled: true } : {}
}
