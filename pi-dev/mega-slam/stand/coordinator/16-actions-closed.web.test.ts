// The stand scenario coordinator 16 in pi-web.
import assert from 'node:assert/strict'
import { ARCH_HEAD, RESUMED, type Web, web } from '../lib/harness.ts'
import { COORDINATOR, openPeer, toolResults } from './helpers.ts'

const PAUSE = 'поставь прогон на паузу'
const CONTINUE = 'продолжи прогон'
const WAKE = 'the wake-up of the tool failed: the opening that peerAsk of pi-subagents ' +
  '0.69.0-p011 starts must go on after its peerCancel'

// coordinator 16: pause and continue by the tool reach a closed regulation session, which
// nothing but the tool opens.
async function closed (s: Web): Promise<void> {
  s.play([
    { id: 'arch-hold', role: 'architect', has: ARCH_HEAD, hold: 'arch', max: 1 },
    { id: 'arch-resumed', role: 'architect', has: RESUMED, hold: 'resumed' },
    {
      id: 'tool-pause',
      has: PAUSE,
      tool: { name: 'mega_slam', args: { action: 'pause' } }
    },
    {
      id: 'tool-continue',
      has: CONTINUE,
      tool: { name: 'mega_slam', args: { action: 'continue' } }
    },
    { id: 'pause-done', has: PAUSE, phase: 'after', text: 'на паузе' },
    { id: 'continue-done', has: CONTINUE, phase: 'after', text: 'продолжен' }
  ])
  const top = { id: s.id, file: s.sessionPath }
  const peer = await openPeer(s)
  await s.confirmSetup()
  await s.held('arch', 180_000)
  const act = async (prompt: string, rule: string, count: number): Promise<void> => {
    const opens = s.opens()
    await s.close(peer)
    await s.prompt(top.id, prompt)
    await s.reopened(opens).catch((error: unknown) => {
      throw new Error(`${WAKE}: ${String(error)}`)
    })
    const result = (await toolResults(s, top.file, count))[count - 1]
    assert.equal(result.isError, false, `${WAKE}: ${result.text}`)
    assert.ok(!result.text.includes('исхода за'), `${WAKE}: ${result.text}`)
    // A failed cancel leaves the question, which opens the session all the same.
    assert.ok(!result.text.includes('вопрос-будильник'), `${WAKE}: ${result.text}`)
    await s.until(`the end of the turn by ${rule}`, () =>
      s.calls().some((call) => call.rule === rule), 60_000)
  }
  await act(PAUSE, 'pause-done', 1)
  await s.paused()
  await s.line(`пауза: пауза координатором ${top.id}`)
  await act(CONTINUE, 'continue-done', 2)
  await s.line(`продолжение прогона координатором ${top.id}`)
  await s.held('resumed', 60_000)
  assert.equal(s.now().paused, undefined)
  s.ownTurns = 4
}

web(import.meta.url, 'coordinator 16: the tool acts on a closed regulation session',
  closed, COORDINATOR)
