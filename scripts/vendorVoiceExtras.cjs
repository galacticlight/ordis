"use strict"

/**
 * Pack-time vendor: Kokoro ONNX (onnx-community/Kokoro-82M-v1.0-ONNX) and
 * a platform espeak-ng binary (+ dylibs/data on mac/linux). Do not commit the blobs.
 * darwin-arm64 (and other non-x86 packs) ship q8 only (onnx/model_quantized.onnx).
 * x86 packs also include fp32 (onnx/model.onnx), required where ORT's AMX int8 path
 * corrupts q8. Arch comes from explicit ORDIS_VENDOR_ARCH, or from the
 * electron-builder target arch at pack time — never from process.arch, so an
 * x64 cross-pack on an arm64 Mac cannot silently ship q8 only.
 */

const { execFileSync, spawnSync } = require("node:child_process")
const {
  chmodSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  unlinkSync
} = require("node:fs")
const https = require("node:https")
const { basename, dirname, join } = require("node:path")
const { pipeline } = require("node:stream/promises")

const ROOT = join(__dirname, "..")
const VENDOR = join(ROOT, "vendor", "voice")
const KOKORO_ROOT = join(VENDOR, "kokoro")
const MODEL_ID = "onnx-community/Kokoro-82M-v1.0-ONNX"
const MODEL_DIR = join(KOKORO_ROOT, MODEL_ID)
const ESPEAK_DIR = join(VENDOR, "espeak-ng")
const HF = "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main"

const KOKORO_COMMON_FILES = [
  "config.json",
  "tokenizer.json",
  "tokenizer_config.json",
  "onnx/model_quantized.onnx",
  "voices/am_michael.bin",
  "voices/am_puck.bin",
  // XDE-18 persona voices: Avatar B6 blend (am_onyx + am_fenrir), Moss Verdin M3 blend (af_heart + af_nicole).
  "voices/am_onyx.bin",
  "voices/am_fenrir.bin",
  "voices/af_heart.bin",
  "voices/af_nicole.bin"
]
const KOKORO_FP32_FILE = "onnx/model.onnx"

function isX86Arch(arch) {
  return arch === "x64" || arch === "ia32" || arch === "x32"
}

/**
 * Arch for a standalone vendor run (`node scripts/vendorVoiceExtras.cjs`).
 * Requires ORDIS_VENDOR_ARCH — never falls back to process.arch.
 */
function resolveVendorArch(env = process.env) {
  const pinned = typeof env.ORDIS_VENDOR_ARCH === "string" ? env.ORDIS_VENDOR_ARCH.trim() : ""
  if (pinned) return pinned
  throw new Error(
    "Kokoro vendor arch is unset. Set ORDIS_VENDOR_ARCH (arm64, x64, ia32) or pack with electron-builder so beforePack can use the target arch. Refusing to default to process.arch (an arm64 Mac would silently ship q8-only into an x64 pack)."
  )
}

/** Map electron-builder context.arch (enum number or name) to a Node-style arch string. */
function electronBuilderArchName(arch) {
  if (typeof arch === "number" && Number.isInteger(arch)) {
    const names = { 0: "ia32", 1: "x64", 2: "armv7l", 3: "arm64" }
    if (names[arch]) return names[arch]
  }
  if (typeof arch === "string") {
    const name = arch.trim().toLowerCase()
    if (name === "x64" || name === "ia32" || name === "x32" || name === "arm64" || name === "arm" || name === "armv7l") {
      return name
    }
  }
  throw new Error(
    `Unknown electron-builder pack arch: ${String(arch)}. Refusing to guess from process.arch.`
  )
}

/** Files to vendor and pack for this CPU arch. q8 is always included; fp32 only on x86. */
function kokoroFilesForArch(arch) {
  if (!arch) {
    throw new Error("kokoroFilesForArch requires an explicit arch (builder target or ORDIS_VENDOR_ARCH)")
  }
  if (isX86Arch(arch)) return [...KOKORO_COMMON_FILES, KOKORO_FP32_FILE]
  return [...KOKORO_COMMON_FILES]
}

/** x64/ia32 packs must include fp32. Arm64 may omit it. Throws — does not fetch. */
function assertX86Fp32Present(arch, modelDir = MODEL_DIR) {
  if (!isX86Arch(arch)) return
  const fp32Dest = join(modelDir, KOKORO_FP32_FILE)
  if (existsSync(fp32Dest) && statSync(fp32Dest).size > 0) return
  throw new Error(
    `Kokoro fp32 (${KOKORO_FP32_FILE}) is required for a ${arch} pack but is missing at ${fp32Dest}. Refusing to pack q8-only into an x86 target.`
  )
}

