/**
 * Read-only file sandbox for the agent file tools (G3). Electron-free so it is unit-testable.
 *
 * Rules enforced here, in the main process, never in the renderer or by the model:
 * - the model supplies only a RELATIVE path; absolute paths, `..` segments, NUL and backslashes are rejected outright;
 * - every accepted path is `realpath`ed and must stay inside the realpath of an allowed root (blocks symlink escapes);
 * - dotfiles/dot-directories and secret-looking names are invisible to the tools (list hides them, read refuses them).
 *
 * KNOWN LIMITS (not solved): (1) check-then-open race: a local process that swaps a symlink between `realpath` and the
 * read can redirect it; we open the already-resolved path to narrow, not close, the window. (2) the secret-name filter
 * is a heuristic list, not a guarantee. (3) hard links: read_text_file and search_files refuse regular files with nlink > 1
 * (see fileTools.ts); two names both inside the root are also refused, because the other name cannot be placed cheaply.
 */
import { realpathSync, statSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, resolve, sep } from 'node:path'

export const MAX_ROOTS = 5

export interface SandboxRoot {
  /** Short name the model uses as the first path segment when more than one root is allowed. */
  label: string
  /** realpath of the root directory. */
  real: string
}

export class SandboxError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SandboxError'
  }
}

const SECRET_NAME = /(secret|credential|passwd|password|private[-_ ]?key|api[-_ ]?key|apikey|token|\.pem$|\.key$|\.p12$|\.pfx$|\.keystore$|\.kdbx$|^id_(rsa|dsa|ecdsa|ed25519)|^known_hosts$|^authorized_keys$|^netrc$|^shadow$)/i

/** True for a path segment the tools must not show or read: any dotfile/dot-directory, or a secret-looking name. */
export function isHiddenName(name: string): boolean {
  return name.startsWith('.') || SECRET_NAME.test(name)
}

/** Keeps absolute, de-duplicated strings that pass `rejectRoot`; at most MAX_ROOTS. Used when loading persisted settings. */
export function normalizeRoots(raw: unknown, forbiddenInside: readonly string[] = []): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const value = item.trim()
    if (!value || !isAbsolute(value) || out.includes(value)) continue
    if (rejectRoot(value, forbiddenInside)) continue
    out.push(value)
    if (out.length >= MAX_ROOTS) break
  }
  return out
}


/** Collapse trailing slashes; follow symlinks when the path exists. Used so home and userData checks are variant-stable. */
export function canonicalPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

/** True when `path` is the user's home folder itself (not a subfolder), after realpath / trailing-slash normalisation. */
export function isHomeDir(path: string, home: string = homedir()): boolean {
  return canonicalPath(path) === canonicalPath(home)
}

/** Why a folder chosen in the dialog cannot be a root, or null when acceptable. */
export function rejectRoot(real: string, forbiddenInside: readonly string[] = []): string | null {
  const candidate = canonicalPath(real)
  if (candidate === resolve(candidate, sep)) return 'the filesystem root cannot be shared'
  // Dev CEO decision 4: the home folder itself is too broad; a subfolder is allowed.
  if (isHomeDir(candidate)) return 'the home folder cannot be shared; share a subfolder instead'
  for (const dir of forbiddenInside) {
    const forbidden = canonicalPath(dir)
    if (candidate === forbidden || candidate.startsWith(forbidden + sep)) return 'that folder holds Ordis\'s own data'
    if (forbidden.startsWith(candidate + sep)) return 'that folder contains Ordis\'s own data'
  }
  return null
}

/** Existing directories only; labels are basenames made unique. Missing or non-directory roots are dropped. */
export function resolveRoots(roots: readonly string[]): SandboxRoot[] {
  const out: SandboxRoot[] = []
  const used = new Set<string>()
  for (const configured of roots) {
    let real: string
    try {
      real = realpathSync(configured)
      if (!statSync(real).isDirectory()) continue
    } catch {
      continue
    }
    if (out.some((r) => r.real === real)) continue
    const base = basename(real) || 'root'
    let label = isHiddenName(base) ? 'folder' : base
    for (let i = 2; used.has(label); i += 1) label = `${base}-${i}`
    used.add(label)
    out.push({ label, real })
  }
  return out
}

function within(real: string, root: string): boolean {
  return real === root || real.startsWith(root + sep)
}

export interface ResolvedPath {
  root: SandboxRoot
  /** realpath of the target (inside the root). */
  real: string
  /** path relative to the root, using `/`, for display. '' = the root itself. */
  rel: string
}

/**
 * Turns a model-supplied path into a verified location inside an allowed root, or throws SandboxError.
 * With one root the path is relative to it; with several, the first segment must be a root label.
 * An empty path means "the root" (single root) and is only valid when `allowRoot` is true.
 */
export async function resolveInSandbox(roots: readonly SandboxRoot[], input: unknown, allowRoot = false): Promise<ResolvedPath> {
  if (roots.length === 0) throw new SandboxError('no folders are shared')
  if (typeof input !== 'string') throw new SandboxError('path must be a string')
  const text = input.trim()
  if (text.includes('\0') || text.includes('\\')) throw new SandboxError('path contains forbidden characters')
  if (isAbsolute(text) || /^[a-zA-Z]:/.test(text) || text.startsWith('~')) {
    throw new SandboxError('absolute paths are not allowed; use a path relative to a shared folder')
  }
  const segments = text.split('/').filter((s) => s !== '' && s !== '.')
  if (segments.includes('..')) throw new SandboxError('".." is not allowed in paths')

  let root: SandboxRoot
  let rest: string[]
  if (roots.length === 1) {
    root = roots[0]
    rest = segments
  } else {
    const first = segments[0]
    const found = roots.find((r) => r.label === first)
    if (!found) throw new SandboxError(`start the path with one of the shared folder names: ${roots.map((r) => r.label).join(', ')}`)
    root = found
    rest = segments.slice(1)
  }
  if (rest.length === 0 && !allowRoot) throw new SandboxError('a file or folder path is required')
  if (rest.some(isHiddenName)) throw new SandboxError('that path is not available')

  let real: string
  try {
    real = await realpath(resolve(root.real, ...rest))
  } catch {
    throw new SandboxError('not found')
  }
  if (!within(real, root.real)) throw new SandboxError('that path is outside the shared folders')
  const rel = real === root.real ? '' : real.slice(root.real.length + 1).split(sep).join('/')
  // A symlink inside the root may point at a hidden/secret name inside the root: check the resolved path too.
  if (rel && rel.split('/').some(isHiddenName)) throw new SandboxError('that path is not available')
  return { root, real, rel }
}

/** Display path for results: `label/rel` with several roots, `rel` with one. */
export function displayPath(roots: readonly SandboxRoot[], root: SandboxRoot, rel: string): string {
  if (roots.length === 1) return rel || '.'
  return rel ? `${root.label}/${rel}` : root.label
}
