"use strict"

/**
 * Pack hook: vendor Kokoro for the electron-builder *target* arch, then fail
 * loudly if an x86 pack is missing fp32. Never uses the host CPU arch.
 */
const { mkdirSync } = require("node:fs")
const { join } = require("node:path")
const {
  assertX86Fp32Present,
  electronBuilderArchName,
  vendorKokoro
} = require("./vendorVoiceExtras.cjs")

const KOKORO_ROOT = join(__dirname, "..", "vendor", "voice", "kokoro")

exports.default = async function beforePack(context) {
  const targetArch = electronBuilderArchName(context.arch)
  mkdirSync(KOKORO_ROOT, { recursive: true })
  await vendorKokoro(targetArch)
  assertX86Fp32Present(targetArch)
}
