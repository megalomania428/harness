// cspell:ignore subagents промпт
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Turn } from '../src/core/rpc.ts'
import type { WatchHost } from '../src/core/run.ts'
import type { RequestSpec } from '../src/core/stage.ts'
import { newRunState, type AgentRecord, type Escalation } from '../src/core/state.ts'
import { escalationWatch } from '../src/watch/escalation.ts'
import { FakeSubagents, validSetup, WORKER } from './run-builder.ts'
const KEY = `scout/${WORKER}`
const PURPOSE = `watch:idle:${KEY}`
const START = Date.parse('2099-01-01T00:00:00.000Z')
function at (minutes: number): string {
  return new Date(START + minutes * 60_000).toISOString()
}
function agent (runId: string): AgentRecord {
  return {
    key: KEY,
    role: 'scout',
    model: WORKER,
    sessionKey: `session-${runId}`,
    runIds: [runId],
    notes: [],
    pending: {
      operationId: `op-${runId}`,
      stage: 'inspection',
      purpose: 'stub',
      answer: { stage: 'watch', name: 'moderator-idle' },
      assignmentPath: '/run/assignment.md',
      sentAt: at(0),
      runId,
      launchedAt: at(0),
      corrections: 0,
      failures: 0
    }
  }
}
interface TestHost {
  host: WatchHost
  subagents: FakeSubagents
  lines: string[]
  saves: number[]
  interrupts: string[]
  requests: RequestSpec[]
  pauses: string[]
}
// An agent idle since minute 0 in an open episode, an escalation in the given status
// and the clock at minute 5; interrupt answers with the given result.
function testHost (
  status: Escalation['status'], interrupted = true
): TestHost {
  const subagents = new FakeSubagents()
  const lines: string[] = []
  const saves: number[] = []
  const interrupts: string[] = []
  const requests: RequestSpec[] = []
  const pauses: string[] = []
  const state = newRunState({
    runRel: 'owner/repo/20990101-01-test',
    runDir: '/run',
    specsRepo: '/specs',
    mainDir: '/main',
    sessionId: 'session-test',
    task: { argument: 'тест' },
    slug: 'test',
    sessionModel: 'fake/lead:high'
  })
  state.setup = validSetup({ idle_minutes: 3 })
  state.agents[KEY] = agent('run-1')
  state.watch = {
    episodes: { [KEY]: { runId: 'run-1', start: at(0), detectedAt: at(4), tool: '' } },
    escalations: {
      [KEY]: { runId: 'run-1', start: at(0), status, at: at(4), turns: 5 }
    }
  }
  subagents.setActivity({ lastActivityAt: at(0) })
  const host: WatchHost = {
    state,
    ledger: { path: '/run/ledger.md', event: async (text) => { lines.push(text) } },
    rpc: subagents,
    now: () => new Date(at(5)),
    save: async () => { saves.push(lines.length) },
    interrupt: async (key) => { interrupts.push(key); return interrupted },
    request: async (spec) => { requests.push(spec) },
    pause: async (reason) => { pauses.push(reason) }
  }
  return { host, subagents, lines, saves, interrupts, requests, pauses }
}
async function answer (run: TestHost, value: Record<string, string>): Promise<void> {
  const taken = await escalationWatch().answered?.(run.host, {
    agentKey: 'moderator/fake/lead:high',
    role: 'moderator',
    model: 'fake/lead:high',
    purpose: PURPOSE,
    value,
    text: ''
  })
  assert.equal(taken, true)
}
const PROMPT = { decision: 'prompt', reason: 'завис', prompt: 'МАРКЕР' }
void test('a prompt saved before a crash interrupts the turn on the next tick',
  async () => {
    const run = testHost('prompting')
    await escalationWatch().tick(run.host)
    assert.deepEqual(run.interrupts, [KEY])
    assert.equal(run.host.state.watch?.escalations?.[KEY]?.status, 'prompting')
    const failed = testHost('prompting', false)
    await escalationWatch().tick(failed.host)
    assert.deepEqual(failed.interrupts, [KEY])
    assert.equal(failed.host.state.watch?.escalations?.[KEY]?.status, 'waiting')
    assert.equal(failed.requests.length, 0)
    assert.ok(failed.lines.some((line) =>
      line.includes('промпт модератора не отправлен')))
    // The agent went on before the restart: a late interrupt would break its turn.
    const moved = testHost('prompting')
    moved.subagents.setActivity({ lastActivityAt: at(4.5) })
    await escalationWatch().tick(moved.host)
    assert.deepEqual(moved.interrupts, [])
    assert.equal(moved.host.state.watch?.escalations?.[KEY]?.status, 'waiting')
    assert.ok(moved.lines.some((line) =>
      line.endsWith('агент продолжил сам, промпт не отправлен')))
    const unknown = testHost('prompting')
    unknown.subagents.activityError = new Error('no status')
    await escalationWatch().tick(unknown.host)
    assert.deepEqual(unknown.interrupts, [])
    assert.equal(unknown.host.state.watch?.escalations?.[KEY]?.status, 'waiting')
  })
