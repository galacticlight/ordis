/**
 * Where the macOS visualizer helper and its page live (XDE-17). Pure, so it is unit tested.
 *
 * Order: ORDIS_VIZ_HELPER / ORDIS_VIZ_HTML env overrides (dev and tests only: honored only when
 * `allowOverrides` is true, i.e. `!app.isPackaged`; packaged builds ignore them, XDE-17 QA F3)
 * -> packaged resources/viz/ -> the repo's `swift build -c release` output.
 * Not darwin and no (allowed) override: no helper (logged, no-op).
 */
import { join } from 'node:path'

export const VIZ_HELPER_NAME = 'OrdisVizHelper'
export const VIZ_HTML_NAME = 'ordis-viz.html'

export interface VizHelperLocation {
  command: string
  html: string
}

export function resolveVizHelper(input: {
  env: Record<string, string | undefined>
  platform: string
  resourcesPath?: string
  appPath?: string
  exists: (path: string) => boolean
  /** Honor ORDIS_VIZ_HELPER / ORDIS_VIZ_HTML. Pass `!app.isPackaged`. Omitted = ignored (safe default). */
  allowOverrides?: boolean
}): VizHelperLocation | { reason: string } {
  const { env, platform, exists } = input
  const allowOverrides = input.allowOverrides === true
  const override = allowOverrides ? env.ORDIS_VIZ_HELPER?.trim() : undefined
  const htmlOverride = allowOverrides ? env.ORDIS_VIZ_HTML?.trim() : undefined
  if (!override && platform !== 'darwin') return { reason: 'unsupported platform ' + platform + ' (helper is darwin-arm64 only)' }
  const commands: string[] = []
  const pages: string[] = []
  if (override) commands.push(override)
  if (htmlOverride) pages.push(htmlOverride)
  if (input.resourcesPath) {
    commands.push(join(input.resourcesPath, 'viz', VIZ_HELPER_NAME))
    pages.push(join(input.resourcesPath, 'viz', VIZ_HTML_NAME))
  }
  if (input.appPath) {
    commands.push(join(input.appPath, 'native', VIZ_HELPER_NAME, '.build', 'release', VIZ_HELPER_NAME))
    pages.push(join(input.appPath, 'native', VIZ_HELPER_NAME, 'Resources', VIZ_HTML_NAME))
  }
  const command = commands.find((c) => exists(c))
  if (!command) return { reason: 'helper binary not built (see native/OrdisVizHelper/README.md)' }
  const html = pages.find((p) => exists(p))
  if (!html) return { reason: 'viz page not built (npm run viz:build)' }
  return { command, html }
}
