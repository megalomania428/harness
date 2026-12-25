// cspell:ignore subagents
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { EventBus } from '@earendil-works/pi-coding-agent'
import {
  COMPLETE_EVENT, parseCompletion, RPC_REPLY, RPC_REQUEST, RpcError, statusActivity,
  subagentsClient
} from '../src/core/rpc.ts'
import { fakeBus as bus } from './run-builder.ts'
// A bus where pi-subagents answers every request with the reply the test gives.
function answering (reply: (method: string, params: unknown) => unknown): EventBus {
  const events = bus()
  events.on(RPC_REQUEST, (raw) => {
    const request = raw as { requestId: string, method: string, params?: unknown }
    events.emit(`${RPC_REPLY}${request.requestId}`, reply(request.method, request.params))
  })
  return events
}
void test('spawn and resume are caller-owned, give the run and the session', async () => {
  const seen: unknown[] = []
  const events = answering((method, params) => {
    seen.push({ method, params })
    const details = method === 'spawn'
      ? { runId: 'r1', webAsync: { sessionId: 's1' } }
      : { asyncId: 'r2' }
    return { success: true, data: { text: 'ok', details } }
  })
  const client = subagentsClient(events)
  assert.deepEqual(await client.spawn('mega-slam-scout', 'task', 'a/b:high'),
    { runId: 'r1', sessionKey: 's1' })
  // The terminal answers a resume with a new run, which takes the control from then on.
  assert.deepEqual(await client.resume('s1', 'next'), { runId: 'r2', sessionKey: 'r2' })
  assert.deepEqual(seen, [
    {
      method: 'spawn',
      params: {
        agent: 'mega-slam-scout',
        task: 'task',
        model: 'a/b:high',
        callerOwned: true,
        acceptance: false
      }
    },
    { method: 'resume', params: { id: 's1', message: 'next', callerOwned: true } }
  ])
})
void test('the turns of status keep the cache tokens of a turn', async () => {
  const client = subagentsClient(answering(() => ({
    success: true,
    data: {
      text: '',
      details: {
        turns: {
          total: 1,
          items: [{
            number: 3,
            tokens: { input: 6, output: 9, cacheRead: 20, cacheWrite: 4 }
          }]
        }
      }
    }
  })))
  const turns = await client.turns('s1', 5)
  assert.deepEqual(turns.items[0]?.tokens,
    { input: 6, output: 9, cacheRead: 20, cacheWrite: 4 })
})
void test('a refusal, a tool error and silence of pi-subagents are errors', async () => {
  const refused = subagentsClient(answering(() =>
    ({ success: false, error: { code: 'invalid_state', message: 'child is running' } })))
  await assert.rejects(refused.resume('s', 'm'), (error: unknown) =>
    error instanceof RpcError && error.code === 'invalid_state')
  const failed = subagentsClient(answering(() =>
    ({ success: true, data: { isError: true, content: [{ type: 'text', text: 'bad' }] } })
  ))
  await assert.rejects(failed.status('s'), /bad/)
  const silent = subagentsClient(bus(), 20)
  await assert.rejects(silent.ping(), (error: unknown) =>
    error instanceof RpcError && error.code === 'timeout')
})
void test('completions of both hosts parse into one shape', () => {
  const events = bus()
  const got: unknown[] = []
  subagentsClient(events).onComplete((completion) => got.push(completion))
  events.emit(COMPLETE_EVENT, {
    runId: 'r1', success: true, state: 'complete', results: [{ output: 'out' }]
  })
  events.emit(COMPLETE_EVENT,
    { id: 'r2', success: false, summary: 'sum', interrupted: true })
  events.emit(COMPLETE_EVENT, { nothing: true })
  assert.deepEqual(got, [
    { runId: 'r1', success: true, state: 'complete', interrupted: false, output: 'out' },
    { runId: 'r2', success: false, state: '', interrupted: true, output: 'sum' }
  ])
  assert.equal(parseCompletion({ runId: 'r', state: 'paused' })?.interrupted, true)
})
void test('the status texts of pi-web and the terminal tell running from idle', () => {
  assert.equal(statusActivity('c (run r): task running; session running, 3'), 'running')
  assert.equal(statusActivity('c: task settled; session idle, 4 messages'), 'idle')
  assert.equal(statusActivity('Run r\nState: running'), 'running')
  assert.equal(statusActivity('Run r\nstatus: complete'), 'idle')
  assert.equal(statusActivity('Run r\nState: paused'), 'interrupted')
  assert.equal(statusActivity('c (run r): task aborted; last turn aborted at t; ' +
    'session idle, 4 messages'), 'interrupted')
  assert.equal(statusActivity('something else'), 'unknown')
})
