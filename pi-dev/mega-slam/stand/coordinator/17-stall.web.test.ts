// The stand scenario coordinator 17 in pi-web.
import assert from 'node:assert/strict'
import { ARCH_HEAD, observe, RESUMED, type Web, web } from '../lib/harness.ts'
import { askedOf, COORDINATOR, openPeer } from './helpers.ts'
const STALL = 'mega-slam.stall'
// A second question would come with the reopen: a window after it.
const NO_SECOND_MS = 5000
// coordinator 17: a Stop pauses the run, the coordinator hears of it once, also across a
// reopening, and lifts the pause by its tool, which withdraws the question.
async function stall (s: Web): Promise<void> {
  s.play([
    { id: 'arch-hold', role: 'architect', has: ARCH_HEAD, hold: 'arch', max: 1 },
    { id: 'arch-resumed', role: 'architect', has: RESUMED, hold: 'resumed' },
    {
      id: 'coord-continue',
      has: STALL,
      max: 1,
      hold: 'stall',
      tool: { name: 'mega_slam', args: { action: 'continue' } }
    },
    { id: 'coord-continued', has: STALL, phase: 'after', text: 'прогон продолжен' }
  ])
  const top = s.id
  const peer = await openPeer(s)
  await s.confirmSetup()
  await s.held('arch', 180_000)
  await s.abort()
  await s.paused()
  await s.held('stall', 60_000)
  const opens = s.opens()
  await s.close(peer)
  await s.open(peer)
  await s.reopened(opens)
  await observe(NO_SECOND_MS)
  const asked = askedOf(s, STALL)
  assert.equal(asked.length, 1, 'one question for one pause')
  assert.equal(asked[0].sessionId, top)
  assert.ok(asked[0].data.message.includes('ход прерван человеком (Stop)'))
  s.release('stall')
  await s.line(`продолжение прогона координатором ${top}`, 60_000)
  await s.line(`вопрос координатору отменён (${asked[0].data.requestId})`, 60_000)
  await s.held('resumed', 60_000)
  assert.equal(s.now().paused, undefined)
  await s.until('the end of the turn of the coordinator', () =>
    s.calls().some((call) => call.rule === 'coord-continued'), 60_000)
}
web(import.meta.url, 'coordinator 17: a pause asks the coordinator once', stall,
  COORDINATOR)
