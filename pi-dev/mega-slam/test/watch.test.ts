// cspell:ignore subagents
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { WatchHost } from '../src/core/run.ts'
import { newRunState, type AgentRecord } from '../src/core/state.ts'
import { idleWatch } from '../src/watch/index.ts'
import { FakeSubagents, validSetup, WORKER } from './run-builder.ts'
const KEY = `scout/${WORKER}`
const OTHER = `expert/${WORKER}`
const START = Date.parse('2099-01-01T00:00:00.000Z')
function at (minutes: number): string {
  return new Date(START + minutes * 60_000).toISOString()
}
function agent (key: string, runId: string): AgentRecord {
  return {
    key,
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
  // The number of ledger lines at each save of the state.
  saves: number[]
  clock: { minutes: number }
}
// A run in memory with one working agent, idle_minutes 3 and the clock of the test.
function testHost (): TestHost {
  const subagents = new FakeSubagents()
  const lines: string[] = []
  const saves: number[] = []
  const clock = { minutes: 0 }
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
  state.agents[KEY] = agent(KEY, 'run-1')
  const host: WatchHost = {
    state,
    ledger: { path: '/run/ledger.md', event: async (text) => { lines.push(text) } },
    rpc: subagents,
    now: () => new Date(at(clock.minutes)),
    save: async () => { saves.push(lines.length) },
    interrupt: async () => false,
    request: async () => undefined,
    pause: async () => undefined
  }
  return { host, subagents, lines, saves, clock }
}
// Opens an episode of the agent idle since the launch at minute 0.
async function openIdle (run: TestHost): Promise<void> {
  run.clock.minutes = 4
  await idleWatch().tick(run.host)
  assert.equal(run.host.state.watch?.episodes[KEY]?.start, at(0))
}
void test('the ledger line of an episode goes before the state of it', async () => {
  const run = testHost()
  await openIdle(run)
  assert.equal(run.lines.length, 1)
  assert.ok(run.lines[0].startsWith(`простой: ${KEY}, запуск run-1`))
  assert.deepEqual(run.saves, [1])
  const watch = idleWatch()
  run.subagents.setActivity({ lastActivityAt: at(5) })
  run.clock.minutes = 5.5
  await watch.tick(run.host)
  assert.equal(run.lines.length, 2)
  assert.ok(run.lines[1].startsWith(`простой окончен: ${KEY}`))
  assert.ok(run.lines[1].includes(`${at(0)} – ${at(5)}`))
  assert.deepEqual(run.saves, [1, 2])
  assert.deepEqual(run.host.state.watch?.episodes, {})
})
void test('an episode whose save failed is logged again, not lost', async () => {
  const run = testHost()
  const save = run.host.save
  const host: WatchHost = { ...run.host, save: async () => { throw new Error('disk') } }
  run.clock.minutes = 4
  await assert.rejects(idleWatch().tick(host), /disk/)
  // The regulation restarts from state.json, which never got the episode.
  run.host.state.watch = undefined
  await idleWatch().tick({ ...run.host, save })
  assert.equal(run.lines.filter((line) => line.startsWith('простой:')).length, 2)
})
void test('a pause closes the episodes at its start with the tool status shows',
  async () => {
    const run = testHost()
    await openIdle(run)
    run.host.state.paused = { since: at(4.5), reason: 'test' }
    run.subagents.setActivity({ currentTool: 'bash' })
    await idleWatch().paused?.(run.host)
    const line = run.lines.at(-1) ?? ''
    assert.ok(line.startsWith(`простой окончен: ${KEY}`))
    assert.ok(line.includes(`${at(0)} – ${at(4.5)}, тул: bash, причина: пауза прогона`))
    assert.deepEqual(run.host.state.watch?.episodes, {})
    // The next tick in the pause opens nothing.
    run.clock.minutes = 9
    await idleWatch().tick(run.host)
    assert.equal(run.lines.length, 2)
  })
void test('an episode the end of its turn closes keeps the tool status shows',
  async () => {
    const run = testHost()
    await openIdle(run)
    const record = run.host.state.agents[KEY]
    record.pending = undefined
    run.subagents.setActivity({ state: 'complete', currentTool: 'read' })
    run.clock.minutes = 6
    await idleWatch().tick(run.host)
    const line = run.lines.at(-1) ?? ''
    assert.ok(line.includes(`${at(0)} – ${at(6)}, тул: read`))
    assert.ok(line.includes('причина: от агента не ждут хода'))
  })
void test('a new run of the agent closes the episode with the tool status shows',
  async () => {
    const run = testHost()
    await openIdle(run)
    const record = run.host.state.agents[KEY]
    if (record.pending !== undefined) record.pending.runId = 'run-2'
    run.subagents.setActivity({ currentTool: 'grep' })
    run.clock.minutes = 6
    await idleWatch().tick(run.host)
    const line = run.lines.find((text) => text.startsWith('простой окончен:')) ?? ''
    assert.ok(line.includes('тул: grep, причина: новый запуск'))
  })
void test('a watcher interrupt saved for the run keeps it out of the watch',
  async () => {
    const run = testHost()
    const record = run.host.state.agents[KEY]
    if (record.pending !== undefined) record.pending.watchFor = 'run-1'
    run.clock.minutes = 4
    await idleWatch().tick(run.host)
    assert.equal(run.lines.length, 0)
    // An intent left by an older run does not hide the current one.
    if (record.pending !== undefined) record.pending.watchFor = 'run-0'
    await idleWatch().tick(run.host)
    assert.equal(run.lines.length, 1)
    assert.ok(run.lines[0].startsWith(`простой: ${KEY}`))
  })
void test('a tick asks the status of all its agents at once', async () => {
  const run = testHost()
  run.host.state.agents[OTHER] = agent(OTHER, 'run-2')
  let open = (): void => undefined
  run.subagents.activityGate = new Promise((resolve) => { open = resolve })
  run.clock.minutes = 4
  const tick = idleWatch().tick(run.host)
  for (let round = 0; round < 5; round++) {
    await new Promise((resolve) => setImmediate(resolve))
  }
  const asked = run.subagents.calls.filter((call) => call.method === 'activity')
  assert.deepEqual(asked.map((call) => call.id).sort(),
    ['session-run-1', 'session-run-2'])
  open()
  await tick
  assert.equal(run.lines.filter((line) => line.startsWith('простой:')).length, 2)
})
void test('an episode saved before a restart stays open without a launch time',
  async () => {
    const run = testHost()
    const record = run.host.state.agents[KEY]
    if (record.pending !== undefined) record.pending.launchedAt = undefined
    const episode = { runId: 'run-1', start: at(0), detectedAt: at(4), tool: '' }
    run.host.state.watch = { episodes: { [KEY]: episode } }
    run.clock.minutes = 5
    await idleWatch().tick(run.host)
    assert.equal(run.lines.length, 0)
    assert.deepEqual(run.host.state.watch.episodes[KEY], episode)
  })
void test('a status slower than the probe limit fails for the tick only', async () => {
  const run = testHost()
  run.subagents.activityGate = new Promise<void>(() => undefined)
  run.clock.minutes = 4
  await idleWatch(30_000, 20).tick(run.host)
  assert.equal(run.lines.length, 1)
  assert.ok(run.lines[0].startsWith(`надзор: status ${KEY} не удался: нет ответа за 20`))
  assert.equal(run.host.state.watch, undefined)
})
void test('the time of a pause is no idleness of the turn after it', async () => {
  const run = testHost()
  const watch = idleWatch()
  run.clock.minutes = 1
  run.host.state.paused = { since: at(1), reason: 'test' }
  await watch.paused?.(run.host)
  run.clock.minutes = 10
  await watch.paused?.(run.host)
  run.host.state.paused = undefined
  run.clock.minutes = 12
  await watch.tick(run.host)
  assert.equal(run.lines.length, 0)
  run.clock.minutes = 13.5
  await watch.tick(run.host)
  assert.equal(run.lines.length, 1)
  assert.equal(run.host.state.watch?.episodes[KEY]?.start, at(10))
})
void test('the time of a pause stays no idleness after a restart', async () => {
  const run = testHost()
  run.clock.minutes = 10
  run.host.state.paused = { since: at(1), reason: 'test' }
  await idleWatch().paused?.(run.host)
  run.host.state.paused = undefined
  run.clock.minutes = 12
  await idleWatch().tick(run.host)
  assert.equal(run.lines.length, 0)
  run.clock.minutes = 13.5
  await idleWatch().tick(run.host)
  assert.equal(run.host.state.watch?.episodes[KEY]?.start, at(10))
})
void test('an agent is judged when its own status answers', async () => {
  const run = testHost()
  run.host.state.agents[OTHER] = agent(OTHER, 'run-2')
  const activity = run.subagents.activity
  run.subagents.activity = async (id) => {
    if (id === 'session-run-1') return await activity(id)
    await new Promise((resolve) => setImmediate(resolve))
    run.clock.minutes = 3.2
    throw new Error('нет связи')
  }
  run.clock.minutes = 2.9
  await idleWatch().tick(run.host)
  assert.equal(run.host.state.watch?.episodes[KEY], undefined)
})
void test('a run without a launch time counts from its last activity', async () => {
  const run = testHost()
  const record = run.host.state.agents[KEY]
  if (record.pending !== undefined) record.pending.launchedAt = undefined
  run.subagents.setActivity({ lastActivityAt: at(0) })
  run.clock.minutes = 4
  await idleWatch().tick(run.host)
  assert.equal(run.host.state.watch?.episodes[KEY]?.start, at(0))
})
void test('a lasting status failure is logged once per session', async () => {
  const watch = idleWatch()
  const first = testHost()
  const second = testHost()
  const record = second.host.state.agents[KEY]
  second.host.state.agents[KEY] = { ...record, sessionKey: 'session-other' }
  for (const run of [first, second]) run.subagents.activityError = new Error('нет связи')
  await watch.tick(first.host)
  await watch.tick(second.host)
  await watch.tick(first.host)
  assert.equal(first.lines.length, 1)
  assert.equal(second.lines.length, 1)
})
