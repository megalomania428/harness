// cspell:ignore сводка
// The stand scenario end-to-end 3 in pi-web.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import {
  askedOf, COORDINATOR, takenOutcome, toDone
} from '../coordinator/helpers.ts'
import { committed } from '../execution/helpers.ts'
import { EXEC_HEAD, standSetup, type Web, web } from '../lib/harness.ts'
import { MARKER, moderatorIdle, promptRule } from '../watch/helpers.ts'
import { assertOneSession, coordinator } from './helpers.ts'
// end-to-end 3: the provider of the executor falls silent once its files are written;
// the moderator is raised and its prompt brings the same executor to its answer.
async function stalled (s: Web): Promise<void> {
  const top = s.id
  const side = coordinator(s)
  s.play([
    ...side.rules,
    promptRule,
    {
      id: 'exec-hold',
      role: 'executor',
      has: EXEC_HEAD,
      phase: 'after',
      hold: 'exec',
      max: 1
    },
    ...toDone
  ])
  await side.launch()
  await s.held('exec', 300_000)
  // The prompt of the moderator names no paths, so the answer gets them here.
  const answer = {
    status: 'DONE',
    summary: 'стенд: исполнено',
    report_path: join(s.dir(), 'report-executor-01.md')
  }
  s.script([
    { id: 'exec-marker', role: 'executor', has: MARKER, json: answer }, ...s.rules()
  ])
  const key = s.agentKey('executor')
  const session = await s.settled('the session of the executor', (state) =>
    state.agents[key]?.sessionKey)
  assert.equal(s.now().stage?.id, 'execution')
  await s.line(`эскалация: ${key}, запуск`, 480_000)
  await s.line(`${key}: текст надзора отправлен`, 120_000)
  await committed(s)
  await takenOutcome(s, top)
  const ledger = s.ledger()
  const summaries = ledger.split('\n').filter((line) =>
    line.includes(`эскалация: ${key}, запуск`) && line.includes('модератору сводка'))
  assert.equal(summaries.length, 1, 'one escalation')
  assert.equal(moderatorIdle(s).length, 1, 'one request to the moderator')
  assert.ok(!ledger.includes('пауза:'), 'no pause')
  assert.equal(askedOf(s, 'mega-slam.stall').length, 0, 'the run never stalls')
  assert.equal(s.now().agents[key].sessionKey, session, 'the same executor')
  assertOneSession(s)
}
web(
  import.meta.url,
  'end-to-end 3: a silent provider of the executor raises the moderator',
  stalled,
  { ...COORDINATOR, setup: standSetup({ idle: 3 }) }
)
