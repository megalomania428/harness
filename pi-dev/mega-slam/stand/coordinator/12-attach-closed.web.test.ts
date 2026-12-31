// The stand scenario coordinator 12 in pi-web.
import assert from 'node:assert/strict'
import { type Web, web } from '../lib/harness.ts'
import {
  COORDINATOR, askThenSpec, coordinatorAnswers, forkSession, inspected, noteCard,
  openPeer, peerEvents, reviewersHeld
} from './helpers.ts'

// coordinator 12: the request of a fork waits for the closed regulation session, which
// takes it as it opens, and the open question goes to the fork. The former coordinator
// closed with the fork; its own copy of the question opens it, and its model is held
// until the fork has answered.
async function closed (s: Web): Promise<void> {
  s.play([
    ...askThenSpec.map((rule) =>
      rule.id === 'arch-ask' ? { ...rule, hold: 'arch' } : rule),
    { id: 'former', has: 'mega-slam.questions', max: 1, hold: 'former', text: 'поздно' },
    ...coordinatorAnswers()
  ])
  const top = s.id
  const peer = await openPeer(s)
  await s.confirmSetup()
  await s.held('arch', 180_000)
  const fork = await forkSession(s, top)
  s.release('arch')
  await s.line(`вопрос координатору ${top}:`, 60_000)
  await s.held('former', 60_000)
  // A held turn counts against max only once it answers: without this the fork, asked
  // the same question, would be held too.
  s.script(s.rules().filter((rule) => rule.id !== 'former'))
  const { runRel } = s.now()
  const opens = s.opens()
  await s.close(peer)
  await s.command(fork.id, `/mega-slam attach ${runRel}`)
  await s.seen(fork.id, `запрос привязки к прогону ${runRel} отправлен`)
  assert.equal(s.now().coordinator?.sessionId, top, 'nobody took the request yet')
  await s.open(peer)
  await s.reopened(opens)
  await s.settled('the bound fork', (state) =>
    state.coordinator?.sessionId === fork.id, 60_000)
  await noteCard(s, fork.path, `Сессия привязана к прогону ${runRel}`)
  await inspected(s)
  const asks = peerEvents(s, 'subagent:peer-request')
    .filter((line) => line.data.interview?.type === 'mega-slam.questions')
  assert.deepEqual(asks.map((line) => line.sessionId), [top, fork.id])
  assert.ok(s.file('decisions.md').includes('   - Ответ координатора: selected b'))
  s.release('former')
  await s.until('the end of the turn of the former coordinator', () =>
    s.calls().some((call) => call.rule === 'former'), 60_000)
  await reviewersHeld(s)
}

web(import.meta.url, 'coordinator 12: a closed regulation session binds a fork later',
  closed, COORDINATOR)
