/**
 * Render-path choice for the mercury core: raymarched volume by default, mesh sphere only as a
 * runtime fallback when WebGL2 is missing or the raymarch program fails to compile or link.
 * Structural types only, so tests can drive it with a mocked renderer and no GL context.
 */
export type AvatarRenderPath = 'mesh' | 'raymarch'

/** Read an explicit override from the overlay URL (`?mercury=mesh|raymarch`). Default: raymarch. */
export function requestedRenderPath(search: string): AvatarRenderPath {
  return new URLSearchParams(search).get('mercury') === 'mesh' ? 'mesh' : 'raymarch'
}

export type ShaderProgramLike = {
  getUniforms: () => unknown
  diagnostics?: { runnable: boolean; programLog?: string }
}

export type ProbeRendererLike = {
  debug: { checkShaderErrors: boolean; onShaderError: ((...args: never[]) => void) | null }
  compile: (scene: never, camera: never, targetScene?: never) => unknown
  properties: { get: (material: object) => { currentProgram?: ShaderProgramLike } }
}

export type RaymarchProbe = { ok: true } | { ok: false; reason: string }

/** WebGL2 check that works without DOM globals in tests. */
export function isWebGL2Context(gl: unknown): boolean {
  if (!gl || typeof gl !== 'object') return false
  const ctor = (globalThis as { WebGL2RenderingContext?: abstract new (...args: never[]) => unknown }).WebGL2RenderingContext
  if (ctor && gl instanceof ctor) return true
  // Fallback for wrapped contexts: WebGL2 exposes texImage3D, WebGL1 does not.
  return typeof (gl as { texImage3D?: unknown }).texImage3D === 'function'
}

/**
 * Compile and link the raymarch program now (not on first paint) and report whether it is
 * runnable. Uses three's own shader-error hook, then restores the renderer's debug settings.
 */
export function probeRaymarchProgram(
  renderer: ProbeRendererLike,
  object: object,
  camera: object,
  scene: object,
  material: object
): RaymarchProbe {
  const prevCheck = renderer.debug.checkShaderErrors
  const prevHook = renderer.debug.onShaderError
  let failed = false
  renderer.debug.checkShaderErrors = true
  renderer.debug.onShaderError = (() => {
    failed = true
  }) as (...args: never[]) => void
  try {
    renderer.compile(object as never, camera as never, scene as never)
    const program = renderer.properties.get(material).currentProgram
    if (!program) return { ok: false, reason: 'raymarch program was not created' }
    program.getUniforms() // three checks compile/link status on first use
    if (failed || program.diagnostics?.runnable === false) {
      const log = program.diagnostics?.programLog?.trim()
      return { ok: false, reason: `raymarch shader failed to compile or link${log ? `: ${log}` : ''}` }
    }
    return { ok: true }
  } catch (error) {
    return { ok: false, reason: `raymarch shader probe threw: ${error instanceof Error ? error.message : String(error)}` }
  } finally {
    renderer.debug.checkShaderErrors = prevCheck
    renderer.debug.onShaderError = prevHook
  }
}

let fallbackLogged = false

/** Final path: raymarch unless WebGL2 is missing or the probe failed. Logs the fallback once per process. */
export function chooseRenderPath(
  requested: AvatarRenderPath,
  webgl2: boolean,
  probe: () => RaymarchProbe,
  log: (message: string) => void = (message) => console.error(message)
): { path: AvatarRenderPath; reason: string | null } {
  if (requested === 'mesh') return { path: 'mesh', reason: null }
  const result: RaymarchProbe = webgl2 ? probe() : { ok: false, reason: 'WebGL2 is unavailable' }
  if (result.ok) return { path: 'raymarch', reason: null }
  if (!fallbackLogged) {
    fallbackLogged = true
    log(`Ordis mercury: ${result.reason}; falling back to the mesh sphere`)
  }
  return { path: 'mesh', reason: result.reason }
}

/** Test hook: forget that the fallback was already logged. */
export function resetRenderPathLogForTests(): void {
  fallbackLogged = false
}
