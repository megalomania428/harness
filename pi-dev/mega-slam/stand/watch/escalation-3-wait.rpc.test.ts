// The stand scenario escalation 3 in the terminal RPC mode.
import assert from 'node:assert/strict'
import { IDLE_HEAD, type Rpc, rpc } from '../lib/harness.ts'
import type { Rule } from '../lib/provider.ts'
import {
  ESCALATION, MARKER, REMINDER, agentCalls, askLines, escalate, moderatorIdle, promptRule
} from './helpers.ts'
const waitRule: Rule = {
  id: 'mod-wait',
  role: 'moderator',
  has: IDLE_HEAD,
  max: 1,
  json: { decision: 'wait', reason: 'стенд: подождать' }
}
// escalation 3: wait first, the ask repeats after the threshold, then the prompt.
async function waitThenPrompt (s: Rpc): Promise<void> {
  await escalate(s, [waitRule, promptRule])
  const key = s.agentKey('architect')
  await s.line(`эскалация: ${key}: модератор – wait`, 120_000)
  const answeredAt = Date.now()
  await s.until('the second ask', () => askLines(s).length > 1, 400_000)
  const gap = Math.round((Date.now() - answeredAt) / 1000)
  console.log(`second ask ${String(gap)} s after the answer wait`)
  assert.ok(gap >= 175, `not earlier than idle_minutes: ${String(gap)} s`)
  await s.line(`${key}: текст надзора отправлен`, 120_000)
  await s.phase('waiting')
  const sent = agentCalls(s).filter((call) => call.lastUser.includes(MARKER))
  assert.equal(sent.length, 1)
  assert.ok(sent[0].lastUser.includes(REMINDER))
  assert.equal(moderatorIdle(s).length, 2)
  assert.equal(askLines(s).length, 2)
}
rpc(
  import.meta.url,
  'escalation 3: wait, a second ask, the prompt',
  waitThenPrompt,
  ESCALATION
)
