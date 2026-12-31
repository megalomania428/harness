// cspell:ignore закоммичен
import assert from 'node:assert/strict'
import fsp, { mkdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  ACTION_TYPE, actionOf, actionRequested, sendAction
} from '../src/coordinator/action.ts'
import { RpcError, type PeerMessage } from '../src/core/rpc.ts'
import { MESSAGES, type RunController } from '../src/core/run.ts'
import type { Stage } from '../src/core/stage.ts'
import {
  loadState, saveState, statePath, type PendingPrompt, type RunAction, type RunState
} from '../src/core/state.ts'
import { holdFs } from './helpers.ts'
import {
  WORKER, buildRun, validSetup, type BuildOptions, type BuiltRun
} from './run-builder.ts'

const RUNNING = { purpose: 'stub', template: { stage: 'setup', name: 'moderator' } }
const QUESTION = 'questions-01.md: Какой путь выбрать?'
const TOP = { sessionId: 'top', sessionFile: '/nowhere/top.jsonl' }

function requestOf (built: BuiltRun, requestId: string, action: RunAction): PeerMessage {
  const { runRel, runDir } = built.state
  return {
    requestId: `message of ${requestId}`,
    message: '',
    data: { type: ACTION_TYPE, version: 1, requestId, runRel, runDir, action },
    sender: { ...TOP, parents: [] }
  }
}

async function boundRun (options: BuildOptions = {}): Promise<BuiltRun> {
  const built = await buildRun({ phase: 'waiting', ...options })
  built.state.coordinator = { ...TOP }
  return built
}

// The key of the only agent, at work again once the run is reconciled: the reconciliation
// itself would ask pi-subagents about its turn.
async function reconciledWorking (controller: RunController): Promise<string> {
  const [record] = Object.values(controller.snapshot.agents)
  const { pending } = record
  record.pending = undefined
  await controller.reconcile()
  record.pending = pending
  return record.key
}

function count (text: string, part: string): number {
  return text.split(part).length - 1
}

