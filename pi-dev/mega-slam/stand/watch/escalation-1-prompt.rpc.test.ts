// cspell:ignore промпт
// The stand scenario escalation 1 in the terminal RPC mode.
import assert from 'node:assert/strict'
import { RESUMED, cut, observe, rpc, type Session } from '../lib/harness.ts'
import {
  CACHE_USAGE, ESCALATION, MARKER, QUIET_MS, REMINDER, agentCalls, askLines, countOf,
  escalate, moderatorIdle, promptRule
} from './helpers.ts'
// escalation 1 and 2: one ask, the prompt resumes the same session, no second line.
export async function promptFlow (s: Session): Promise<void> {
  await escalate(s, [promptRule])
  const key = s.agentKey('architect')
  const firstRun = /запуск (\S+),/.exec(askLines(s)[0])?.[1] ?? ''
  await s.line(`${key}: текст надзора отправлен`, 120_000)
  await s.phase('waiting')
  await observe(QUIET_MS)
  const ledger = s.ledger()
  assert.equal(askLines(s).length, 1, 'one escalation line per episode')
  assert.equal(moderatorIdle(s).length, 1, 'one request to the moderator')
  assert.ok(ledger.includes('надзор прерывает ход'))
  assert.ok(ledger.includes('ход прерван надзором'))
  assert.ok(ledger.includes(
    `эскалация: ${key}: модератор – prompt: стенд: агент завис; промпт: ${MARKER}`))
  assert.equal(countOf(ledger, /пауза:/g), 0, 'no pause line')
  assert.equal(s.now().paused, undefined)
  const sent = agentCalls(s).filter((call) => call.lastUser.includes(MARKER))
  const held = s.holds().find((hold) => hold.hold === 'arch')
  assert.equal(sent.length, 1, 'the marker reaches the agent once')
  assert.ok(sent[0].lastUser.includes(`Original run: ${firstRun}`) ||
    (sent[0].pid === held?.pid && sent[0].users > 1),
    `the same session: ${cut(sent[0].lastUser, 300)}`)
  assert.ok(sent[0].lastUser.includes(REMINDER), cut(sent[0].lastUser))
  assert.ok(!sent[0].lastUser.includes(RESUMED))
  assert.ok(sent[0].users > 1, 'a resume in the session, not a new one')
  assert.equal(countOf(ledger, /текст надзора отправлен/g), 1)
  const summary = moderatorIdle(s)[0].lastUser
  const toolLine = /ход \d+[^\n]*токены: контекст (\d+)[^\n]*из кэша (\d+)/.exec(summary)
  console.log('SUMMARY of the moderator:', cut(summary, 1500))
  assert.ok(toolLine !== null, 'the summary has a line of a turn with context and cache')
  const [context, cached] = [Number(toolLine[1]), Number(toolLine[2])]
  assert.equal(cached, CACHE_USAGE.cacheRead)
  const { input, cacheRead, cacheWrite } = CACHE_USAGE
  assert.equal(context, input + cacheRead + cacheWrite)
  assert.ok(summary.includes('bash'), 'the summary names the tool of the turn')
  assert.deepEqual(s.now().watch?.escalations ?? {}, {}, 'no escalation is left')
}
rpc(
  import.meta.url,
  'escalation 1: the prompt of the moderator resumes the agent',
  promptFlow,
  ESCALATION
)
