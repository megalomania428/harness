// The stand scenario end-to-end 2 in pi-web.
import assert from 'node:assert/strict'
import { askedOf, COORDINATOR, takenOutcome } from '../coordinator/helpers.ts'
import { type Web, web } from '../lib/harness.ts'
import { coordinator, endToEnd } from './helpers.ts'
// end-to-end 2: the run of end-to-end 1 opened by a coordinator, which answers its
// questions, amends its task by the tool and gets its outcome.
async function coordinated (s: Web): Promise<void> {
  const top = s.id
  await endToEnd(s, coordinator(s))
  await takenOutcome(s, top)
  assert.equal(askedOf(s, 'mega-slam.questions').length, 2, 'both question sets')
  assert.equal(askedOf(s, 'mega-slam.stall').length, 0, 'the run never stalls')
  const decisions = s.file('decisions.md')
  assert.ok(!decisions.includes('Ответ пользователя'), decisions)
  assert.equal(s.now().coordinator?.sessionId, top)
}
web(
  import.meta.url,
  'end-to-end 2: a coordinator leads the run from the plan to the commit',
  coordinated,
  COORDINATOR
)