void test('an agent active after the start of its episode is not interrupted',
  async () => {
    const run = testHost('asked')
    run.subagents.setActivity({ lastActivityAt: at(4.5) })
    await answer(run, PROMPT)
    assert.deepEqual(run.interrupts, [])
    assert.ok(run.lines.some((line) =>
      line.endsWith('агент продолжил сам, промпт не отправлен')))
    assert.equal(run.host.state.watch?.escalations?.[KEY]?.status, 'waiting')
    // The watch has not closed the episode yet: the next tick asks nothing of it.
    await escalationWatch().tick(run.host)
    assert.equal(run.requests.length, 0)
    const ended = testHost('asked')
    ended.subagents.setActivity({ state: 'complete' })
    await answer(ended, PROMPT)
    assert.deepEqual(ended.interrupts, [])
  })
void test('an answer without a status reply leaves the agent alone and waits',
  async () => {
    const run = testHost('asked')
    run.subagents.activityError = new Error('no status')
    await answer(run, PROMPT)
    assert.deepEqual(run.interrupts, [])
    assert.equal(run.host.state.watch?.escalations?.[KEY]?.status, 'waiting')
    assert.ok(run.lines.some((line) => line.includes('состояние агента неизвестно')))
  })
void test('a stopped moderator gets no escalation and the ledger says so once',
  async () => {
    const run = testHost('asked')
    const episodes = run.host.state.watch?.episodes ?? {}
    run.host.state.watch = { episodes, escalations: {} }
    run.host.state.agents['moderator/fake/lead:high'] = {
      key: 'moderator/fake/lead:high',
      role: 'moderator',
      model: 'fake/lead:high',
      runIds: [],
      notes: [],
      retired: true
    }
    await escalationWatch().tick(run.host)
    await escalationWatch().tick(run.host)
    assert.equal(run.requests.length, 0)
    assert.equal(run.lines.filter((line) =>
      line.endsWith('модератор остановлен, эскалации нет')).length, 1)
  })
void test('the prompt resumes the interrupted turn and leaves the save to the core',
  async () => {
    const run = testHost('prompting')
    const escalation: Escalation = {
      runId: 'run-1',
      start: at(0),
      status: 'prompting',
      at: at(4),
      turns: 5,
      reason: 'завис',
      prompt: 'МАРКЕР'
    }
    run.host.state.watch = { episodes: {}, escalations: { [KEY]: escalation } }
    const prompt = await escalationWatch().resumeText?.(run.host, KEY)
    assert.ok(prompt?.startsWith('МАРКЕР\n\n') === true)
    assert.equal(run.host.state.watch?.escalations?.[KEY], undefined)
    assert.deepEqual(run.saves, [])
    // The turn of another run is no turn the prompt was for.
    const pending = run.host.state.agents[KEY].pending
    assert.ok(pending !== undefined)
    pending.runId = 'run-2'
    run.host.state.watch.escalations = { [KEY]: escalation }
    assert.equal(await escalationWatch().resumeText?.(run.host, KEY), undefined)
  })
void test('a prompt for a turn a pause interrupted waits for continue to resume it',
  async () => {
    const run = testHost('asked')
    const pending = run.host.state.agents[KEY].pending
    assert.ok(pending !== undefined)
    pending.interrupted = true
    run.host.state.watch = { ...run.host.state.watch, episodes: {} }
    run.subagents.setActivity({ state: 'paused' })
    await answer(run, PROMPT)
    assert.deepEqual(run.interrupts, [])
    assert.equal(run.host.state.watch?.escalations?.[KEY]?.status, 'prompting')
    const prompt = await escalationWatch().resumeText?.(run.host, KEY)
    assert.ok(prompt?.startsWith('МАРКЕР\n\n') === true)
    const waited = testHost('asked')
    const held = waited.host.state.agents[KEY].pending
    assert.ok(held !== undefined)
    held.pauseFor = 'run-1'
    await answer(waited, { decision: 'wait', reason: 'пусть' })
    assert.ok(waited.lines.some((line) => line.includes('ход прерван паузой')))
    assert.equal(waited.host.state.watch?.escalations?.[KEY], undefined)
  })
