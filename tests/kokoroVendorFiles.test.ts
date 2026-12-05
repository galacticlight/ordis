import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const vendor = require('../scripts/vendorVoiceExtras.cjs') as {
  KOKORO_COMMON_FILES: string[]
  KOKORO_FP32_FILE: string
  kokoroFilesForArch: (arch?: string) => string[]
  resolveVendorArch: (env?: NodeJS.Dict<string | undefined>) => string
  electronBuilderArchName: (arch: unknown) => string
  assertX86Fp32Present: (arch: string, modelDir?: string) => void
}

const {
  KOKORO_COMMON_FILES,
  KOKORO_FP32_FILE,
  kokoroFilesForArch,
  resolveVendorArch,
  electronBuilderArchName,
  assertX86Fp32Present
} = vendor

describe('kokoroFilesForArch (pack-time vendoring)', () => {
  it('ships q8 only on darwin-arm64 and other non-x86 arches', () => {
    for (const arch of ['arm64', 'arm']) {
      expect(kokoroFilesForArch(arch), arch).toEqual(KOKORO_COMMON_FILES)
      expect(kokoroFilesForArch(arch), arch).toContain('onnx/model_quantized.onnx')
      expect(kokoroFilesForArch(arch), arch).not.toContain(KOKORO_FP32_FILE)
    }
  })

  it('keeps fp32 as well as q8 on x64 targets', () => {
    for (const arch of ['x64', 'ia32', 'x32']) {
      expect(kokoroFilesForArch(arch), arch).toEqual([...KOKORO_COMMON_FILES, KOKORO_FP32_FILE])
      expect(kokoroFilesForArch(arch), arch).toContain('onnx/model_quantized.onnx')
      expect(kokoroFilesForArch(arch), arch).toContain('onnx/model.onnx')
    }
  })
})

describe('vendor arch comes from ORDIS_VENDOR_ARCH or the electron-builder target, not process.arch', () => {
  it('uses an explicit ORDIS_VENDOR_ARCH pin', () => {
    expect(resolveVendorArch({ ORDIS_VENDOR_ARCH: 'arm64' })).toBe('arm64')
    expect(kokoroFilesForArch(resolveVendorArch({ ORDIS_VENDOR_ARCH: 'arm64' }))).not.toContain(
      KOKORO_FP32_FILE
    )
    expect(resolveVendorArch({ ORDIS_VENDOR_ARCH: 'x64' })).toBe('x64')
    expect(kokoroFilesForArch(resolveVendorArch({ ORDIS_VENDOR_ARCH: 'x64' }))).toContain(KOKORO_FP32_FILE)
  })

  it('refuses to default to process.arch when ORDIS_VENDOR_ARCH is missing', () => {
    expect(() => resolveVendorArch({})).toThrow(/ORDIS_VENDOR_ARCH|electron-builder|process\.arch/)
    expect(() => resolveVendorArch({ ORDIS_VENDOR_ARCH: '  ' })).toThrow(/ORDIS_VENDOR_ARCH|electron-builder/)
    expect(() => kokoroFilesForArch()).toThrow(/explicit arch/)
  })

  it('maps electron-builder context.arch (enum or name) to a pack arch', () => {
    expect(electronBuilderArchName(0)).toBe('ia32')
    expect(electronBuilderArchName(1)).toBe('x64')
    expect(electronBuilderArchName(3)).toBe('arm64')
    expect(electronBuilderArchName('x64')).toBe('x64')
    expect(electronBuilderArchName('ARM64')).toBe('arm64')
    expect(electronBuilderArchName('ia32')).toBe('ia32')
    expect(() => electronBuilderArchName(4)).toThrow(/Unknown electron-builder pack arch/)
    expect(() => electronBuilderArchName('riscv64')).toThrow(/Unknown electron-builder pack arch/)
    // An arm64 Mac packing --x64 must see x64, not the host arch.
    expect(electronBuilderArchName(1)).toBe('x64')
    expect(kokoroFilesForArch(electronBuilderArchName(1))).toContain(KOKORO_FP32_FILE)
    expect(kokoroFilesForArch(electronBuilderArchName(3))).not.toContain(KOKORO_FP32_FILE)
  })
})

describe('assertX86Fp32Present', () => {
  it('fails the pack loudly when the target is x64/ia32 and model.onnx is missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ordis-kokoro-fp32-'))
    mkdirSync(join(dir, 'onnx'), { recursive: true })
    writeFileSync(join(dir, 'onnx', 'model_quantized.onnx'), 'q8')
    try {
      expect(() => assertX86Fp32Present('x64', dir)).toThrow(/fp32|model\.onnx|x64/)
      expect(() => assertX86Fp32Present('ia32', dir)).toThrow(/fp32|model\.onnx|ia32/)
      // arm64 is allowed to ship q8 only.
      expect(() => assertX86Fp32Present('arm64', dir)).not.toThrow()
      writeFileSync(join(dir, 'onnx', 'model.onnx'), 'fp32')
      expect(() => assertX86Fp32Present('x64', dir)).not.toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('treats a zero-byte model.onnx as missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ordis-kokoro-fp32-empty-'))
    mkdirSync(join(dir, 'onnx'), { recursive: true })
    writeFileSync(join(dir, 'onnx', 'model.onnx'), '')
    try {
      expect(() => assertX86Fp32Present('x64', dir)).toThrow(/fp32|model\.onnx/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
