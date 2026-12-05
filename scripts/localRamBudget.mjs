#!/usr/bin/env node
// G13 RAM-fit arithmetic for local model profiles. Pure arithmetic over sourced inputs; nothing is measured.
// Run: node scripts/localRamBudget.mjs
// Sources (opened 2026-12-04 PT):
//  - GGUF sizes: https://huggingface.co/api/models/<repo>/tree/main (lfs.size bytes)
//  - Attention shape: https://huggingface.co/<model>/resolve/main/config.json (text_config)
//  - whisper.cpp memory table: https://github.com/ggml-org/whisper.cpp README "Memory usage"
//  - Kokoro q8 ONNX: https://huggingface.co/api/models/onnx-community/Kokoro-82M-v1.0-ONNX/tree/main/onnx
const GB = 1e9
const CTX = 8192 // tokens of context we plan to run with (assumption; thinking disabled)
const KV_BYTES = 2 // f16 K and V cache (llama.cpp default cache type; assumption, not measured)
const COMPUTE_BUFFER_GB = 0.5 // llama.cpp compute/scratch buffers (assumption, unverified)

// RAM tier budget for the 16 GB M1 Mini. Only `whisper` and `kokoroWeights` are sourced.
const M1_16 = {
  totalGb: 16,
  reserve: {
    macosAndBackgroundGb: 4.0, // assumption, unverified
    ordisElectronGb: 0.8, // assumption, unverified (main + overlay renderer with three.js + settings window)
    kokoroGb: 0.4, // q8 weights 0.092 GB sourced (model_quantized.onnx 92,361,116 B) + ONNX runtime overhead (assumption)
    whisperSmallGb: 0.852, // whisper.cpp README: small ~852 MB (base ~388 MB); STT not shipped yet (G6)
    safetyMarginGb: 1.5 // assumption
  }
}

// kv: full-attention layers carry ctx-long KV; sliding layers carry window-long KV; linear-attention layers
// carry a fixed recurrent state that is ignored here (assumption: small vs KV).
const CANDIDATES = [
  { name: 'Qwen3.5-4B', gguf: 'unsloth/Qwen3.5-4B-GGUF Q4_K_M', ggufBytes: 2.74e9,
    attn: [{ layers: 8, kvHeads: 4, headDim: 256, span: CTX }] },
  { name: 'Qwen3.5-9B', gguf: 'unsloth/Qwen3.5-9B-GGUF Q4_K_M', ggufBytes: 5.68e9,
    attn: [{ layers: 8, kvHeads: 4, headDim: 256, span: CTX }] },
  { name: 'gemma-4-E4B-it', gguf: 'unsloth/gemma-4-E4B-it-GGUF Q4_K_M', ggufBytes: 4.98e9,
    // global KV heads not in config; assumed equal to num_key_value_heads (2)
    attn: [{ layers: 7, kvHeads: 2, headDim: 512, span: CTX }, { layers: 35, kvHeads: 2, headDim: 256, span: 512 }] },
  { name: 'gemma-4-12B-it', gguf: 'unsloth/gemma-4-12b-it-GGUF Q4_K_M', ggufBytes: 7.12e9,
    attn: [{ layers: 8, kvHeads: 1, headDim: 512, span: CTX }, { layers: 40, kvHeads: 8, headDim: 256, span: 1024 }] },
  { name: 'Llama-3.1-8B-Instruct', gguf: 'bartowski/Meta-Llama-3.1-8B-Instruct-GGUF Q4_K_M', ggufBytes: 4.92e9,
    attn: [{ layers: 32, kvHeads: 8, headDim: 128, span: CTX }] }
]

const kvBytes = (attn) => attn.reduce((s, a) => s + 2 * a.layers * a.kvHeads * a.headDim * a.span * KV_BYTES, 0)
const reserved = Object.values(M1_16.reserve).reduce((a, b) => a + b, 0)
const llmBudget = M1_16.totalGb - reserved
const r2 = (n) => Math.round(n * 100) / 100

console.log(`M1 16 GB: reserved ${r2(reserved)} GB -> LLM budget ${r2(llmBudget)} GB (ctx ${CTX}, f16 KV, +${COMPUTE_BUFFER_GB} GB buffers)`)
console.log('model | weights GB | KV GB | need GB | headroom GB')
for (const c of CANDIDATES) {
  const kv = kvBytes(c.attn) / GB
  const need = c.ggufBytes / GB + kv + COMPUTE_BUFFER_GB
  console.log(`${c.name} | ${r2(c.ggufBytes / GB)} | ${r2(kv)} | ${r2(need)} | ${r2(llmBudget - need)}`)
}