void test('a turn a pause took over keeps the prompt without a status reply',
  async () => {
    const run = testHost('asked')
    const pending = run.host.state.agents[KEY].pending
    assert.ok(pending !== undefined)
    pending.pauseFor = 'run-1'
    run.host.state.watch = { ...run.host.state.watch, episodes: {} }
    run.subagents.activityError = new Error('no status')
    await answer(run, PROMPT)
    assert.equal(run.host.state.watch?.escalations?.[KEY]?.status, 'prompting')
    assert.ok(!run.lines.some((line) => line.includes('состояние агента неизвестно')))
    // Continue came before the interrupt of the pause landed: the core resumes the turn.
    await escalationWatch().tick(run.host)
    assert.deepEqual(run.interrupts, [])
    assert.equal(run.host.state.watch?.escalations?.[KEY]?.status, 'prompting')
    assert.ok(!run.lines.some((line) =>
      line.includes('промпт модератора не отправлен')))
    const prompt = await escalationWatch().resumeText?.(run.host, KEY)
    assert.ok(prompt?.startsWith('МАРКЕР\n\n') === true)
    const interrupted = testHost('prompting')
    const held = interrupted.host.state.agents[KEY].pending
    assert.ok(held !== undefined)
    held.interrupted = true
    await escalationWatch().tick(interrupted.host)
    assert.deepEqual(interrupted.interrupts, [])
    assert.equal(interrupted.host.state.watch?.escalations?.[KEY]?.status, 'prompting')
  })
void test('an answer names a dropped request or a question to the human', async () => {
  const dropped = testHost('asked')
  dropped.host.state.agents[KEY].intent = 'drop'
  await answer(dropped, PROMPT)
  assert.ok(dropped.lines.some((line) => line.includes('запрос агента снят')))
  const asking = testHost('asked')
  const pending = asking.host.state.agents[KEY].pending
  assert.ok(pending !== undefined)
  pending.asking = true
  pending.pauseFor = 'run-1'
  await answer(asking, PROMPT)
  assert.ok(asking.lines.some((line) => line.includes('агент ждёт ответов человека')))
  assert.equal(asking.host.state.watch?.escalations?.[KEY], undefined)
  // A dropped request whose turn ended has no pending request left.
  const closed = testHost('asked')
  closed.host.state.agents[KEY].pending = undefined
  closed.subagents.activityError = new Error('no session')
  await answer(closed, PROMPT)
  assert.ok(closed.lines.some((line) => line.includes('запрос агента закрыт')))
  assert.ok(!closed.lines.some((line) => line.includes('состояние агента неизвестно')))
  const held = testHost('asked')
  const done = held.host.state.agents[KEY].pending
  assert.ok(done !== undefined)
  done.held = { success: true, state: 'complete', output: '' }
  held.subagents.activityError = new Error('no status')
  await answer(held, PROMPT)
  assert.ok(held.lines.some((line) => line.includes('ход агента закончился в паузе')))
  assert.ok(!held.lines.some((line) => line.includes('состояние агента неизвестно')))
  assert.deepEqual([
    ...dropped.interrupts, ...asking.interrupts, ...closed.interrupts, ...held.interrupts
  ], [])
})
void test('details read the status once and ask for more turns', async () => {
  const run = testHost('asked')
  // Turns go out while the status still waits: the queue waits for one limit only.
  let open = (): void => undefined
  run.subagents.activityGate = new Promise<void>((resolve) => {
    open = () => { resolve() }
  })
  const answering = answer(run, { decision: 'details', reason: 'мало' })
  await new Promise((resolve) => setImmediate(resolve))
  assert.ok(run.subagents.calls.some((call) => call.method === 'turns'))
  open()
  await answering
  const methods = run.subagents.calls.map((call) => call.method)
  assert.equal(methods.filter((method) => method === 'activity').length, 1)
  assert.deepEqual(run.subagents.calls.filter((call) => call.method === 'turns')
    .map((call) => call.text), ['15'])
  assert.equal(run.requests.length, 1)
  assert.equal(run.host.state.watch?.escalations?.[KEY]?.turns, 15)
})
void test('an answer after a pause closed the episode acts on the status alone',
  async () => {
    // The pause did not take the turn over: its interrupt failed or never went out.
    const run = testHost('asked')
    run.host.state.watch = { ...run.host.state.watch, episodes: {} }
    await answer(run, PROMPT)
    assert.deepEqual(run.interrupts, [KEY])
    assert.equal(run.host.state.watch?.escalations?.[KEY]?.status, 'prompting')
    assert.ok(!run.lines.some((line) => line.includes('агент продолжил сам')))
    const details = testHost('asked')
    details.host.state.watch = { ...details.host.state.watch, episodes: {} }
    await answer(details, { decision: 'details', reason: 'мало' })
    assert.equal(details.requests.length, 1)
    assert.equal(details.host.state.watch?.escalations?.[KEY]?.turns, 15)
  })
