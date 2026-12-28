// The stand scenario coordinator 8 in pi-web.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { type Web, web } from '../lib/harness.ts'
import {
  COORDINATOR, askThenSpec, coordinatorAnswers, inspected, nextCoordinator, openPeer,
  peerEvents, reviewersHeld
} from './helpers.ts'
const TURN = 'контрольный ход прежнего координатора'
const NOTE = 'Сессия отвязана от прогона'
// coordinator 8: the command binds another session, the former coordinator gets the card,
// which the next request of its model does not carry.
async function change (s: Web): Promise<void> {
  s.play([
    ...askThenSpec.map((rule) =>
      rule.id === 'arch-ask' ? { ...rule, hold: 'arch' } : rule),
    { id: 'coord-turn', has: TURN, probe: [TURN, NOTE], text: 'ход сделан' },
    ...coordinatorAnswers()
  ])
  const top = { id: s.id, file: s.sessionPath }
  const peer = await openPeer(s)
  await s.confirmSetup()
  await s.held('arch', 180_000)
  const next = await nextCoordinator(s)
  await s.command(peer, `/mega-slam coordinator ${next.id}`)
  await s.seen(peer, ` – ${next.id}`)
  assert.equal(s.now().coordinator?.sessionId, next.id)
  assert.equal(s.now().coordinator?.sessionFile, next.path)
  const card = await s.until('the card of the former coordinator', () =>
    (existsSync(top.file) ? readFileSync(top.file, 'utf8') : '').split('\n')
      .find((line) => line.includes('pi-subagents.peer-note')), 60_000)
  assert.ok(card.includes(`${NOTE} ${s.now().runRel}`), card)
  assert.ok(card.includes(`новый координатор ${next.id}`), card)
  await s.prompt(top.id, TURN)
  const turn = await s.until('the turn of the former coordinator', () =>
    s.calls().find((call) => call.rule === 'coord-turn'), 60_000)
  assert.deepEqual(turn.probed, [TURN], 'the request has the prompt and no card')
  s.ownTurns = 1
  s.release('arch')
  await inspected(s)
  const asks = peerEvents(s, 'subagent:peer-request')
    .filter((line) => line.data.interview?.type === 'mega-slam.questions')
  assert.deepEqual(asks.map((line) => line.sessionId), [next.id])
  assert.ok(s.file('decisions.md').includes('   - Ответ координатора: selected b'))
  await reviewersHeld(s)
}
web(import.meta.url, 'coordinator 8: the command changes the coordinator', change,
  COORDINATOR)
