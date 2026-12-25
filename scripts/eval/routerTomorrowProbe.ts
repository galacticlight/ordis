// Router "tomorrow" probe (OAEL-8 QA rounds 2-3). Prints one line per utterance: due time in America/Los_Angeles,
// label, and task count from handleHabitatTurn. Fixed clock 2026-06-15 10:00 PT.
// Run: npx vite-node --config vitest.config.ts scripts/eval/routerTomorrowProbe.ts
import { createMemory } from '../../src/shared/memory/operatorMemory'
import { handleHabitatTurn, parseSchedule } from '../../src/shared/habitat/tasks'

const NOW = Date.parse('2026-06-15T10:00:00-07:00')

export const CASES: readonly string[] = [
  // QA 36acba40 M-1
  "remind me at 3pm about tomorrow's meeting",
  'remind me at 3pm not tomorrow but today',
  'remind me at 3pm the day after tomorrow to call',
  "remind me at 3pm tomorrow for tomorrow's meeting",
  // QA 0593790 L-3
  'remind me at 3pm about the tomorrow show',
  'remind me at 3pm for the tomorrow show',
  "remind me at 3pm don't remind me tomorrow",
  "remind me at 3pm don't schedule it tomorrow",
  'remind me at 3pm, not, tomorrow',
  'do not remind me at 3pm tomorrow',
  // QA ab6299c M-1
  "I can't wait, remind me at 3pm tomorrow",
  'no worries, remind me at 3pm tomorrow',
  'no problem, remind me at 3pm tomorrow',
  'remind me at 3pm no, tomorrow is fine',
  // QA ab6299c L-1
  'remind me at 3pm about tomorrow show',
  'remind me at 3pm about a tomorrow show',
  'remind me at 3pm about my tomorrow show',
  'remind me at 3pm about this tomorrow show',
  'remind me at 3pm about that tomorrow show',
  'remind me at 3pm about an tomorrow event',
  // must keep working
  'remind me about tomorrow',
  'remind me tomorrow about the show',
  'remind me at 3pm about tomorrow',
  'remind me at 3pm tomorrow about the show',
  // genuine 8a
  'remind me at 3pm tomorrow to call mom',
  'remind me to call mom at 3pm tomorrow',
  'remind me tomorrow to call mom at 3pm',
  'remind me at 3pm tomorrow',
  'remind me tomorrow at 3pm',
  'wake me up at 7am tomorrow',
  'wake me tomorrow at 7am',
  'set an alarm for tomorrow at 7am',
  'remind me at 9am tomorrow morning',
  'hey Ordis, set an alarm at 6:30am tomorrow',
  'set a timer for tomorrow at 9am',
  'REMIND ME AT 3PM TOMORROW',
  'remind me at 3pm tomorrow.',
  'remind me at 3pm tomorrow tomorrow',
  "don't let me forget to call mom at 3pm tomorrow",
  'remind me at 3pm tomorrow, not friday',
  'remind me at 3pm tomorrow about the meeting',
  'remind me at 3pm tomorrow please',
  'remind me at 3pm tomorrow morning',
  'wake me up tomorrow at 7am',
  'alert me at 3pm tomorrow',
  'never mind, remind me at 3pm tomorrow',
  // other earlier cases
  'remind me at 3pm not tomorrow',
  "remind me at 3pm for tomorrow's meeting",
  'the day after tomorrow',
  'remind me at 3pm about the tomorrowland festival',
  'remind me at 3pm tomorrow to not forget the keys',
  // QA ab6299c unaffected / extra scope checks
  'cannot attend, remind me at 3pm tomorrow',
  'nothing urgent, remind me at 3pm tomorrow',
  'know what, remind me at 3pm tomorrow',
  'remind me at 3pm tomorrow, not today',
  'remind me at 3pm tomorrow, no',
  'no rush, remind me at 3pm tomorrow',
  'not bad, remind me at 3pm tomorrow',
  "I can't wait remind me at 3pm tomorrow",
  'no worries remind me at 3pm tomorrow',
  "don't remind me, tomorrow",
  'remind me at 3pm never tomorrow',
  'remind me at 3pm, never, tomorrow',
  'no, remind me at 3pm tomorrow',
  'actually no, remind me at 3pm tomorrow',
  'remind me at 3pm about the tomorrow morning show',
  'set an alarm for tomorrow at 7am please',
  'remind me at 3pm for tomorrow show'
]

for (const c of CASES) {
  const p = parseSchedule(c, NOW)
  const d = p
    ? new Date(p.dueAt).toLocaleString('en-US', {
        timeZone: 'America/Los_Angeles',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit'
      })
    : 'null'
  const t = handleHabitatTurn({ text: c, memory: createMemory(), tasks: [], now: NOW })
  console.log(JSON.stringify(c) + ' => ' + d + ' | ' + (p?.prompt ?? '') + ' | tasks=' + t.tasks.length)
}
