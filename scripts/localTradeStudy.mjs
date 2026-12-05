#!/usr/bin/env node
// G13 trade study: default local model for the 16 GB M1 profile. Run: node scripts/localTradeStudy.mjs
// Criteria/weights/rules are set BEFORE scoring. Inputs: scripts/localRamBudget.mjs output and model cards.
const W = { ramHeadroom: 25, latencyProxy: 25, toolCalling: 20, capability: 20, license: 10 }
const rules = {
  ramHeadroom: (h) => (h >= 4 ? 5 : h >= 2.5 ? 4 : h >= 1.5 ? 3 : h >= 0.5 ? 2 : 1), // GB left in LLM budget
  latencyProxy: (w) => (w <= 3 ? 5 : w <= 5 ? 4 : w <= 6 ? 3 : w <= 7 ? 2 : 1) // Q4_K_M weight GB read per token
}
// headroom & weights from localRamBudget.mjs; toolCalling from model cards (5 = documented, 2 = not verified);
// capability is judgement (assumption, no benchmark run); license 5 = Apache-2.0, 3 = custom community license.
const rows = [
  { name: 'Qwen3.5-4B', headroom: 4.94, weights: 2.74, toolCalling: 5, capability: 3, license: 5 },
  { name: 'Qwen3.5-9B', headroom: 2.0, weights: 5.68, toolCalling: 5, capability: 4, license: 5 },
  { name: 'gemma-4-E4B-it', headroom: 2.7, weights: 4.98, toolCalling: 5, capability: 3, license: 5 },
  { name: 'gemma-4-12B-it', headroom: 0.36, weights: 7.12, toolCalling: 5, capability: 4, license: 5 },
  { name: 'Llama-3.1-8B-Instruct', headroom: 1.95, weights: 4.92, toolCalling: 2, capability: 2, license: 3 }
]
function score(weights) {
  return rows
    .map((r) => {
      const s = { ramHeadroom: rules.ramHeadroom(r.headroom), latencyProxy: rules.latencyProxy(r.weights), toolCalling: r.toolCalling, capability: r.capability, license: r.license }
      const total = Object.entries(weights).reduce((t, [k, w]) => t + w * s[k], 0) / 100
      return { name: r.name, ...s, total: Math.round(total * 100) / 100 }
    })
    .sort((a, b) => b.total - a.total)
}
console.log('weights', JSON.stringify(W))
console.table(score(W))
// Sensitivity: double capability weight at the expense of latency and RAM.
const S = { ramHeadroom: 15, latencyProxy: 15, toolCalling: 20, capability: 40, license: 10 }
console.log('sensitivity weights', JSON.stringify(S))
console.table(score(S).map(({ name, total }) => ({ name, total })))
