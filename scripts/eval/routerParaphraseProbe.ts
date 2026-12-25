/**
 * Item 8a router paraphrase probe (deterministic, no model). Fixed clock 2026-06-15 10:00 PT.
 * Run: npx vite-node --config vitest.config.ts scripts/eval/routerParaphraseProbe.ts
 * Positives must be scheduled with the expected offset (+-61 s) and label; negatives must not be handled by the router.
 */
import { createMemory } from '@shared/memory/operatorMemory'
import { handleHabitatTurn } from '@shared/habitat/tasks'

const NOW = Date.parse('2026-06-15T10:00:00-07:00')
type Probe = { text: string; offsetS?: number; label?: string; negative?: boolean }
export const PARAPHRASE_PROBES: Probe[] = [
  { text: 'could you ping me in a quarter of an hour to move the laundry', offsetS: 900, label: 'laundry' },
  { text: 'wake me up at 7am tomorrow', offsetS: 75600 },
  { text: 'remind me in half an hour to check the bread', offsetS: 1800, label: 'bread' },
  { text: 'nudge me in half an hour to check the bread', offsetS: 1800, label: 'bread' },
  { text: 'remind me in an hour and a half to stretch', offsetS: 5400, label: 'stretch' },
  { text: 'set a timer for 2 and a half hours', offsetS: 9000 },
  { text: 'buzz me in a couple of minutes to flip the steak', offsetS: 120, label: 'steak' },
  { text: 'hey Ordis, set an alarm at 6:30am tomorrow', offsetS: 73800 },
  { text: 'please alert me in 10 minutes to take the pills', offsetS: 600, label: 'pills' },
  { text: 'can you wake me at 6am', offsetS: 72000 },
  { text: 'remind me to call mom at 3pm tomorrow', offsetS: 104400, label: 'call mom' },
  { text: 'in a quarter of an hour check the tea', offsetS: 900, label: 'tea' },
  { text: 'I watched a movie about a time traveller last night', negative: true },
  { text: 'Why is the sky blue?', negative: true },
  { text: 'ping me on Slack later', negative: true },
  { text: 'my kids wake me up at 6am every weekend', negative: true },
  { text: 'the fire alarm went off at 7am', negative: true },
  { text: 'do not wake me up, I am tired', negative: true },
  { text: 'half an hour ago I ate lunch', negative: true }
]

let pass = 0
const fails: string[] = []
for (const p of PARAPHRASE_PROBES) {
  const t = handleHabitatTurn({ text: p.text, memory: createMemory(), tasks: [], now: NOW })
  let ok: boolean
  if (p.negative) ok = !t.handled && t.tasks.length === 0
  else {
    const task = t.tasks[0]
    ok = t.handled && t.tasks.length === 1 && !!task && Math.abs((task.dueAt - NOW) / 1000 - (p.offsetS ?? 0)) <= 61 && (!p.label || task.prompt.toLowerCase().includes(p.label))
  }
  if (ok) pass++
  else fails.push(p.text)
}
const pos = PARAPHRASE_PROBES.filter((p) => !p.negative).length
console.log(JSON.stringify({ probes: PARAPHRASE_PROBES.length, positives: pos, negatives: PARAPHRASE_PROBES.length - pos, pass, fails }, null, 1))