function log(message) {
  console.log(`[vendor-voice] ${message}`)
}

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true })
}

function copyUserOwned(src, dest) {
  ensureDir(dirname(dest))
  execFileSync("/bin/cp", ["-f", src, dest])
  try {
    chmodSync(dest, 0o755)
  } catch {
    // dest may be data, not a binary
  }
}

function download(url, dest) {
  ensureDir(dirname(dest))
  return new Promise((resolve, reject) => {
    const request = (current) => {
      https
        .get(current, { headers: { "user-agent": "ordis-vendor-voice" } }, (res) => {
          const status = res.statusCode ?? 0
          if (status >= 300 && status < 400 && res.headers.location) {
            res.resume()
            request(new URL(res.headers.location, current).href)
            return
          }
          if (status !== 200) {
            res.resume()
            reject(new Error(`download ${current} failed (${status})`))
            return
          }
          const out = createWriteStream(dest)
          pipeline(res, out).then(resolve).catch(reject)
        })
        .on("error", reject)
    }
    request(url)
  })
}

async function vendorKokoro(arch = resolveVendorArch()) {
  const files = kokoroFilesForArch(arch)
  log(`kokoro files for ${arch}: ${files.join(", ")}`)
  for (const rel of files) {
    const dest = join(MODEL_DIR, rel)
    if (existsSync(dest) && statSync(dest).size > 0) {
      log(`keep ${rel}`)
      continue
    }
    log(`fetch ${rel}`)
    await download(`${HF}/${rel}?download=true`, dest)
  }
  // A leftover fp32 blob from a previous x86 vendor run must not be packed on arm64.
  const fp32Dest = join(MODEL_DIR, KOKORO_FP32_FILE)
  if (!files.includes(KOKORO_FP32_FILE) && existsSync(fp32Dest)) {
    unlinkSync(fp32Dest)
    log(`drop ${KOKORO_FP32_FILE} (not packed on ${arch})`)
  }
  assertX86Fp32Present(arch)
}

function systemLib(path) {
  return (
    path.startsWith("/usr/lib") ||
    path.startsWith("/lib") ||
    path.startsWith("/System/") ||
    path.includes("libSystem") ||
    path.includes("linux-vdso") ||
    path.includes("ld-linux")
  )
}

function collectMacDylibs(binary) {
  const seen = new Set()
  const queue = [binary]
  while (queue.length > 0) {
    const next = queue.pop()
    if (!next || seen.has(next) || systemLib(next) || !existsSync(next)) continue
    seen.add(next)
    const out = spawnSync("otool", ["-L", next], { encoding: "utf8" })
    for (const line of (out.stdout ?? "").split("\n").slice(1)) {
      const match = line.trim().match(/^(\S+)/)
      if (!match) continue
      let lib = match[1]
      if (lib.startsWith("@")) continue
      if (!systemLib(lib) && existsSync(lib) && !seen.has(lib)) queue.push(lib)
    }
  }
  seen.delete(binary)
  return [...seen]
}

function rewriteMacNames(binPath, libDir) {
  try {
    execFileSync("install_name_tool", ["-add_rpath", "@executable_path/../lib", binPath])
  } catch {
    // rpath may already exist
  }
  const out = spawnSync("otool", ["-L", binPath], { encoding: "utf8" })
  for (const line of (out.stdout ?? "").split("\n").slice(1)) {
    const match = line.trim().match(/^(\S+)/)
    if (!match) continue
    const lib = match[1]
    if (lib.startsWith("@") || systemLib(lib)) continue
    const name = basename(lib)
    const dest = join(libDir, name)
    if (!existsSync(dest)) continue
    execFileSync("install_name_tool", ["-change", lib, `@executable_path/../lib/${name}`, binPath])
  }
  for (const name of readdirSync(libDir)) {
    const dylib = join(libDir, name)
    try {
      execFileSync("install_name_tool", ["-id", `@executable_path/../lib/${name}`, dylib])
    } catch {
      // best-effort
    }
    const deps = spawnSync("otool", ["-L", dylib], { encoding: "utf8" })
    for (const line of (deps.stdout ?? "").split("\n").slice(1)) {
      const match = line.trim().match(/^(\S+)/)
      if (!match) continue
      const lib = match[1]
      if (lib.startsWith("@") || systemLib(lib)) continue
      const depName = basename(lib)
      if (!existsSync(join(libDir, depName))) continue
      try {
        execFileSync("install_name_tool", ["-change", lib, `@executable_path/../lib/${depName}`, dylib])
      } catch {
        // best-effort
      }
    }
  }
}

