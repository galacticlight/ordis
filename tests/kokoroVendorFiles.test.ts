import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const vendor = require('../scripts/vendorVoiceExtras.cjs') as {
  KOKORO_COMMON_FILES: string[]
  KOKORO_FP32_FILE: string
  kokoroFilesForArch: (arch?: string) => string[]
  resolveVendorArch: (env?: NodeJS.Dict<string | undefined>, fallback?: string) => string
}

const { KOKORO_COMMON_FILES, KOKORO_FP32_FILE, kokoroFilesForArch, resolveVendorArch } = vendor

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

  it('lets ORDIS_VENDOR_ARCH pin the pack even if process.arch differs', () => {
    expect(resolveVendorArch({ ORDIS_VENDOR_ARCH: 'arm64' }, 'x64')).toBe('arm64')
    expect(kokoroFilesForArch(resolveVendorArch({ ORDIS_VENDOR_ARCH: 'arm64' }, 'x64'))).not.toContain(
      KOKORO_FP32_FILE
    )
    expect(resolveVendorArch({ ORDIS_VENDOR_ARCH: 'x64' }, 'arm64')).toBe('x64')
    expect(kokoroFilesForArch(resolveVendorArch({ ORDIS_VENDOR_ARCH: 'x64' }, 'arm64'))).toContain(
      KOKORO_FP32_FILE
    )
    expect(resolveVendorArch({}, 'arm64')).toBe('arm64')
    expect(resolveVendorArch({ ORDIS_VENDOR_ARCH: '  ' }, 'arm64')).toBe('arm64')
  })
})
