// The stand scenario coordinator 10 in pi-web.
import assert from 'node:assert/strict'
import { type Web, web } from '../lib/harness.ts'
import {
  COORDINATOR, askThenSpec, coordinatorAnswers, forkSession, inspected, noteCard,
  openPeer, peerEvents, reviewersHeld
} from './helpers.ts'

const TURN = 'контрольный ход прежнего координатора'
const NOTE = 'Сессия отвязана от прогона'

// coordinator 10: a fork of the coordinator binds itself by the command; the former
// coordinator gets the card, which the next request of its model does not carry.
async function attach (s: Web): Promise<void> {
  s.play([
    ...askThenSpec.map((rule) =>
      rule.id === 'arch-ask' ? { ...rule, hold: 'arch' } : rule),
    { id: 'coord-turn', has: TURN, probe: [TURN, NOTE], text: 'ход сделан' },
    ...coordinatorAnswers()
  ])
  const top = { id: s.id, file: s.sessionPath }
  await openPeer(s)
  await s.confirmSetup()
  await s.held('arch', 180_000)
  const fork = await forkSession(s, top.id)
  const { runRel } = s.now()
  await s.command(fork.id, `/mega-slam attach ${runRel}`)
  await s.seen(fork.id, `запрос привязки к прогону ${runRel} отправлен`)
  const { coordinator } = await s.settled('the bound fork', (state) =>
    state.coordinator?.sessionId === fork.id && state, 60_000)
  assert.equal(coordinator?.sessionFile, fork.path)
  await noteCard(s, fork.path, `Сессия привязана к прогону ${runRel}`)
  // The fork took the runtime of the former coordinator, which gets its card once open.
  await s.open(top.id)
  const card = await noteCard(s, top.file, `${NOTE} ${runRel}`)
  assert.ok(card.includes(`новый координатор ${fork.id}`), card)
  await s.prompt(top.id, TURN)
  const turn = await s.until('the turn of the former coordinator', () =>
    s.calls().find((call) => call.rule === 'coord-turn'), 60_000)
  assert.deepEqual(turn.probed, [TURN], 'the request has the prompt and no card')
  s.ownTurns = 1
  s.release('arch')
  await inspected(s)
  const asks = peerEvents(s, 'subagent:peer-request')
    .filter((line) => line.data.interview?.type === 'mega-slam.questions')
  assert.deepEqual(asks.map((line) => line.sessionId), [fork.id])
  assert.ok(s.file('decisions.md').includes('   - Ответ координатора: selected b'))
  await reviewersHeld(s)
}

web(import.meta.url, 'coordinator 10: a fork of the coordinator binds itself', attach,
  COORDINATOR)