async function until (check: () => boolean | Promise<boolean>): Promise<void> {
  const end = Date.now() + 15_000
  while (!await check()) {
    assert.ok(Date.now() < end, 'the condition did not come true in time')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

void test('an action is taken only in its whole form', () => {
  const taken: RunAction[] = [
    { kind: 'pause' },
    { kind: 'continue' },
    { kind: 'note', agent: 'a', text: 't' },
    { kind: 'amend', text: 't' },
    { kind: 'amend', question: 'q', text: 't' }
  ]
  for (const action of taken) assert.deepEqual(actionOf(action), action)
  const refused: unknown[] = [
    undefined, null, 'pause', [], {}, { kind: 'stop' },
    { kind: 'pause', text: 't' },
    { kind: 'continue', agent: 'a' },
    { kind: 'note', text: 't' },
    { kind: 'note', agent: 'a' },
    { kind: 'note', agent: ' ', text: 't' },
    { kind: 'note', agent: 'a', question: 'q', text: 't' },
    { kind: 'amend' },
    { kind: 'amend', text: ' ' },
    { kind: 'amend', text: 1 },
    { kind: 'amend', question: '', text: 't' },
    { kind: 'amend', agent: 'a', text: 't' }
  ]
  for (const value of refused) {
    assert.equal(actionOf(value), undefined, JSON.stringify(value))
  }
})

void test('a repeated action changes nothing, after a restart too', async () => {
  const built = await boundRun({ agents: [{ role: 'architect', model: 'fake/lead' }] })
  const agent = Object.keys(built.state.agents)[0]
  const requests = [
    requestOf(built, 'amend-1', { kind: 'amend', text: 'новая редакция' }),
    requestOf(built, 'note-1', { kind: 'note', agent, text: 'заметка раз' })
  ]
  const deliver = async (state = built.state): Promise<void> => {
    const controller = built.controller({}, { messages: actionRequested }, state)
    controller.start()
    try {
      await controller.reconcile()
      for (const request of [...requests, ...requests]) built.subagents.deliver(request)
      // The last one is handled once its outcome is saved.
      await until(async () =>
        (await loadState(built.runDir)).actions?.length === requests.length)
      await new Promise((resolve) => setImmediate(resolve))
      await controller.idle()
    } finally {
      controller.close()
    }
  }
  await deliver()
  await deliver(await loadState(built.runDir))
  const state = await loadState(built.runDir)
  assert.deepEqual(state.actions?.map((item) => [item.requestId, item.refused]),
    [['amend-1', undefined], ['note-1', undefined]])
  assert.deepEqual(state.agents[agent].notes, ['Заметка координатора: заметка раз'])
  assert.equal(state.amends.length, 1)
  const task = await readFile(join(built.runDir, 'task.md'), 'utf8')
  assert.equal(count(task, 'новая редакция'), 1, task)
  assert.equal(count(task, '(источник: тул координатора top)'), 1, task)
})

void test('an action of a session unbound while it waits is refused', async () => {
  const built = await boundRun()
  const controller = built.controller({}, { messages: actionRequested })
  controller.start()
  try {
    await controller.reconcile()
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const changed = controller.coordinate(async (host) => {
      await host.queued(async () => {
        await gate
        host.state.coordinator = { sessionId: 'next', sessionFile: '/nowhere/next.jsonl' }
        await host.save()
      })
    })
    built.subagents.deliver(requestOf(built, 'pause-1', { kind: 'pause' }))
    release()
    await changed
    const ledger = async (): Promise<string> =>
      await readFile(join(built.runDir, 'ledger.md'), 'utf8')
    await until(async () => (await ledger()).includes('действие pause сессии top ' +
      'отклонено: сессия top не координатор прогона'))
    await controller.idle()
    const state = await loadState(built.runDir)
    assert.equal(state.paused, undefined)
    assert.equal(state.actions, undefined)
  } finally {
    controller.close()
  }
})

void test('an action waits for the reconciliation of a reopened run', async () => {
  const built = await boundRun({ paused: 'проверка' })
  const controller = built.controller({}, { messages: actionRequested })
  controller.start()
  try {
    built.subagents.deliver(requestOf(built, 'continue-1', { kind: 'continue' }))
    await new Promise((resolve) => setImmediate(resolve))
    await controller.idle()
    assert.equal(controller.snapshot.paused?.reason, 'проверка')
    await controller.reconcile()
    await until(() => controller.snapshot.paused === undefined)
    await controller.idle()
    assert.deepEqual((await loadState(built.runDir)).actions, [
      { requestId: 'continue-1', kind: 'continue', text: 'прогон продолжен' }
    ])
  } finally {
    controller.close()
  }
})

void test('an amendment after the commit is refused and pauses nothing', async () => {
  const built = await boundRun({ committed: true })
  const controller = built.controller({}, { messages: actionRequested })
  controller.start()
  try {
    await controller.reconcile()
    const late: RunAction = { kind: 'amend', text: 'поздно' }
    built.subagents.deliver(requestOf(built, 'amend-1', late))
    await until(async () => (await loadState(built.runDir)).actions !== undefined)
    const state = await loadState(built.runDir)
    assert.deepEqual(state.actions, [{
      requestId: 'amend-1',
      kind: 'amend',
      text: 'прогон закоммичен: поправка – новая задача',
      refused: true
    }])
    assert.equal(state.paused, undefined)
    assert.deepEqual(state.amends, [])
  } finally {
    controller.close()
  }
})

void test('an action whose first save fails is refused and changes nothing', async () => {
  for (const kind of ['pause', 'continue', 'note', 'amend'] as const) {
    const paused = kind === 'continue' ? 'проверка' : undefined
    const built = await boundRun({
      ...(paused === undefined ? {} : { paused }),
      agents: [{ role: 'architect', model: 'fake/lead', running: RUNNING }]
    })
    const controller = built.controller({}, { messages: actionRequested })
    controller.start()
    const refusal = holdFs('appendFile', (args) => args[1].includes('отклонено'))
    try {
      const agent = await reconciledWorking(controller)
      // A directory in place of state.json refuses the save, as a full disk does.
      await rm(statePath(built.runDir))
      await mkdir(statePath(built.runDir))
      const action: RunAction = kind === 'note'
        ? { kind, agent, text: 'заметка' }
        : kind === 'amend' ? { kind, text: 'поправка' } : { kind }
      built.subagents.deliver(requestOf(built, `${kind}-1`, action))
      await until(refusal.held)
      await rmdir(statePath(built.runDir))
      refusal.open()
      await until(() => controller.snapshot.actions !== undefined)
      await controller.idle()
      const state = await loadState(built.runDir)
      assert.deepEqual(state.actions?.map((item) => [item.kind, item.refused]),
        [[kind, true]])
      assert.equal(state.paused?.reason, paused, kind)
      assert.deepEqual(state.agents[agent].notes, [], kind)
      assert.deepEqual(state.amends, [], kind)
      assert.deepEqual(state.contractWrites ?? [], [], kind)
      const task = await readFile(join(built.runDir, 'task.md'), 'utf8')
      assert.ok(!task.includes('поправка'), kind)
      const ledger = await readFile(join(built.runDir, 'ledger.md'), 'utf8')
      assert.ok(!ledger.includes('заметка для'), kind)
      assert.deepEqual(built.subagents.calls.filter((call) =>
        call.method === 'steer' || call.method === 'interrupt'), [], kind)
    } finally {
      refusal.open()
      refusal.restore()
      controller.close()
    }
  }
})

void test('a note to a working agent is saved before its steer', async () => {
  const built = await boundRun({
    agents: [{ role: 'architect', model: 'fake/lead', running: RUNNING }]
  })
  const saved: Array<string | undefined> = []
  built.subagents.steer = async (_id, text) => {
    const state = await loadState(built.runDir)
    saved.push(text, state.actions?.[0].requestId)
    throw new Error('busy')
  }
  const controller = built.controller({}, { messages: actionRequested })
  controller.start()
  try {
    const agent = await reconciledWorking(controller)
    const request = requestOf(built, 'note-1', { kind: 'note', agent, text: 'заметка' })
    built.subagents.deliver(request)
    built.subagents.deliver(request)
    await until(() => saved.length > 0)
    await new Promise((resolve) => setImmediate(resolve))
    await controller.idle()
    assert.deepEqual(saved, ['Заметка координатора: заметка', 'note-1'])
    const state = await loadState(built.runDir)
    assert.deepEqual(state.agents[agent].notes,
      ['Заметка координатора: заметка (заметка могла прийти во время хода)'])
    assert.equal(state.paused, undefined)
  } finally {
    controller.close()
  }
})

void test('the request of the agent carries the signed note of the coordinator',
  async (t) => {
    const signed = 'Заметка координатора: заметка'
    const scout = `scout/${WORKER}`
    const template = { stage: 'watch', name: 'moderator-idle' }
    const stage: Stage = {
      id: 'inspection',
      enter: async (ctx) => {
        await ctx.request({
          role: 'scout',
          model: WORKER,
          template,
          data: { idle: '5', agent: 'x', summary: 'y' },
          purpose: 'stub'
        })
        return { kind: 'continue', data: {} }
      },
      onAnswer: async (_ctx, data) => ({ kind: 'continue', data })
    }
    for (const way of ['free', 'steered', 'steer refused']) {
      await t.test(way, async () => {
        const free = way === 'free'
        const built = await boundRun({
          ...(free ? {} : { stage: { id: 'inspection', data: {} }, phase: 'stage' }),
          setup: validSetup(),
          worktree: true,
          agents: [{
            role: 'scout',
            model: WORKER,
            ...(free
              ? {}
              : { running: { purpose: 'stub', template, stage: 'inspection' } })
          }]
        })
        const steers: string[] = []
        built.subagents.steer = async (_id, text) => {
          steers.push(text)
          if (way === 'steer refused') throw new Error('busy')
        }
        const controller = built.controller({ inspection: stage },
          { messages: actionRequested })
        controller.start()
        try {
          if (free) await controller.reconcile()
          else await reconciledWorking(controller)
          const note: RunAction = { kind: 'note', agent: scout, text: 'заметка' }
          built.subagents.deliver(requestOf(built, 'note-1', note))
          await until(() => controller.snapshot.actions !== undefined)
          await controller.idle()
          if (free) await controller.begin({}, 'inspection')
          else built.subagents.complete('seed-1', 'no json here')
          await until(() =>
            built.subagents.calls.some((call) => call.method === 'resume'))
          await controller.idle()
          const resume = built.subagents.calls.find((call) => call.method === 'resume')
          const kept = free ? signed : `${signed} (заметка могла прийти во время хода)`
          assert.ok(resume?.text.startsWith(MESSAGES.notes([kept])), resume?.text)
          assert.deepEqual(steers, free ? [] : [signed])
        } finally {
          controller.close()
        }
      })
    }
  })

void test('only the answer of the coordinator is indented in decisions.md', async () => {
  const built = await boundRun()
  built.state.answered = [{
    file: 'questions-01.md', questions: [{ id: 'q', question: 'Какой путь выбрать?' }]
  }]
  const controller = built.controller({}, { messages: actionRequested })
  controller.start()
  try {
    await controller.reconcile()
    await controller.amend('answer', 'раз\nдва', QUESTION)
    const action: RunAction = { kind: 'amend', question: QUESTION, text: 'три\r\nчетыре' }
    built.subagents.deliver(requestOf(built, 'amend-1', action))
    await until(() => controller.snapshot.actions !== undefined)
    await controller.idle()
    const decisions = await readFile(join(built.runDir, 'decisions.md'), 'utf8')
    for (const part of [
      '- Новый ответ пользователя (заменяет прежний): раз\nдва\n',
      '- Новый ответ координатора top (заменяет прежний): три\n  четыре\n'
    ]) assert.ok(decisions.includes(part), decisions)
  } finally {
    controller.close()
  }
})

void test('the tool tells of an action that is or may be sent', async () => {
  const built = await boundRun()
  const { state, subagents } = built
  await saveState(state)
  const stopped = AbortSignal.abort()
  await assert.rejects(sendAction(subagents, state, 'top', { kind: 'pause' }, stopped),
    /отправлено прогону .*исход не прочитан.*повторять его – только по слову человека/s)
  const ids: string[] = []
  const codes = ['timeout', 'bad_reply']
  subagents.peerMessage = async (_to: string, _text: string, data?: unknown) => {
    ids.push((data as { requestId: string }).requestId)
    throw new RpcError(codes[ids.length - 1], 'no answer')
  }
  for (const index of codes.keys()) {
    await assert.rejects(sendAction(subagents, state, 'top', { kind: 'pause' }),
      (error: Error) => error.message.includes(`запрос ${ids[index]}, могло уйти`) &&
        error.message.includes('повторять его – только по слову человека'))
  }
  assert.notEqual(ids[0], ids[1])
})

// The readings of state.json answer from memory, so the mocked clock alone times the
// wait; read gets the time since the start of the action.
function scriptReads (read: (at: number) => Promise<string>): () => void {
  const original = fsp.readFile
  const restore = (): void => {
    Object.assign(fsp, { readFile: original })
    syncBuiltinESMExports()
  }
  Object.assign(fsp, {
    readFile: async (path: string, encoding: 'utf8') =>
      path.endsWith('state.json')
        ? await read(Date.now())
        : await original(path, encoding)
  })
  syncBuiltinESMExports()
  return restore
}

interface Script {
  // The reading at the time: undefined never ends, an error fails.
  read: (at: number) => 'fail' | 'none' | 'done' | 'other' | undefined
  abortAt?: number
}

interface Waited { text: string, failed: boolean, at: number, woken: number[] }

// sendAction of a pause on the mocked clock.
async function waited (t: TestContext, script: Script): Promise<Waited> {
  const built = await boundRun()
  const { state, subagents } = built
  await saveState(state)
  let requestId = ''
  subagents.peerMessage = async (_to: string, _text: string, data?: unknown) => {
    requestId = (data as { requestId: string }).requestId
    return 'peer-1'
  }
  const woken: number[] = []
  subagents.peerAsk = async () => {
    woken.push(Date.now())
    return 'ask-1'
  }
  const hung: Array<(error: Error) => void> = []
  const stop = new AbortController()
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
  const restore = scriptReads(async (at) => {
    const kind = script.read(at)
    if (kind === undefined) {
      return await new Promise((_resolve, reject) => { hung.push(reject) })
    }
    if (kind === 'fail') throw new Error('диск отказал')
    const actions = [{ requestId, kind: 'pause', text: 'прогон поставлен на паузу' }]
    const coordinator = { sessionId: 'next', sessionFile: '/nowhere/next.jsonl' }
    return JSON.stringify({
      ...state,
      ...(kind === 'done' ? { actions } : {}),
      ...(kind === 'other' ? { coordinator } : {})
    })
  })
  try {
    let result: Omit<Waited, 'woken'> | undefined
    const settle = (text: string, failed: boolean): void => {
      result = { text, failed, at: Date.now() }
    }
    void sendAction(subagents, state, 'top', { kind: 'pause' }, stop.signal).then(
      (text) => { settle(text, false) },
      (error: Error) => { settle(error.message, true) })
    for (;;) {
      await new Promise((resolve) => setImmediate(resolve))
      if (result !== undefined) break
      assert.ok(Date.now() < 120_000, 'the wait did not end')
      t.mock.timers.tick(250)
      if (Date.now() === script.abortAt) stop.abort()
    }
    // A reading left behind may fail later: nothing may be left unhandled.
    for (const reject of hung) reject(new Error('поздний отказ'))
    await new Promise((resolve) => setImmediate(resolve))
    if (!result.text.startsWith('mega-slam: ')) {
      assert.ok(result.text.includes(`запрос ${requestId}`), result.text)
      if (!result.text.includes('не координатор')) {
        assert.match(result.text, /повторять его – только по слову человека/)
      }
    }
    return { ...result, woken }
  } finally {
    restore()
    t.mock.timers.reset()
  }
}

void test('readings that fail before the alarm leave it and the outcome', async (t) => {
  for (const failures of [1, 2_000]) {
    await t.test(`failures until ${String(failures)} ms`, async (t) => {
      const result = await waited(t, {
        read: (at) => at < failures ? 'fail' : at < 8_000 ? 'none' : 'done'
      })
      assert.ok(!result.failed, result.text)
      assert.match(result.text, /прогон поставлен на паузу/)
      assert.deepEqual(result.woken, [5_000])
      assert.equal(result.at, 8_000)
    })
  }
})

void test('a failed reading is no failure once a later one succeeds', async (t) => {
  const result = await waited(t, { read: (at) => at < 30_000 ? 'fail' : 'none' })
  assert.ok(!result.failed, result.text)
  assert.match(result.text, /исхода за 60 с нет/)
  assert.equal(result.at, 60_000)
})

void test('an outcome not read by the end of the wait is told so', async (t) => {
  const cases: Array<[string, Script['read'], RegExp]> = [
    ['every reading fails', () => 'fail', /исход не прочитан: диск отказал/],
    ['the last readings fail', (at) => at < 50_000 ? 'none' : 'fail',
      /исход не прочитан: диск отказал/],
    ['a reading hangs before the alarm', () => undefined,
      /исход не прочитан: state\.json не прочитан к сроку/],
    ['a reading hangs after the alarm', (at) => at < 7_000 ? 'none' : undefined,
      /исход не прочитан: state\.json не прочитан к сроку/]
  ]
  for (const [name, read, expected] of cases) {
    await t.test(name, async (t) => {
      const result = await waited(t, { read })
      assert.ok(result.failed, result.text)
      assert.match(result.text, expected)
      assert.deepEqual(result.woken, [5_000])
      assert.equal(result.at, 60_000)
    })
  }
})

void test('a reading that hangs before the alarm does not hold it', async (t) => {
  const result = await waited(t, {
    read: (at) => at < 5_000 ? undefined : at < 8_000 ? 'none' : 'done'
  })
  assert.ok(!result.failed, result.text)
  assert.deepEqual(result.woken, [5_000])
  assert.equal(result.at, 8_000)
})

void test('an abort ends a wait with a hung reading at once', async (t) => {
  for (const abortAt of [2_000, 20_000]) {
    await t.test(`at ${String(abortAt)} ms`, async (t) => {
      const result = await waited(t, {
        read: (at) => at < abortAt - 1_000 ? 'none' : undefined,
        abortAt
      })
      assert.ok(result.failed, result.text)
      assert.match(result.text, /исход не прочитан/)
      assert.equal(result.at, abortAt)
    })
  }
})

void test('a change of the coordinator ends the wait after a failure', async (t) => {
  const result = await waited(t, { read: (at) => at < 1_000 ? 'fail' : 'other' })
  assert.ok(result.failed, result.text)
  assert.match(result.text, /не координатор прогона/)
  assert.equal(result.at, 1_000)
})

void test('an outcome that changes nothing goes to the ledger once', async () => {
  const cases = [
    { kind: 'pause', options: { paused: 'проверка' }, text: 'прогон уже на паузе' },
    { kind: 'continue', options: { phase: 'done' }, text: 'прогон не на паузе' }
  ] as const
  for (const { kind, options, text } of cases) {
    const built = await boundRun(options)
    const controller = built.controller({}, { messages: actionRequested })
    controller.start()
    try {
      await controller.reconcile()
      const ledger = async (): Promise<string> =>
        await readFile(join(built.runDir, 'ledger.md'), 'utf8')
      const request = requestOf(built, `${kind}-1`, { kind })
      built.subagents.deliver(request)
      built.subagents.deliver(request)
      await until(() => controller.snapshot.actions !== undefined)
      await new Promise((resolve) => setImmediate(resolve))
      await controller.idle()
      const after = await ledger()
      const lines = after.split('\n').filter((line) => line.includes('top'))
      assert.equal(lines.length, 1, after)
      assert.ok(lines[0].includes(`действие ${kind} сессии top: ${text}`), after)
      if (kind === 'pause') await controller.pause('пауза человека')
      else await controller.resume()
      await controller.idle()
      assert.equal(await ledger(), after)
    } finally {
      controller.close()
    }
  }
})

const PROMPT: PendingPrompt = {
  id: 'q-01',
  title: 'Путь',
  questions: [{ id: 'way', question: 'Какой путь выбрать?' }],
  target: { kind: 'agent', agentKey: 'architect' }
}

// Lets a form that is about to be shown reach the human.
async function settled (controller: RunController): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await controller.idle()
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

void test('a form put off is shown again by a carried out continue only', async () => {
  const built = await boundRun({ paused: 'проверка' })
  built.state.prompts = [structuredClone(PROMPT)]
  const controller = built.controller({}, { messages: actionRequested })
  controller.start()
  try {
    await controller.reconcile()
    await settled(controller)
    const shown = built.ui.shown.length
    assert.ok(shown > 0)

    const foreign = requestOf(built, 'continue-0', { kind: 'continue' })
    built.subagents.deliver({ ...foreign, sender: { ...foreign.sender, sessionId: 'x' } })
    await until(async () => (await readFile(join(built.runDir, 'ledger.md'), 'utf8'))
      .includes('действие continue сессии x отклонено'))
    await settled(controller)
    assert.equal(built.ui.shown.length, shown, 'refused')

    const request = requestOf(built, 'continue-1', { kind: 'continue' })
    built.subagents.deliver(request)
    await until(() => built.ui.shown.length > shown)
    await settled(controller)
    const carried = built.ui.shown.length

    built.subagents.deliver(request)
    await settled(controller)
    assert.equal(built.ui.shown.length, carried, 'repeated')

    await controller.resume()
    await until(() => built.ui.shown.length > carried)
  } finally {
    controller.close()
  }
})

void test('a continue refused with a saved outcome shows no form', async () => {
  const built = await boundRun({ paused: 'проверка' })
  built.state.prompts = [structuredClone(PROMPT)]
  const controller = built.controller({}, { messages: actionRequested })
  controller.start()
  const refusal = holdFs('appendFile', (args) => args[1].includes('отклонено'))
  try {
    await controller.reconcile()
    await settled(controller)
    const shown = built.ui.shown.length
    await rm(statePath(built.runDir))
    await mkdir(statePath(built.runDir))
    built.subagents.deliver(requestOf(built, 'continue-1', { kind: 'continue' }))
    await until(refusal.held)
    await rmdir(statePath(built.runDir))
    refusal.open()
    await until(() => controller.snapshot.actions?.[0].refused === true)
    await settled(controller)
    assert.equal(built.ui.shown.length, shown)
  } finally {
    refusal.open()
    refusal.restore()
    controller.close()
  }
})

// Answered questions the lists of the status and of a refusal have no room for.
function manyAnswered (count: number): RunState['answered'] {
  return [{
    file: 'questions-01.md',
    questions: Array.from({ length: count }, (_, i) =>
      ({ id: `q${String(i)}`, question: `Вопрос ${String(i)} ${'х'.repeat(100)}?` }))
  }]
}

void test('a refusal tells how to name a question it does not show', async () => {
  const amend = (question: string): RunAction =>
    ({ kind: 'amend', question, text: 'новый ответ' })
  for (const count of [2, 100]) {
    const built = await boundRun()
    built.state.answered = manyAnswered(count)
    const { subagents, state } = built
    await assert.rejects(sendAction(subagents, state, 'top', amend('нет такого')),
      (error: Error) => {
        assert.equal(error.message.includes('не показано более ранних'), count > 2)
        assert.equal(error.message.includes('в файлах questions-<NN>.md каталога ' +
          'прогона, question – «<файл>: <текст вопроса>»'), count > 2, error.message)
        return true
      })
    // The oldest question, named as the hint tells, is taken and sent.
    const { question } = state.answered[0].questions[0]
    await saveState(state)
    await assert.rejects(sendAction(subagents, state, 'top',
      amend(`questions-01.md: ${question}`), AbortSignal.abort()), /отправлено прогону/)
  }
})

void test('an outcome that changes nothing keeps its line over a crash', async (t) => {
  const line = 'действие pause сессии top: прогон уже на паузе'
  for (const at of ['line', 'save'] as const) {
    await t.test(`at the ${at}`, async () => {
      const built = await boundRun({ paused: 'проверка' })
      // The binding must be on disk for the controller that takes the run over.
      await saveState(built.state)
      const request = requestOf(built, 'pause-1', { kind: 'pause' })
      const files = [statePath(built.runDir), join(built.runDir, 'ledger.md')]
      let left: string[] = []
      const first = built.controller({}, { messages: actionRequested })
      first.start()
      await first.reconcile()
      await settled(first)
      const crash = at === 'line'
        ? holdFs('appendFile', (args) => args[1].includes(line))
        : holdFs('rename', (args) => args[1] === statePath(built.runDir))
      try {
        built.subagents.deliver(request)
        await until(crash.held)
        left = await Promise.all(files.map(async (path) =>
          await readFile(path, 'utf8')))
      } finally {
        crash.open()
        await first.idle()
        crash.restore()
        first.close()
      }
      // The files as the death of the process at the held write leaves them.
      await Promise.all(files.map(async (path, i) => { await writeFile(path, left[i]) }))
      const disk = await loadState(built.runDir)
      assert.equal(disk.actions, undefined)
      const second = built.controller({}, { messages: actionRequested }, disk)
      second.start()
      try {
        await second.reconcile()
        built.subagents.deliver(request)
        await until(() => second.snapshot.actions !== undefined)
        await settled(second)
        const state = await loadState(built.runDir)
        assert.deepEqual(state.actions?.map((item) => item.requestId), ['pause-1'])
        const ledger = await readFile(files[1], 'utf8')
        assert.equal(count(ledger, line), at === 'line' ? 1 : 2, ledger)
      } finally {
        second.close()
      }
    })
  }
})

void test('a ledger that fails refuses an action that changes nothing', async () => {
  const cases = [
    { kind: 'pause', options: { paused: 'проверка' } },
    { kind: 'continue', options: { phase: 'done' } }
  ] as const
  for (const { kind, options } of cases) {
    const built = await boundRun(options)
    const controller = built.controller({}, { messages: actionRequested })
    controller.start()
    try {
      await controller.reconcile()
      await settled(controller)
      const before = await loadState(built.runDir).catch(() => built.state)
      const { paused, phase } = before
      const ledger = join(built.runDir, 'ledger.md')
      const lines = await readFile(ledger, 'utf8')
      // A directory in place of ledger.md refuses the line.
      await rename(ledger, `${ledger}.kept`)
      await mkdir(ledger)
      built.subagents.deliver(requestOf(built, `${kind}-1`, { kind }))
      await until(() => controller.snapshot.actions !== undefined)
      await settled(controller)
      await rmdir(ledger)
      await rename(`${ledger}.kept`, ledger)
      const state = await loadState(built.runDir)
      assert.deepEqual(state.actions?.map((item) => [item.kind, item.refused]),
        [[kind, true]])
      assert.deepEqual(state.paused, paused, kind)
      assert.equal(state.phase, phase, kind)
      assert.equal(await readFile(ledger, 'utf8'), lines, kind)
    } finally {
      controller.close()
    }
  }
})

interface ContinueCase {
  name: string
  options: BuildOptions
  stage?: Stage
  shows: boolean
}

void test('a continue without a pause shows a form only if it enters', async (t) => {
  const next = { id: 'inspection', input: {} }
  const stageOf = (enter: Stage['enter']): Stage => ({
    id: 'inspection', enter, onAnswer: async (_ctx, data) => ({ kind: 'continue', data })
  })
  const cases: ContinueCase[] = [
    {
      name: 'nothing to continue',
      options: { phase: 'stage', stage: { id: 'inspection', data: {} } },
      shows: false
    },
    { name: 'the stage has no module', options: {}, shows: false },
    {
      name: 'the waiting stage is entered',
      options: {},
      stage: stageOf(async () => ({ kind: 'continue', data: {} })),
      shows: true
    },
    {
      name: 'the entry fails',
      options: {},
      stage: stageOf(async () => { throw new Error('вход отказал') }),
      shows: true
    }
  ]
  for (const { name, options, stage, shows } of cases) {
    await t.test(name, async () => {
      const built = await boundRun(options)
      if (options.phase === undefined) built.state.next = next
      built.state.prompts = [structuredClone(PROMPT)]
      const stages = stage === undefined ? {} : { inspection: stage }
      const controller = built.controller(stages, { messages: actionRequested })
      controller.start()
      try {
        await controller.reconcile()
        await settled(controller)
        const shown = built.ui.shown.length
        built.subagents.deliver(requestOf(built, 'continue-1', { kind: 'continue' }))
        await until(() => controller.snapshot.actions !== undefined)
        await settled(controller)
        assert.equal(built.ui.shown.length > shown, shows)
        const state = await loadState(built.runDir)
        assert.deepEqual(state.actions?.map((item) => [item.requestId, item.refused]),
          [['continue-1', undefined]])
      } finally {
        controller.close()
      }
    })
  }
})
