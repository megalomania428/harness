// The stand scenario escalation 4 in the terminal RPC mode.
import assert from 'node:assert/strict'
import { observe, rpc, type Rpc, waitFor } from '../lib/harness.ts'
import {
  ESCALATION, MARKER, QUIET_MS, agentCalls, archHold, countOf, markerAnswer,
  moderatorIdle, promptRule
} from './helpers.ts'
// escalation 4: SIGKILL right after the interrupt line, then the reopen of the session.
async function killAfterInterrupt (s: Rpc): Promise<void> {
  const file = await s.sessionFile()
  s.play([
    promptRule,
    archHold,
    markerAnswer
  ])
  await s.startRun()
  await s.held('arch')
  await waitFor('the interrupt line', () => {
    if (!s.ledger().includes('надзор прерывает ход')) return undefined
    s.child.kill('SIGKILL')
    return true
  }, 480_000, 20)
  await s.exited()
  console.log('PI died, signal/code:', s.child.signalCode, s.child.exitCode)
  const key = s.agentKey('architect')
  const opens = s.opens()
  await s.restart(file)
  await s.reopened(opens)
  // The reconcile of the reopen runs after its ledger line: it pauses the run, or the
  // text of the watch goes out.
  const sentText = `${key}: текст надзора отправлен`
  const paused = await s.settled('the pause or the sent text', (state) => {
    if (state.paused !== undefined) return JSON.stringify(state.paused)
    return s.ledger().includes(sentText) ? '' : undefined
  }, 180_000)
  if (paused !== '') {
    console.log('PAUSED after the reopen:', paused)
    await s.send('/mega-slam continue')
  }
  await s.line(sentText, 180_000)
  await s.phase('waiting')
  await observe(QUIET_MS)
  const ledger = s.ledger()
  const sent = agentCalls(s).filter((call) => call.lastUser.includes(MARKER))
  assert.equal(sent.length, 1, 'the marker reaches the agent exactly once')
  assert.ok(countOf(ledger, /текст надзора отправлен/g) <= 1)
  assert.equal(moderatorIdle(s).length, 1, 'one request to the moderator')
}
rpc(
  import.meta.url,
  'escalation 4: SIGKILL after the interrupt',
  killAfterInterrupt,
  ESCALATION
)