function copyDataDir(src, dest) {
  if (!existsSync(src)) {
    throw new Error(`espeak-ng data missing: ${src}`)
  }
  ensureDir(dest)
  execFileSync("/bin/cp", ["-R", src + "/.", dest])
}

function vendorMacEspeak() {
  let prefix = ""
  try {
    prefix = execFileSync("brew", ["--prefix", "espeak-ng"], { encoding: "utf8" }).trim()
  } catch {
    prefix = ""
  }
  if (!prefix || !existsSync(join(prefix, "bin", "espeak-ng"))) {
    log("homebrew espeak-ng missing; installing formula")
    execFileSync("brew", ["install", "espeak-ng"], { stdio: "inherit" })
    prefix = execFileSync("brew", ["--prefix", "espeak-ng"], { encoding: "utf8" }).trim()
  }
  const binSrc = prefix ? join(prefix, "bin", "espeak-ng") : ""
  const which = spawnSync("which", ["espeak-ng"], { encoding: "utf8" })
  const pathBin = which.status === 0 ? which.stdout.trim() : ""
  const src = existsSync(binSrc) ? binSrc : pathBin
  if (!src || !existsSync(src)) {
    throw new Error("espeak-ng not found; install with Homebrew (brew install espeak-ng)")
  }
  const binDir = join(ESPEAK_DIR, "bin")
  const libDir = join(ESPEAK_DIR, "lib")
  ensureDir(binDir)
  ensureDir(libDir)
  const destBin = join(binDir, "espeak-ng")
  copyUserOwned(src, destBin)
  chmodSync(destBin, 0o755)
  for (const lib of collectMacDylibs(src)) {
    copyUserOwned(lib, join(libDir, basename(lib)))
  }
  rewriteMacNames(destBin, libDir)
  const dataSrc = prefix
    ? join(prefix, "share", "espeak-ng-data")
    : "/opt/homebrew/share/espeak-ng-data"
  copyDataDir(dataSrc, join(ESPEAK_DIR, "share", "espeak-ng-data"))
  log(`espeak-ng darwin -> ${destBin}`)
}

function vendorLinuxEspeak() {
  const which = spawnSync("which", ["espeak-ng"], { encoding: "utf8" })
  const src = existsSync("/usr/bin/espeak-ng")
    ? "/usr/bin/espeak-ng"
    : which.status === 0
      ? which.stdout.trim()
      : ""
  if (!src || !existsSync(src)) {
    throw new Error("espeak-ng not found; install with apt (sudo apt install espeak-ng)")
  }
  const binDir = join(ESPEAK_DIR, "bin")
  const libDir = join(ESPEAK_DIR, "lib")
  ensureDir(binDir)
  ensureDir(libDir)
  const destBin = join(binDir, "espeak-ng")
  copyUserOwned(src, destBin)
  chmodSync(destBin, 0o755)
  const ldd = spawnSync("ldd", [src], { encoding: "utf8" })
  for (const line of (ldd.stdout ?? "").split("\n")) {
    const match = line.match(/=>\s+(\/\S+)/) || line.trim().match(/^(\/\S+\.so\S*)/)
    if (!match) continue
    const lib = match[1]
    if (!lib || !existsSync(lib)) continue
    if (lib.includes("libespeak") || lib.includes("pcaudio") || lib.includes("sonic")) {
      copyUserOwned(lib, join(libDir, basename(lib)))
    }
  }
  const dataCandidates = ["/usr/share/espeak-ng-data", "/usr/local/share/espeak-ng-data"]
  const dataSrc = dataCandidates.find((dir) => existsSync(dir))
  if (!dataSrc) throw new Error("espeak-ng-data not found")
  copyDataDir(dataSrc, join(ESPEAK_DIR, "share", "espeak-ng-data"))
  log(`espeak-ng linux -> ${destBin}`)
}

function vendorEspeak() {
  if (process.platform === "darwin") {
    vendorMacEspeak()
    return
  }
  if (process.platform === "linux") {
    vendorLinuxEspeak()
    return
  }
  log(`skip espeak-ng on ${process.platform}`)
}

async function main() {
  ensureDir(KOKORO_ROOT)
  ensureDir(ESPEAK_DIR)
  await vendorKokoro()
  vendorEspeak()
  log("voice extras ready")
}

module.exports = {
  KOKORO_COMMON_FILES,
  KOKORO_FP32_FILE,
  MODEL_DIR,
  isX86Arch,
  resolveVendorArch,
  electronBuilderArchName,
  assertX86Fp32Present,
  kokoroFilesForArch,
  vendorKokoro
}

if (require.main === module) {
  main().catch((error) => {
    console.error("[vendor-voice]", error instanceof Error ? error.message : error)
    process.exit(1)
  })
}