void test('a moderator stopped after a wait is told once in the ledger', async () => {
  const run = testHost('waiting')
  run.host.state.agents['moderator/fake/lead:high'] = {
    key: 'moderator/fake/lead:high',
    role: 'moderator',
    model: 'fake/lead:high',
    runIds: [],
    notes: [],
    retired: true
  }
  await escalationWatch().tick(run.host)
  await escalationWatch().tick(run.host)
  assert.equal(run.requests.length, 0)
  assert.equal(run.lines.filter((line) =>
    line.endsWith('модератор остановлен, эскалации нет')).length, 1)
})
void test('a moderator stopped with the request queued is told at once', async () => {
  // The stop took the queued request off the outbox.
  const run = testHost('asked')
  run.host.state.agents['moderator/fake/lead:high'] = {
    key: 'moderator/fake/lead:high',
    role: 'moderator',
    model: 'fake/lead:high',
    runIds: [],
    notes: [],
    retired: true
  }
  await escalationWatch().tick(run.host)
  await escalationWatch().tick(run.host)
  assert.equal(run.requests.length, 0)
  assert.equal(run.lines.filter((line) =>
    line.endsWith('модератор остановлен, эскалации нет')).length, 1)
  assert.ok(!run.lines.some((line) => line.endsWith('запроса модератору нет, ' +
    'эскалация снята')))
  const escalation = run.host.state.watch?.escalations?.[KEY]
  assert.equal(escalation?.status, 'waiting')
  assert.equal(escalation?.stopped, true)
})
// A finished turn with the given uncached input and cache tokens.
function turn (
  number: number, input: number, cacheRead: number, cacheWrite: number
): Turn {
  return {
    number,
    startedAt: at(1),
    endedAt: at(1),
    stopReason: 'toolUse',
    text: '',
    tokens: { input, output: 10, cacheRead, cacheWrite },
    tools: [],
    toolsTruncated: false
  }
}
void test('a turn a stop ended instead of the interrupt gets no prompt', async () => {
  const run = testHost('prompting')
  run.subagents.setActivity({ state: 'stopped' })
  assert.equal(await escalationWatch().interrupted?.(run.host, KEY), true)
  assert.equal(run.host.state.watch?.escalations?.[KEY], undefined)
  assert.equal(run.host.state.agents[KEY].pending?.interrupted, true)
  assert.equal(run.pauses.length, 1)
  assert.ok(run.lines.some((line) =>
    line.endsWith('агент остановлен, промпт не отправлен')))
  // The interrupt of the watch ended the turn: the core resumes it with the prompt.
  const paused = testHost('prompting')
  paused.subagents.setActivity({ state: 'paused' })
  assert.equal(await escalationWatch().interrupted?.(paused.host, KEY), false)
  assert.equal(paused.host.state.watch?.escalations?.[KEY]?.status, 'prompting')
  assert.deepEqual(paused.pauses, [])
})
void test('a queued request of a closed episode leaves the queue', async () => {
  const run = testHost('asked')
  const spec: RequestSpec = {
    role: 'moderator',
    model: 'fake/lead:high',
    template: { stage: 'watch', name: 'moderator-idle' },
    data: { idle: '5', agent: KEY, summary: 'сводка' },
    purpose: PURPOSE
  }
  run.host.state.outbox = [{ kind: 'request', stage: 'watch', spec }]
  run.host.state.watch = { ...run.host.state.watch, episodes: {} }
  await escalationWatch().tick(run.host)
  assert.deepEqual(run.host.state.outbox, [])
  assert.equal(run.host.state.watch?.escalations?.[KEY], undefined)
  assert.ok(run.lines.some((line) => line.endsWith('запрос модератору снят')))
  // The episode is still open: the request waits for the moderator.
  const open = testHost('asked')
  open.host.state.outbox = [{ kind: 'request', stage: 'watch', spec }]
  await escalationWatch().tick(open.host)
  assert.equal(open.host.state.outbox?.length, 1)
  assert.equal(open.host.state.watch?.escalations?.[KEY]?.status, 'asked')
})
void test('the summary shows the growth of the context with the cached tokens',
  async () => {
    const run = testHost('asked')
    run.host.state.watch = { episodes: {}, ...run.host.state.watch, escalations: {} }
    run.subagents.turnsValue = {
      total: 2,
      items: [turn(1, 6, 20_000, 4994), turn(2, 6, 25_000, 494)]
    }
    await escalationWatch().tick(run.host)
    const summary = run.requests[0]?.data.summary ?? ''
    assert.ok(summary.includes('контекст 25000, из кэша 20000'))
    assert.ok(summary.includes('контекст 25500 (+500), из кэша 25000'))
  })
