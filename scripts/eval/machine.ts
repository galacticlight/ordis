import { execSync } from 'node:child_process'
import os from 'node:os'

function sh(cmd: string): string {
  try {
    return execSync(cmd, { stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).toString().trim()
  } catch {
    return ''
  }
}

export const MACHINE_TAGS = ['box', 'M1 16 GB', 'M5 Pro 64 GB'] as const
export type MachineTag = (typeof MACHINE_TAGS)[number]

/** Auto-detect the tag; returns null when the machine is not one of the known three (use --machine). */
export function detectMachineTag(cpu: string, memGB: number): MachineTag | null {
  if (process.platform === 'linux') return 'box'
  if (process.platform === 'darwin' && process.arch === 'arm64') {
    if (/Apple M1(?!\s*(Pro|Max|Ultra))/i.test(cpu) && Math.abs(memGB - 16) <= 1) return 'M1 16 GB'
    if (/Apple M5 Pro/i.test(cpu) && Math.abs(memGB - 64) <= 2) return 'M5 Pro 64 GB'
  }
  return null
}

export interface MachineInfo {
  tag: MachineTag
  tag_source: 'auto' | 'override'
  os: string
  release: string
  arch: string
  cpu: string
  cores: number
  memGB: number
  gpu: string
  display: string
  label: string
  node: string
}

export function machineInfo(override?: string): MachineInfo {
  const cpu = os.cpus()[0]?.model ?? 'unknown'
  let gpu = 'none detected'
  if (process.platform === 'darwin') {
    gpu = sh("system_profiler SPDisplaysDataType | awk -F': ' '/Chipset Model/{print $2; exit}'") || 'unknown (darwin)'
  } else {
    const nv = sh('nvidia-smi -L')
    if (nv) gpu = nv.split('\n')[0]
  }
  const display = process.platform === 'linux' ? (process.env.DISPLAY ? `DISPLAY=${process.env.DISPLAY} (box Xvfb/SwiftShader if box)` : 'headless (no DISPLAY)') : 'native'
  const memGB = Math.round((os.totalmem() / 1024 ** 3) * 10) / 10
  if (override !== undefined && !(MACHINE_TAGS as readonly string[]).includes(override)) {
    throw new Error(`--machine must be one of: ${MACHINE_TAGS.map((t) => `'${t}'`).join(', ')}`)
  }
  const auto = detectMachineTag(cpu, memGB)
  const tag = (override as MachineTag | undefined) ?? auto
  if (!tag) throw new Error(`could not auto-detect machine (${process.platform} ${process.arch}, ${cpu}, ${memGB} GB); pass --machine with one of: ${MACHINE_TAGS.join(' | ')}`)
  return {
    tag,
    tag_source: override !== undefined ? 'override' : 'auto',
    os: process.platform,
    release: os.release(),
    arch: process.arch,
    cpu,
    cores: os.cpus().length,
    memGB,
    gpu,
    display,
    label: tag === 'box' ? 'box, not M1' : tag,
    node: process.version
  }
}

export function gitInfo(): { sha: string; short: string; branch: string; dirty: boolean; app_code_sha: string } {
  const sha = sh('git rev-parse HEAD') || 'unknown'
  return {
    sha,
    /** last commit touching app code (src/, personality/): the ref actually under test, independent of harness commits. */
    app_code_sha: sh('git log -1 --format=%H -- src personality') || 'unknown',
    short: sha.slice(0, 7),
    branch: sh('git rev-parse --abbrev-ref HEAD') || 'unknown',
    dirty: sh('git status --porcelain --untracked-files=no').length > 0
  }
}
