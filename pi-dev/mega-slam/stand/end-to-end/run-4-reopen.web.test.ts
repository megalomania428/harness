// cspell:ignore перезапустился
// The stand scenario end-to-end 4 in pi-web.
import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  askedOf, COORDINATOR, takenOutcome, toDone
} from '../coordinator/helpers.ts'
import { committed } from '../execution/helpers.ts'
import { EXEC_HEAD, jsonLines, REVIEW_HEAD, type Web, web } from '../lib/harness.ts'
import { assertOneSession, coordinator } from './helpers.ts'
const OTHER = 'reviewer/stand/worker:off'
// The regulation may ask for the last answer again: a turn that ended while no session
// was there to hear it.
const REPEAT = 'Регламент перезапустился'
type Sessions = Record<string, string | undefined>
const sessionsOf = (s: Web): Sessions =>
  Object.fromEntries(Object.entries(s.now().agents)
    .map(([key, agent]) => [key, agent.sessionKey]))
// The audit has a held turn before the core saves the session of its agent.
async function launched (s: Web): Promise<Sessions> {
  await s.settled('the sessions of the agents', (state) =>
    Object.values(state.agents).every((agent) => agent.sessionKey !== undefined))
  return sessionsOf(s)
}
// The provider writes its audit before the answer goes out; the session file has the
// answer only once the turn is over.
function turnEnded (s: Web, session: string): boolean {
  const name = readdirSync(s.fx.root, { recursive: true, encoding: 'utf8' })
    .find((file) => file.endsWith(`_${session}.jsonl`))
  if (name === undefined) return false
  const last = jsonLines<{ message?: { role?: string, stopReason?: string } }>(
    join(s.fx.root, name)).filter((entry) => entry.message !== undefined).at(-1)
  return last?.message?.role === 'assistant' && last.message.stopReason === 'stop'
}
function assertKept (s: Web, before: Sessions): void {
  const now = sessionsOf(s)
  for (const [key, session] of Object.entries(before)) {
    assert.equal(now[key], session, `the same session of ${key}`)
  }
}
// end-to-end 4: the regulation session closes on the last turn of stage 2, which ends
// meanwhile, so the reopened one passes to stage 3; it closes again on the first turn of
// the executor. The run goes on with the same agents.
async function reopen (s: Web): Promise<void> {
  const top = s.id
  const side = coordinator(s)
  s.play([
    ...side.rules,
    {
      id: 'rev-last',
      role: 'reviewer',
      model: 'lead',
      has: REVIEW_HEAD,
      phase: 'after',
      max: 1,
      hold: 'rev',
      dynamic: 'cycle-reviewer',
      kind: 'approve',
      first: 'worker'
    },
    {
      id: 'exec-first',
      role: 'executor',
      has: EXEC_HEAD,
      max: 1,
      hold: 'exec',
      dynamic: 'executor',
      kind: ''
    },
    ...toDone
  ])
  await side.launch()
  const peer = s.id
  await s.held('rev', 180_000)
  const file = (name: string): string => join(s.dir(), name)
  const reviewed = { verdict: 'APPROVED', path: file('review-2-01-lead.md') }
  const executed = {
    status: 'DONE',
    summary: 'стенд: исполнено',
    report_path: file('report-executor-01.md')
  }
  s.script([
    { id: 'rev-repeat', role: 'reviewer', has: REPEAT, json: reviewed },
    { id: 'exec-repeat', role: 'executor', has: REPEAT, json: executed },
    ...s.rules()
  ])
  await s.settled('the answer of the other reviewer', (state) =>
    state.agents[OTHER] !== undefined && state.agents[OTHER].pending === undefined)
  const onReview = await launched(s)
  let opens = s.opens()
  const before = opens
  await s.close(peer)
  s.release('rev')
  const lead = Object.entries(onReview)
    .find(([key]) => key.startsWith('reviewer/stand/lead'))?.[1] ?? ''
  assert.notEqual(lead, '', 'the session of the held reviewer')
  await s.until('the end of the last turn of stage 2', () => turnEnded(s, lead), 60_000)
  await s.open(peer)
  await s.reopened(opens)
  await s.held('exec', 180_000)
  assertKept(s, onReview)
  // pi-web may open the closed parent of an ended turn itself, before the open above.
  const parts = s.ledger().split('сессия регламента открыта')
  const exit = 'этап spec-review: выход'
  assert.ok(!parts.slice(0, before + 1).join('').includes(exit),
    'no exit before the reopening')
  assert.ok(parts.slice(before + 1).join('').includes(exit),
    'the reopened session leaves stage 2')
  const onExecution = await launched(s)
  opens = s.opens()
  await s.close(peer)
  await s.open(peer)
  await s.reopened(opens)
  s.release('exec')
  await committed(s)
  await takenOutcome(s, top)
  assertKept(s, onExecution)
  assertOneSession(s)
  assert.ok(!s.ledger().includes('пауза:'), 'no pause')
  assert.equal(askedOf(s, 'mega-slam.stall').length, 0, 'the run never stalls')
}
web(
  import.meta.url,
  'end-to-end 4: a run reopened between stages 2 and 3 keeps its agents',
  reopen,
  COORDINATOR
)
