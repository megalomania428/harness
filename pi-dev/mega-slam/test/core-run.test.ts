// cspell:ignore subagents oneline закоммичен
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { RpcError, type PeerReply } from '../src/core/rpc.ts'
import {
  MESSAGES, takeOwnership, takeRequests, type ControllerDeps, type RunController,
  type Watcher
} from '../src/core/run.ts'
import type { Stage, StageRegistry } from '../src/core/stage.ts'
import { loadState, saveState, statePath, type RunState } from '../src/core/state.ts'
import { setupStage } from '../src/stages/setup/index.ts'
import { idleWatch } from '../src/watch/index.ts'
import { failFs, git, withEnv, write } from './helpers.ts'
import {
  buildRun, json, MODEL, validSetup, WORKER, type BuiltRun
} from './run-builder.ts'
// Lets the queue of the controller and the forms outside it run to rest.
async function settle (controller: RunController): Promise<void> {
  for (let round = 0; round < 30; round++) {
    await controller.idle()
    await new Promise((resolve) => setImmediate(resolve))
  }
}
const IDLE = { stage: 'watch', name: 'moderator-idle' }
const IDLE_DATA = { idle: '5', agent: 'x', summary: 'y' }
const RUNNING = { purpose: 'stub', template: IDLE }
const WAIT = json({ decision: 'wait', reason: 'ok' })
const PAUSED = { success: false, state: 'paused', interrupted: true }
const AGENT = `scout/${WORKER}`
const SCOUT = {
  role: 'scout',
  model: WORKER,
  template: IDLE,
  data: IDLE_DATA,
  purpose: 'stub'
} as const
// The stub stage: one agent request; "wait" exits, "details" asks again.
const stub: Stage = {
  id: 'inspection',
  enter: async (ctx) => {
    await ctx.request(SCOUT)
    return { kind: 'continue', data: { asked: 1 } }
  },
  onAnswer: async (ctx, data, answer) => {
    const value = answer.value as { decision: string }
    if (value.decision === 'wait') return { kind: 'exit', result: { done: true } }
    await ctx.request(SCOUT)
    return { kind: 'continue', data }
  },
  amendContext: () => ({
    architect: { model: WORKER }, state: 'stub', nextSpecPath: '/n', fixSpecPath: '/f'
  }),
  onAmendAction: async (_ctx, data) => ({ kind: 'continue', data })
}
const STAGES: StageRegistry = { setup: setupStage, inspection: stub }
interface StubRun {
  built: BuiltRun
  controller: RunController
}
async function stubRun (options: Parameters<typeof buildRun>[0] = {}): Promise<StubRun> {
  const built = await buildRun({
    stage: { id: 'inspection', data: {} }, setup: validSetup(), worktree: true, ...options
  })
  const controller = built.controller(STAGES)
  controller.start()
  return { built, controller }
}
void test('the stub stage passes the core from the setup to its exit', async () => {
  const built = await buildRun()
  await withEnv({ WT_ROOT: join(built.root, 'worktrees') }, async () => {
    const controller = built.controller(STAGES)
    controller.start()
    built.ui.script.push('Подтвердить')
    await controller.begin({})
    await settle(controller)
    const spawn = built.subagents.calls[0]
    assert.equal(spawn.method, 'spawn')
    assert.equal(spawn.id, 'mega-slam-moderator')
    assert.ok(spawn.text.includes('Модератор: настройка прогона'))
    built.subagents.complete(spawn.runId ?? '', json(validSetup()))
    await settle(controller)
    const state = controller.snapshot
    assert.deepEqual(state.setup, validSetup())
    assert.ok(state.worktree !== undefined && existsSync(state.worktree.wtDir))
    assert.ok(existsSync(join(built.runDir, 'setup.json')))
    const scout = built.subagents.calls.at(-1)
    assert.equal(scout?.id, 'mega-slam-scout')
    built.subagents.complete(scout?.runId ?? '', WAIT)
    await settle(controller)
    assert.equal(controller.snapshot.phase, 'waiting')
    assert.equal(controller.snapshot.next?.id, 'spec-review')
    assert.deepEqual(controller.snapshot.results.inspection, { done: true })
    const ledger = await readFile(join(built.runDir, 'ledger.md'), 'utf8')
    assert.ok(ledger.includes('этап inspection: выход'))
    // state.json is JSON: the keys a change set to undefined are not in it.
    const saved = JSON.parse(JSON.stringify(controller.snapshot)) as unknown
    assert.deepEqual(await loadState(built.runDir), saved)
    controller.close()
  })
})
void test('a setup the code refuses goes back to the same moderator', async () => {
  const built = await buildRun()
  const controller = built.controller(STAGES)
  controller.start()
  await controller.begin({})
  await settle(controller)
  const first = built.subagents.calls[0]
  const models = { ...validSetup().models, scout: [{ id: 'no/such', thinking: 'high' }] }
  built.subagents.complete(first.runId ?? '', json(validSetup({ models })))
  await settle(controller)
  const again = built.subagents.calls[1]
  assert.equal(again.method, 'resume')
  assert.equal(again.id, `session-${first.runId ?? ''}`)
  assert.ok(again.text.includes('no/such: unknown to Pi'))
  controller.close()
})
void test('an answer out of schema goes back to its session up to a limit', async () => {
  const { built, controller } = await stubRun()
  await controller.begin({}, 'inspection')
  await settle(controller)
  const session = `session-${built.subagents.calls[0].runId ?? ''}`
  for (let round = 1; round <= 4; round++) {
    built.subagents.complete(built.subagents.lastRun(), 'no json here')
    await settle(controller)
    if (round <= 3) {
      const call = built.subagents.calls.at(-1)
      assert.equal(call?.method, 'resume')
      assert.equal(call?.id, session)
      assert.ok(call?.text.startsWith('Ответ не по схеме'))
    }
  }
  assert.ok(controller.snapshot.paused?.reason.includes('ответ не по схеме') === true)
  await controller.resume()
  await settle(controller)
  const retry = built.subagents.calls.at(-1)
  assert.ok(retry?.text.includes('Модератор: простой агента') === true)
  built.subagents.complete(built.subagents.lastRun(), WAIT)
  await settle(controller)
  assert.equal(controller.snapshot.next?.id, 'spec-review')
  controller.close()
})
void test('a dirty main work tree needs the consent of the human', async () => {
  const built = await buildRun()
  await write(join(built.mainDir, 'left.txt'), 'left\n')
  await withEnv({ WT_ROOT: join(built.root, 'worktrees') }, async () => {
    const controller = built.controller(STAGES)
    controller.start()
    built.ui.script.push('Подтвердить')
    await controller.begin({})
    await settle(controller)
    built.subagents.complete(built.subagents.lastRun(), json(validSetup()))
    await settle(controller)
    // A plain comparison with undefined would narrow the later reads to never.
    assert.equal(typeof controller.snapshot.worktree, 'undefined')
    assert.equal(controller.snapshot.prompts.length, 1)
    built.ui.script.push('1. Создать worktree от HEAD без этих изменений')
    await controller.showPrompts()
    await settle(controller)
    const worktree = controller.snapshot.worktree
    assert.ok(worktree !== undefined)
    assert.ok(!existsSync(join(worktree.wtDir, 'left.txt')))
    const ledger = await readFile(join(built.runDir, 'ledger.md'), 'utf8')
    assert.ok(ledger.includes('согласие человека: worktree от HEAD'))
    assert.ok(ledger.includes(`worktree ${worktree.wtDir}, ветка ${worktree.branch}, ` +
      `HEAD ${git(built.mainDir, 'rev-parse', 'HEAD')}, DIRTY=1`))
    controller.close()
  })
})
void test('questions of an agent reach the human, answers its session', async () => {
  const { built, controller } = await stubRun()
  await controller.begin({}, 'inspection')
  await settle(controller)
  const options = [{ value: 'a', label: 'A' }]
  const questions = [{ id: 'q1', question: 'Как быть?', options }]
  built.subagents.complete(built.subagents.lastRun(), json({ questions }))
  await settle(controller)
  assert.equal(controller.snapshot.prompts.length, 1)
  assert.ok(built.ui.notices.some((notice) => notice.includes('/mega-slam answer')))
  assert.ok(existsSync(join(built.runDir, 'questions-01.md')))
  built.ui.script.push('1. A')
  await controller.showPrompts()
  await settle(controller)
  assert.equal(controller.snapshot.prompts.length, 0)
  const decisions = await readFile(join(built.runDir, 'decisions.md'), 'utf8')
  assert.ok(decisions.includes('Как быть?') && decisions.includes('selected a'))
  const call = built.subagents.calls.at(-1)
  assert.equal(call?.method, 'resume')
  const text = call?.text ?? ''
  assert.ok(text.includes('Ответы человека') && text.includes('"a"'))
  controller.close()
})
void test('a Stop of the human pauses the run, continue resumes the agents', async () => {
  const { built, controller } = await stubRun({
    agents: [{ role: 'scout', model: WORKER, running: RUNNING },
      { role: 'expert', model: WORKER, running: RUNNING }]
  })
  built.subagents.complete('seed-1', '', PAUSED)
  await settle(controller)
  assert.ok(controller.snapshot.paused?.reason.includes('Stop') === true)
  const interrupts = built.subagents.calls.filter((call) => call.method === 'interrupt')
  assert.deepEqual(interrupts.map((call) => call.id), ['session-seed-2'])
  built.subagents.complete('seed-2', '', PAUSED)
  await settle(controller)
  const reason = controller.snapshot.paused?.reason ?? ''
  assert.ok(reason.includes('scout'))
  await controller.resume()
  await settle(controller)
  const resumes = built.subagents.calls.filter((call) => call.method === 'resume')
  assert.deepEqual(resumes.map((call) => call.text), [MESSAGES.resumed, MESSAGES.resumed])
  assert.equal(controller.snapshot.paused, undefined)
  controller.close()
})
void test('an answer during a pause waits for continue', async () => {
  const { built, controller } = await stubRun({
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  await controller.pause('test')
  built.subagents.complete('seed-1', WAIT)
  await settle(controller)
  assert.equal(controller.snapshot.stage?.id, 'inspection')
  assert.ok(controller.snapshot.agents[AGENT].pending?.held !== undefined)
  await controller.resume()
  await settle(controller)
  assert.deepEqual(controller.snapshot.results.inspection, { done: true })
  controller.close()
})
void test('a reopened regulation waits for a running agent and asks an idle one again',
  async () => {
    const { built, controller } = await stubRun({
      agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
    })
    built.subagents.setStatus('x: task running; session running, 3 messages')
    await controller.reconcile()
    await settle(controller)
    const resumes = built.subagents.calls.filter((call) => call.method === 'resume')
    assert.equal(resumes.length, 0)
    controller.close()
    const reopened = built.controller(STAGES)
    reopened.start()
    built.subagents.setStatus('x: task settled; session idle, 5 messages')
    await reopened.reconcile()
    await settle(reopened)
    const resume = built.subagents.calls.at(-1)
    assert.equal(resume?.method, 'resume')
    assert.equal(resume?.id, 'session-seed-1')
    assert.equal(resume?.text, MESSAGES.repeat)
    reopened.close()
  })
void test('a launch of unknown outcome stops the run for the human', async () => {
  const { built, controller } = await stubRun({
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  const record = controller.snapshot.agents[AGENT]
  if (record.pending !== undefined) record.pending.runId = undefined
  await controller.reconcile()
  await settle(controller)
  assert.ok(controller.snapshot.paused?.reason.includes('неизвестен исход') === true)
  assert.equal(built.subagents.calls.filter((call) => call.method !== 'status').length, 0)
  controller.close()
})
void test('a note reaches a working agent by steer and an idle one with its request',
  async () => {
    const { built, controller } = await stubRun({
      agents: [{ role: 'scout', model: WORKER, running: RUNNING },
        { role: 'expert', model: WORKER }]
    })
    await controller.note(AGENT, 'смотри тесты')
    assert.equal(built.subagents.calls.at(-1)?.method, 'steer')
    await controller.note(`expert/${WORKER}`, 'про запас')
    assert.deepEqual(controller.snapshot.agents[`expert/${WORKER}`].notes, ['про запас'])
    controller.close()
  })
void test('an amendment is recorded and answered by the architect', async () => {
  const { built, controller } = await stubRun({
    agents: [{ role: 'executor', model: WORKER, running: RUNNING }]
  })
  await controller.amend('answer', 'новый ответ', 'q1: вопрос')
  await settle(controller)
  const decisions = await readFile(join(built.runDir, 'decisions.md'), 'utf8')
  assert.ok(decisions.includes('(заменяет прежний): новый ответ'))
  const architect = built.subagents.calls.at(-1)
  assert.equal(architect?.id, 'mega-slam-architect')
  assert.ok((architect?.text ?? '').includes('Архитектор: поправка прогона'))
  const stop = json({ action: 'stop', reason: 'хватит' })
  built.subagents.complete(architect?.runId ?? '', stop)
  await settle(controller)
  assert.equal(built.subagents.calls.at(-1)?.id, 'session-seed-1')
  built.subagents.complete('seed-1', '', PAUSED)
  await settle(controller)
  assert.equal(controller.snapshot.agents[`executor/${WORKER}`].retired, true)
  assert.equal(controller.snapshot.paused, undefined)
  controller.close()
})
void test('an amendment after the commit of the run is refused', async () => {
  const committing: Stage = {
    ...stub,
    onAnswer: async (ctx) => {
      ctx.markCommitted()
      return { kind: 'exit', result: { done: true } }
    }
  }
  const built = await buildRun({
    stage: { id: 'inspection', data: {} },
    setup: validSetup(),
    worktree: true,
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  const controller = built.controller({ setup: setupStage, inspection: committing })
  controller.start()
  built.subagents.complete('seed-1', WAIT)
  await settle(controller)
  assert.equal(controller.snapshot.committed, true)
  await assert.rejects(controller.amend('task', 'x'), /закоммичен/)
  await assert.rejects(controller.note(AGENT, 'x'), /закоммичен/)
  controller.close()
})
void test('a request of an agent to its supervisor gets the human answer', async () => {
  const { built, controller } = await stubRun({
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  built.ui.script.push('да, так')
  built.subagents.ask({
    runId: 'seed-1', replyTo: 'r1', agent: 'x', reason: 'need', message: 'Так?'
  })
  await settle(controller)
  const reply = built.subagents.calls.at(-1)
  assert.equal(reply?.method, 'reply')
  assert.equal(reply?.id, 'seed-1/r1')
  assert.equal(reply?.text, 'да, так')
  controller.close()
})
void test('the builder starts a run at an approved spec with an agent', async () => {
  const built = await buildRun({
    stage: { id: 'inspection', data: { step: 'review' } },
    setup: validSetup(),
    spec: { version: 3, text: 'spec\n', approved: true },
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  assert.equal(built.spec?.sha256, createHash('sha256').update('spec\n').digest('hex'))
  assert.ok(existsSync(built.spec?.path ?? ''))
  const ledger = await readFile(join(built.runDir, 'ledger.md'), 'utf8')
  assert.ok(ledger.includes(`${built.spec?.sha256 ?? ''}, одобрена`))
  const controller = built.controller(STAGES)
  controller.start()
  built.subagents.complete('seed-1', WAIT)
  await settle(controller)
  assert.deepEqual(controller.snapshot.results.inspection, { done: true })
  controller.close()
})
void test('only the run a pause interrupted is taken for the pause', async () => {
  const { built, controller } = await stubRun({
    agents: [{ role: 'scout', model: WORKER, running: RUNNING },
      { role: 'expert', model: WORKER, running: RUNNING }]
  })
  await controller.pause('test')
  built.subagents.complete('seed-1', json({ decision: 'details', reason: 'ok' }))
  await controller.resume()
  await settle(controller)
  // The pause came after the answer: the next run of the scout is a new one, and the
  // late interrupt of the expert, sent before continue, resumes it at once.
  built.subagents.complete('seed-2', '', PAUSED)
  await settle(controller)
  assert.equal(controller.snapshot.paused?.reason, undefined)
  const resumes = built.subagents.calls.filter((call) => call.method === 'resume')
  assert.ok(resumes.some((call) => call.id === 'session-seed-2' &&
    call.text === MESSAGES.resumed))
  built.subagents.complete(built.subagents.calls.filter((call) =>
    call.id === 'session-seed-1').at(-1)?.runId ?? '', '', PAUSED)
  await settle(controller)
  const reason = controller.snapshot.paused?.reason ?? ''
  assert.ok(reason.includes('Stop'))
  controller.close()
})
void test('a failed interrupt of a pause lets the agent finish', async () => {
  const { built, controller } = await stubRun({
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  built.subagents.failNext = new RpcError('failed', 'no such run')
  await controller.pause('test')
  assert.equal(controller.snapshot.agents[AGENT].pending?.pauseFor, undefined)
  built.subagents.complete('seed-1', '', PAUSED)
  await settle(controller)
  assert.equal(controller.snapshot.agents[AGENT].pending?.interrupted, true)
  const ledger = await readFile(join(built.runDir, 'ledger.md'), 'utf8')
  assert.ok(ledger.includes('ход не прерван'))
  controller.close()
})
void test('commands go on while a form of a stage waits for the human', async () => {
  const built = await buildRun()
  await withEnv({ WT_ROOT: join(built.root, 'worktrees') }, async () => {
    const controller = built.controller(STAGES)
    controller.start()
    await controller.begin({})
    await settle(controller)
    let open = (): void => undefined
    built.ui.gate = new Promise((resolve) => { open = resolve })
    built.subagents.complete(built.subagents.lastRun(), json(validSetup()))
    await settle(controller)
    await controller.pause('пока думаю')
    assert.ok(controller.snapshot.paused !== undefined)
    built.ui.script.push('Подтвердить')
    open()
    await settle(controller)
    assert.equal(controller.snapshot.worktree, undefined)
    await controller.resume()
    await settle(controller)
    assert.ok(controller.snapshot.worktree !== undefined)
    controller.close()
  })
})
void test('answers given during a pause reach the agent after continue', async () => {
  const { built, controller } = await stubRun()
  await controller.begin({}, 'inspection')
  await settle(controller)
  const questions = [{ id: 'q1', question: 'Как быть?' }]
  built.subagents.complete(built.subagents.lastRun(), json({ questions }))
  await settle(controller)
  await controller.pause('test')
  const before = built.subagents.calls.length
  built.ui.script.push('сам')
  await controller.showPrompts()
  await settle(controller)
  const decisions = await readFile(join(built.runDir, 'decisions.md'), 'utf8')
  assert.ok(decisions.includes('Как быть?'))
  assert.equal(built.subagents.calls.length, before)
  await controller.resume()
  await settle(controller)
  const call = built.subagents.calls.at(-1)
  assert.equal(call?.method, 'resume')
  assert.ok((call?.text ?? '').includes('Ответы человека'))
  controller.close()
})
void test('an amendment without an architect waits for one', async () => {
  const { built, controller } = await stubRun({ stage: { id: 'setup', data: {} } })
  await controller.amend('task', 'новая редакция')
  await settle(controller)
  assert.equal(controller.snapshot.amends.length, 1)
  assert.equal(built.subagents.calls.length, 0)
  const ledger = await readFile(join(built.runDir, 'ledger.md'), 'utf8')
  assert.ok(ledger.includes('поправка ждёт архитектора'))
  controller.close()
})
void test('a spawn of unknown outcome is launched again only on the word of the human',
  async () => {
    const { built, controller } = await stubRun()
    built.subagents.failNext = new RpcError('timeout', 'pi-subagents did not answer')
    await controller.begin({}, 'inspection')
    await settle(controller)
    assert.ok((controller.snapshot.paused?.reason ?? '').includes('неизвестен исход'))
    await controller.resume()
    await settle(controller)
    assert.equal(built.subagents.calls.length, 0)
    assert.ok(controller.snapshot.prompts.some((item) => item.target.kind === 'relaunch'))
    built.ui.script.push('1. Запустить заново')
    await controller.showPrompts()
    await settle(controller)
    assert.equal(built.subagents.calls.at(-1)?.method, 'spawn')
    controller.close()
  })
void test('an answer accepted before a restart reaches its stage after continue',
  async () => {
    const built = await buildRun({
      stage: { id: 'inspection', data: {} }, setup: validSetup(), worktree: true
    })
    built.state.inbox = {
      stage: 'inspection',
      answer: {
        agentKey: AGENT,
        role: 'scout',
        model: WORKER,
        purpose: 'stub',
        value: { decision: 'wait', reason: 'ok' },
        text: WAIT
      }
    }
    const controller = built.controller(STAGES)
    controller.start()
    await controller.reconcile()
    await settle(controller)
    assert.ok(controller.snapshot.paused !== undefined)
    await controller.resume()
    await settle(controller)
    assert.deepEqual(controller.snapshot.results.inspection, { done: true })
    assert.equal(controller.snapshot.inbox, undefined)
    controller.close()
  })
void test('a human reply accepted before a restart reaches the agent after continue',
  async () => {
    const built = await buildRun({
      stage: { id: 'inspection', data: {} },
      setup: validSetup(),
      worktree: true,
      agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
    })
    const pending = built.state.agents[AGENT].pending
    if (pending !== undefined) pending.asking = true
    built.state.prompts = [{
      id: 'p01',
      title: 'Вопросы агента',
      questions: [{ id: 'q1', question: 'Как быть?' }],
      target: { kind: 'agent', agentKey: AGENT },
      reply: { kind: 'answers', answers: { q1: { values: [], custom: 'сам' } } }
    }]
    const controller = built.controller(STAGES)
    controller.start()
    await controller.reconcile()
    await settle(controller)
    assert.ok(controller.snapshot.paused !== undefined)
    assert.equal(built.subagents.calls.length, 0)
    await controller.resume()
    await settle(controller)
    const call = built.subagents.calls.at(-1)
    assert.equal(call?.method, 'resume')
    assert.ok((call?.text ?? '').includes('сам'))
    assert.equal((await loadState(built.runDir)).prompts.length, 0)
    controller.close()
  })
void test('a launch the human declines is not made, continue asks again', async () => {
  const { built, controller } = await stubRun()
  built.subagents.failNext = new RpcError('timeout', 'pi-subagents did not answer')
  await controller.begin({}, 'inspection')
  await settle(controller)
  await controller.resume()
  await settle(controller)
  built.ui.script.push('2. Не запускать')
  await controller.showPrompts()
  await settle(controller)
  assert.ok(controller.snapshot.paused !== undefined)
  await controller.resume()
  await settle(controller)
  assert.equal(built.subagents.calls.length, 0)
  assert.ok(controller.snapshot.prompts.some((item) => item.target.kind === 'relaunch'))
  controller.close()
})
void test('a reopened paused run asks its agents nothing before continue', async () => {
  const { built, controller } = await stubRun({
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }], paused: 'test'
  })
  built.subagents.setStatus('x: task settled; session idle, 5 messages')
  await controller.reconcile()
  await settle(controller)
  assert.equal(built.subagents.calls.filter((call) => call.method === 'resume').length, 0)
  await controller.resume()
  await settle(controller)
  assert.equal(built.subagents.calls.at(-1)?.text, MESSAGES.repeat)
  controller.close()
})
void test('a stop of an agent waiting for the human retires it at once', async () => {
  const { built, controller } = await stubRun({
    agents: [{ role: 'executor', model: WORKER, running: RUNNING }]
  })
  const questions = [{ id: 'q1', question: 'Как быть?' }]
  built.subagents.complete('seed-1', json({ questions }))
  await settle(controller)
  assert.equal(controller.snapshot.prompts.length, 1)
  await controller.amend('task', 'стоп')
  await settle(controller)
  const architect = built.subagents.calls.at(-1)
  built.subagents.complete(architect?.runId ?? '', json({ action: 'stop', reason: 'x' }))
  await settle(controller)
  const record = controller.snapshot.agents[`executor/${WORKER}`]
  assert.equal(record.retired, true)
  assert.equal(record.pending, undefined)
  assert.equal(controller.snapshot.prompts.length, 0)
  assert.equal(built.subagents.calls.filter((call) => call.method === 'interrupt').length,
    0)
  controller.close()
})
void test('a reply to a supervisor request given in a pause joins the resumed turn',
  async () => {
    const { built, controller } = await stubRun({
      agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
    })
    await controller.pause('test')
    built.subagents.complete('seed-1', '', PAUSED)
    await settle(controller)
    built.ui.script.push('да')
    built.subagents.ask({
      runId: 'seed-1', replyTo: 'r1', agent: 'x', reason: 'need', message: 'Так?'
    })
    await settle(controller)
    await controller.resume()
    await settle(controller)
    const replies = built.subagents.calls.filter((call) => call.method === 'reply')
    assert.equal(replies.length, 0)
    const call = built.subagents.calls.at(-1)
    assert.equal(call?.method, 'resume')
    const text = call?.text ?? ''
    assert.ok(text.includes('Ответ человека на твой запрос: да'))
    assert.ok(text.includes(MESSAGES.resumed))
    controller.close()
  })
void test('a setup the checks keep refusing goes to the human', async () => {
  const built = await buildRun()
  const controller = built.controller(STAGES)
  controller.start()
  await controller.begin({})
  await settle(controller)
  const models = { ...validSetup().models, scout: [{ id: 'no/such', thinking: 'high' }] }
  for (let round = 1; round <= 4; round++) {
    built.subagents.complete(built.subagents.lastRun(), json(validSetup({ models })))
    await settle(controller)
  }
  assert.equal(built.subagents.calls.length, 4)
  assert.deepEqual(controller.snapshot.stage?.data,
    { step: 'confirm', proposal: validSetup({ models }) })
  const titles = controller.snapshot.prompts.map((item) => item.title)
  assert.ok(titles.includes('Настройка прогона'))
  controller.close()
})
void test('a stage handler that fails leaves none of its effects', async () => {
  const failing: Stage = {
    ...stub,
    onAnswer: async (ctx) => {
      await ctx.request({ ...SCOUT, role: 'expert' })
      await ctx.prompt('Форма', 'form')
      throw new Error('сбой этапа')
    }
  }
  const built = await buildRun({
    stage: { id: 'inspection', data: {} },
    setup: validSetup(),
    worktree: true,
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  const controller = built.controller({ setup: setupStage, inspection: failing })
  controller.start()
  built.subagents.complete('seed-1', WAIT)
  await settle(controller)
  assert.ok((controller.snapshot.paused?.reason ?? '').includes('сбой этапа'))
  assert.equal(built.subagents.calls.length, 0)
  const saved = await loadState(built.runDir)
  assert.equal(saved.prompts.length, 0)
  assert.equal(saved.inbox?.answer.agentKey, AGENT)
  controller.close()
})
void test('a request to an agent with a request out waits for its answer', async () => {
  const chained: Stage = {
    ...stub,
    onAnswer: async (ctx, data, answer) => {
      if (answer.role === 'expert') await ctx.request(SCOUT)
      return { kind: 'continue', data }
    }
  }
  const built = await buildRun({
    stage: { id: 'inspection', data: {} },
    setup: validSetup(),
    worktree: true,
    agents: [{ role: 'scout', model: WORKER, running: RUNNING },
      { role: 'expert', model: WORKER, running: RUNNING }]
  })
  const controller = built.controller({ setup: setupStage, inspection: chained })
  controller.start()
  built.subagents.complete('seed-2', WAIT)
  await settle(controller)
  assert.equal(built.subagents.calls.length, 0)
  assert.equal((await loadState(built.runDir)).outbox?.length, 1)
  built.subagents.complete('seed-1', WAIT)
  await settle(controller)
  const call = built.subagents.calls.at(-1)
  assert.equal(call?.method, 'resume')
  assert.equal(call?.id, 'session-seed-1')
  assert.equal(controller.snapshot.outbox, undefined)
  controller.close()
})
void test('answers saved before decisions.md got them reach it after a restart',
  async () => {
    const built = await buildRun({
      stage: { id: 'inspection', data: {} },
      setup: validSetup(),
      worktree: true,
      agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
    })
    const pending = built.state.agents[AGENT].pending
    if (pending !== undefined) pending.asking = true
    built.state.prompts = [{
      id: 'p01',
      title: 'Вопросы агента',
      file: join(built.runDir, 'questions-01.md'),
      questions: [{ id: 'q1', question: 'Куда идём?' }],
      target: { kind: 'agent', agentKey: AGENT },
      reply: { kind: 'answers', answers: { q1: { values: [], custom: 'вперёд' } } }
    }]
    const controller = built.controller(STAGES)
    controller.start()
    await controller.reconcile()
    await controller.resume()
    await settle(controller)
    const decisions = await readFile(join(built.runDir, 'decisions.md'), 'utf8')
    assert.ok(decisions.includes('Куда идём?') && decisions.includes('вперёд'))
    assert.ok((built.subagents.calls.at(-1)?.text ?? '').includes('вперёд'))
    controller.close()
  })
void test('a delivery of unknown outcome repeats the answers, not the assignment',
  async () => {
    const { built, controller } = await stubRun({
      agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
    })
    built.subagents.complete('seed-1', json({ questions: [{ id: 'q1', question: '?' }] }))
    await settle(controller)
    built.subagents.failNext = new RpcError('timeout', 'pi-subagents did not answer')
    built.ui.script.push('ответ')
    await controller.showPrompts()
    await settle(controller)
    assert.ok((controller.snapshot.paused?.reason ?? '').includes('неизвестен исход'))
    built.subagents.setStatus('x: task settled; session idle, 5 messages')
    await controller.resume()
    await settle(controller)
    const call = built.subagents.calls.at(-1)
    assert.equal(call?.method, 'resume')
    assert.ok((call?.text ?? '').includes('Ответы человека'))
    controller.close()
  })
void test('a pause set on a restart interrupts no agent', async () => {
  const built = await buildRun({
    stage: { id: 'inspection', data: {} },
    setup: validSetup(),
    worktree: true,
    agents: [{ role: 'expert', model: WORKER, running: RUNNING }]
  })
  built.state.inbox = {
    stage: 'inspection',
    answer: {
      agentKey: AGENT, role: 'scout', model: WORKER, purpose: 'stub', value: {}, text: ''
    }
  }
  built.subagents.setStatus('x: task running; session running, 3 messages')
  const controller = built.controller(STAGES)
  controller.start()
  await controller.reconcile()
  await settle(controller)
  assert.ok(controller.snapshot.paused !== undefined)
  const sent = built.subagents.calls.filter((call) => call.method !== 'status')
  assert.equal(sent.length, 0)
  controller.close()
})
void test('a stop that finds the turn finished logs the dropped result', async () => {
  const { built, controller } = await stubRun({
    agents: [{ role: 'executor', model: WORKER, running: RUNNING }]
  })
  await controller.amend('task', 'стоп')
  await settle(controller)
  const architect = built.subagents.calls.at(-1)
  built.subagents.complete(architect?.runId ?? '', json({ action: 'stop', reason: 'x' }))
  await settle(controller)
  built.subagents.complete('seed-1', WAIT)
  await settle(controller)
  assert.equal(controller.snapshot.agents[`executor/${WORKER}`].retired, true)
  const ledger = await readFile(join(built.runDir, 'ledger.md'), 'utf8')
  assert.ok(ledger.includes('итог законченного хода отброшен'))
  controller.close()
})
void test('a supervisor reply before the interrupt of a pause lands joins the resume',
  async () => {
    const { built, controller } = await stubRun({
      agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
    })
    await controller.pause('test')
    built.ui.script.push('да')
    built.subagents.ask({
      runId: 'seed-1', replyTo: 'r1', agent: 'x', reason: 'need', message: 'Так?'
    })
    await settle(controller)
    await controller.resume()
    await settle(controller)
    built.subagents.complete('seed-1', '', PAUSED)
    await settle(controller)
    const replies = built.subagents.calls.filter((call) => call.method === 'reply')
    assert.equal(replies.length, 0)
    const text = built.subagents.calls.at(-1)?.text ?? ''
    assert.ok(text.includes('Ответ человека на твой запрос: да'))
    controller.close()
  })
void test('an effect that fails before its own save leaves the step handled',
  async () => {
    let handled = 0
    // The request fails on its missing template, before it saves anything.
    const broken: Stage = {
      ...stub,
      onAnswer: async (ctx) => {
        handled++
        await ctx.request({
          ...SCOUT, role: 'expert', template: { stage: 'watch', name: 'missing' }
        })
        return { kind: 'continue', data: { handled: true } }
      }
    }
    const built = await buildRun({
      stage: { id: 'inspection', data: {} },
      setup: validSetup(),
      worktree: true,
      agents: [{ role: 'scout', model: WORKER, running: RUNNING },
        { role: 'expert', model: WORKER }]
    })
    const controller = built.controller({ setup: setupStage, inspection: broken })
    controller.start()
    built.subagents.complete('seed-1', WAIT)
    await settle(controller)
    assert.ok((controller.snapshot.paused?.reason ?? '').includes('ошибка регламента'))
    const saved = await loadState(built.runDir)
    assert.equal(saved.inbox, undefined)
    assert.deepEqual(saved.stage?.data, { handled: true })
    assert.equal(saved.outbox?.length, 1)
    await controller.resume()
    await settle(controller)
    assert.equal(handled, 1)
    controller.close()
  })
void test('a request that onFailure leaves for a busy agent outlives the drain',
  async () => {
    const failing: Stage = {
      ...stub,
      onAnswer: async (ctx, data, answer) => {
        if (answer.role === 'scout') await ctx.request({ ...SCOUT, role: 'expert' })
        return { kind: 'continue', data }
      },
      onFailure: async (ctx, data) => {
        await ctx.request({ ...SCOUT, role: 'executor' })
        return { kind: 'continue', data }
      }
    }
    const built = await buildRun({
      stage: { id: 'inspection', data: {} },
      setup: validSetup(),
      worktree: true,
      agents: [{ role: 'scout', model: WORKER, running: RUNNING },
        { role: 'executor', model: WORKER, running: RUNNING }]
    })
    const controller = built.controller({ setup: setupStage, inspection: failing })
    controller.start()
    built.subagents.failNext = new RpcError('error', 'boom')
    built.subagents.complete('seed-1', WAIT)
    await settle(controller)
    assert.equal(controller.snapshot.paused, undefined)
    assert.equal((await loadState(built.runDir)).outbox?.length, 1)
    built.subagents.complete('seed-2', WAIT)
    await settle(controller)
    const call = built.subagents.calls.at(-1)
    assert.equal(call?.method, 'resume')
    assert.equal(call?.id, 'session-seed-2')
    controller.close()
  })
void test('a stop saved before a restart waits for continue', async () => {
  const built = await buildRun({
    stage: { id: 'inspection', data: {} },
    setup: validSetup(),
    worktree: true,
    paused: 'test',
    agents: [{ role: 'executor', model: WORKER, running: RUNNING }]
  })
  built.state.outbox = [{ kind: 'retire', agentKey: `executor/${WORKER}` }]
  built.subagents.setStatus('x: task running; session running, 3 messages')
  const controller = built.controller(STAGES)
  controller.start()
  await controller.reconcile()
  await settle(controller)
  const interrupts = (): number =>
    built.subagents.calls.filter((call) => call.method === 'interrupt').length
  assert.equal(interrupts(), 0)
  assert.equal(controller.snapshot.outbox?.length, 1)
  await controller.resume()
  await settle(controller)
  assert.equal(interrupts(), 1)
  assert.equal(controller.snapshot.outbox, undefined)
  controller.close()
})
void test('a handler that exits with a request is refused', async () => {
  const leaving: Stage = {
    ...stub,
    onAnswer: async (ctx) => {
      await ctx.request({ ...SCOUT, role: 'expert' })
      return { kind: 'exit', result: {} }
    }
  }
  const built = await buildRun({
    stage: { id: 'inspection', data: {} },
    setup: validSetup(),
    worktree: true,
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  const controller = built.controller({ setup: setupStage, inspection: leaving })
  controller.start()
  built.subagents.complete('seed-1', WAIT)
  await settle(controller)
  assert.ok((controller.snapshot.paused?.reason ?? '').includes('вышел с запросами'))
  assert.equal(built.subagents.calls.length, 0)
  const saved = await loadState(built.runDir)
  assert.equal(saved.stage?.id, 'inspection')
  assert.equal(saved.inbox?.answer.agentKey, AGENT)
  controller.close()
})
void test('continue enters a stage whose entry failed', async () => {
  let entries = 0
  const flaky: Stage = {
    ...stub,
    enter: async (ctx) => {
      entries++
      if (entries === 1) throw new Error('сбой входа')
      await ctx.request(SCOUT)
      return { kind: 'continue', data: { asked: 1 } }
    }
  }
  const built = await buildRun({ setup: validSetup(), worktree: true })
  const controller = built.controller({ setup: setupStage, inspection: flaky })
  controller.start()
  await controller.begin({}, 'inspection')
  await settle(controller)
  assert.ok((controller.snapshot.paused?.reason ?? '').includes('сбой входа'))
  const saved = await loadState(built.runDir)
  assert.equal(saved.phase, 'waiting')
  assert.equal(saved.next?.id, 'inspection')
  await controller.resume()
  await settle(controller)
  assert.equal(entries, 2)
  assert.deepEqual(controller.snapshot.stage, { id: 'inspection', data: { asked: 1 } })
  assert.equal(built.subagents.calls.at(-1)?.method, 'spawn')
  controller.close()
})
void test('continue stops at a held result that pauses the run again', async () => {
  const built = await buildRun({
    stage: { id: 'inspection', data: {} },
    setup: validSetup(),
    worktree: true,
    paused: 'test',
    agents: [{ role: 'scout', model: WORKER, running: RUNNING },
      { role: 'expert', model: WORKER, running: RUNNING }]
  })
  const invalid = { success: true, state: 'done', output: 'не json' }
  for (const record of Object.values(built.state.agents)) {
    if (record.pending !== undefined) record.pending.held = invalid
  }
  const scout = built.state.agents[AGENT].pending
  if (scout !== undefined) scout.corrections = 3
  const controller = built.controller(STAGES)
  controller.start()
  await controller.resume()
  await settle(controller)
  assert.ok((controller.snapshot.paused?.reason ?? '').includes('не по схеме'))
  assert.equal(built.subagents.calls.length, 0)
  assert.ok(controller.snapshot.agents[`expert/${WORKER}`].pending?.held !== undefined)
  controller.close()
})
void test('a failed request that onFailure leaves with a request stays pending',
  async () => {
    const leaving: Stage = {
      ...stub,
      onAnswer: async (ctx, data) => {
        await ctx.request({ ...SCOUT, role: 'expert' })
        return { kind: 'continue', data }
      },
      onFailure: async (ctx) => {
        await ctx.request(SCOUT)
        return { kind: 'exit', result: {} }
      }
    }
    const built = await buildRun({
      stage: { id: 'inspection', data: {} },
      setup: validSetup(),
      worktree: true,
      agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
    })
    const controller = built.controller({ setup: setupStage, inspection: leaving })
    controller.start()
    built.subagents.failNext = new RpcError('error', 'boom')
    built.subagents.complete('seed-1', WAIT)
    await settle(controller)
    assert.ok((controller.snapshot.paused?.reason ?? '').includes('вышел с запросами'))
    const saved = await loadState(built.runDir)
    assert.ok(saved.agents[`expert/${WORKER}`].pending !== undefined)
    assert.equal(saved.stage?.id, 'inspection')
    controller.close()
  })
void test('a stop answered during a pause goes before the interrupted turn resumes',
  async () => {
    const built = await buildRun({
      stage: { id: 'inspection', data: {} },
      setup: validSetup(),
      worktree: true,
      paused: 'test',
      agents: [{ role: 'executor', model: WORKER, running: RUNNING }]
    })
    const executor = `executor/${WORKER}`
    const pending = built.state.agents[executor].pending
    if (pending !== undefined) pending.interrupted = true
    built.state.inbox = {
      stage: 'inspection',
      answer: {
        agentKey: `architect/${WORKER}`,
        role: 'architect',
        model: WORKER,
        purpose: 'core:amend',
        value: { action: 'stop', reason: 'x' },
        text: ''
      }
    }
    const controller = built.controller(STAGES)
    controller.start()
    await controller.resume()
    await settle(controller)
    assert.equal(built.subagents.calls.length, 0)
    assert.equal(controller.snapshot.agents[executor].retired, true)
    const ledger = await readFile(join(built.runDir, 'ledger.md'), 'utf8')
    assert.ok(ledger.includes('прерванный ход не продолжен'))
    controller.close()
  })
void test('an effect that fails after its first save is not done again', async () => {
  const built = await buildRun({
    stage: { id: 'inspection', data: {} },
    setup: validSetup(),
    worktree: true,
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  const ledger = join(built.runDir, 'ledger.md')
  const asking: Stage = {
    ...stub,
    onAnswer: async (ctx, data) => {
      // The ledger breaks after the step: the question is saved, its log line fails.
      await rm(ledger)
      await mkdir(ledger)
      await ctx.ask('Вопрос этапа', [{ id: 'q1', question: 'Так?' }], 'q')
      return { kind: 'continue', data }
    }
  }
  const controller = built.controller({ setup: setupStage, inspection: asking })
  controller.start()
  built.subagents.complete('seed-1', WAIT)
  await settle(controller)
  await rm(ledger, { recursive: true })
  await writeFile(ledger, '')
  await controller.reconcile()
  await settle(controller)
  assert.equal(controller.snapshot.prompts.length, 1)
  assert.equal((await loadState(built.runDir)).prompts.length, 1)
  controller.close()
})
void test('a stop of an agent with a held result logs the dropped result', async () => {
  const built = await buildRun({
    stage: { id: 'inspection', data: {} },
    setup: validSetup(),
    worktree: true,
    paused: 'test',
    agents: [{ role: 'executor', model: WORKER, running: RUNNING }]
  })
  const executor = `executor/${WORKER}`
  const pending = built.state.agents[executor].pending
  if (pending !== undefined) pending.held = { success: true, state: 'done', output: WAIT }
  built.state.inbox = {
    stage: 'inspection',
    answer: {
      agentKey: `architect/${WORKER}`,
      role: 'architect',
      model: WORKER,
      purpose: 'core:amend',
      value: { action: 'stop', reason: 'x' },
      text: ''
    }
  }
  const controller = built.controller(STAGES)
  controller.start()
  await controller.resume()
  await settle(controller)
  assert.equal(controller.snapshot.agents[executor].retired, true)
  const ledgerText = await readFile(join(built.runDir, 'ledger.md'), 'utf8')
  assert.ok(ledgerText.includes('отложенный итог хода отброшен'))
  controller.close()
})
void test('a held stop of the architect goes before an interrupted turn resumes',
  async () => {
    const { built, controller } = await stubRun({
      agents: [{ role: 'executor', model: WORKER, running: RUNNING }]
    })
    await controller.amend('task', 'стоп')
    await settle(controller)
    const architect = built.subagents.calls.at(-1)
    await controller.pause('test')
    await settle(controller)
    const stop = json({ action: 'stop', reason: 'x' })
    built.subagents.complete(architect?.runId ?? '', stop)
    built.subagents.complete('seed-1', '', PAUSED)
    await settle(controller)
    await controller.resume()
    await settle(controller)
    const resumed = built.subagents.calls.filter((call) =>
      call.method === 'resume' && call.id === 'session-seed-1')
    assert.equal(resumed.length, 0)
    assert.equal(controller.snapshot.agents[`executor/${WORKER}`].retired, true)
    controller.close()
  })
void test('a stop drops the requests waiting for its agent', async () => {
  const queuing: Stage = {
    ...stub,
    onAnswer: async (ctx, data) => {
      await ctx.request({ ...SCOUT, role: 'executor' })
      return { kind: 'continue', data }
    }
  }
  const built = await buildRun({
    stage: { id: 'inspection', data: {} },
    setup: validSetup(),
    worktree: true,
    agents: [{ role: 'scout', model: WORKER, running: RUNNING },
      { role: 'executor', model: WORKER, running: RUNNING }]
  })
  const controller = built.controller({ setup: setupStage, inspection: queuing })
  controller.start()
  built.subagents.complete('seed-1', WAIT)
  await settle(controller)
  assert.equal(controller.snapshot.outbox?.length, 1)
  await controller.amend('task', 'стоп')
  await settle(controller)
  const architect = built.subagents.calls.at(-1)
  built.subagents.complete(architect?.runId ?? '', json({ action: 'stop', reason: 'x' }))
  await settle(controller)
  built.subagents.complete('seed-2', '', PAUSED)
  await settle(controller)
  assert.equal(controller.snapshot.paused, undefined)
  assert.equal(controller.snapshot.outbox, undefined)
  assert.equal(controller.snapshot.agents[`executor/${WORKER}`].retired, true)
  controller.close()
})
void test('a stop reaches the hook of its stage before its answer leaves the state',
  async () => {
    const built = await buildRun({
      stage: { id: 'inspection', data: {} },
      setup: validSetup(),
      worktree: true,
      agents: [{ role: 'executor', model: WORKER, running: RUNNING }]
    })
    const executor = `executor/${WORKER}`
    // What the disk holds while the hook runs: a crash then replays the saved answer.
    const seen: Array<{ inbox: boolean, retire: boolean, retired: boolean }> = []
    const holding: Stage = {
      ...stub,
      onAmendSettled: async (_ctx, data, action) => {
        const disk = await loadState(built.runDir)
        seen.push({
          inbox: disk.inbox !== undefined,
          retire: (disk.outbox ?? []).some((effect) => effect.kind === 'retire'),
          retired: disk.agents[executor].retired === true
        })
        // The first call fails as a crash before the save of the hook would.
        if (seen.length === 1) throw new Error('сбой хука')
        return { kind: 'continue', data: { ...(data as object), held: action } }
      }
    }
    const controller = built.controller({ setup: setupStage, inspection: holding })
    controller.start()
    await controller.amend('task', 'стоп')
    await settle(controller)
    const architect = built.subagents.calls.at(-1)
    const stop = json({ action: 'stop', reason: 'x' })
    built.subagents.complete(architect?.runId ?? '', stop)
    await settle(controller)
    const failed = await loadState(built.runDir)
    assert.ok(failed.paused !== undefined)
    assert.ok(failed.inbox !== undefined)
    assert.equal(failed.amends.length, 1)
    assert.equal((failed.outbox ?? []).some((effect) => effect.kind === 'retire'), false)
    assert.notEqual(failed.agents[executor].retired, true)
    await controller.resume()
    await settle(controller)
    built.subagents.complete('seed-1', '', PAUSED)
    await settle(controller)
    const clean = { inbox: true, retire: false, retired: false }
    assert.deepEqual(seen, [clean, clean])
    const saved = await loadState(built.runDir)
    assert.equal(saved.inbox, undefined)
    assert.deepEqual(saved.amends, [])
    assert.deepEqual(saved.stage?.data, { held: 'stop' })
    assert.equal(saved.agents[executor].retired, true)
    controller.close()
  })
void test('a stage that exits drops the open requests of its other agents', async () => {
  const { built, controller } = await stubRun({
    agents: [{ role: 'scout', model: WORKER, running: RUNNING },
      { role: 'expert', model: WORKER, running: RUNNING }]
  })
  built.subagents.complete('seed-1', WAIT)
  await settle(controller)
  assert.deepEqual(controller.snapshot.results.inspection, { done: true })
  const expert = controller.snapshot.agents[`expert/${WORKER}`]
  assert.equal(expert.intent, 'drop')
  const interrupts = built.subagents.calls.filter((call) => call.method === 'interrupt')
  assert.deepEqual(interrupts.map((call) => call.id), ['session-seed-2'])
  built.subagents.complete('seed-2', '', PAUSED)
  await settle(controller)
  assert.equal(expert.pending, undefined)
  assert.equal(expert.intent, undefined)
  assert.equal(controller.snapshot.paused, undefined)
  const ledger = await readFile(join(built.runDir, 'ledger.md'), 'utf8')
  assert.ok(ledger.includes('запрос отброшен при выходе этапа'))
  assert.ok(ledger.includes('итог хода снятого запроса отброшен'))
  controller.close()
})
void test('a failed interrupt of a dropped request keeps the agent busy', async () => {
  const { built, controller } = await stubRun({
    agents: [{ role: 'scout', model: WORKER, running: RUNNING },
      { role: 'expert', model: WORKER, running: RUNNING }]
  })
  // The exit sends no other call before the interrupt of the expert.
  built.subagents.failNext = new RpcError('timeout', 'pi-subagents did not answer')
  built.subagents.complete('seed-1', WAIT)
  await settle(controller)
  const expert = controller.snapshot.agents[`expert/${WORKER}`]
  assert.equal(expert.pending?.runId, 'seed-2')
  built.subagents.complete('seed-2', json({ decision: 'details', reason: 'late' }))
  await settle(controller)
  assert.equal(expert.pending, undefined)
  assert.equal(controller.snapshot.paused, undefined)
  assert.equal(controller.snapshot.inbox, undefined)
  controller.close()
})
void test('a stage that exits drops its queued requests and forms', async () => {
  const forming: Stage = {
    ...stub,
    onAnswer: async (ctx, data, answer) => {
      const value = answer.value as { decision: string }
      if (value.decision === 'wait') return { kind: 'exit', result: { done: true } }
      // The scout is busy: the request waits in the outbox.
      await ctx.request(SCOUT)
      await ctx.ask('Форма этапа', [{ id: 'q1', question: 'Так?' }], 'f')
      return { kind: 'continue', data }
    }
  }
  const built = await buildRun({
    stage: { id: 'inspection', data: {} },
    setup: validSetup(),
    worktree: true,
    agents: [{ role: 'scout', model: WORKER, running: RUNNING },
      { role: 'expert', model: WORKER, running: RUNNING }]
  })
  const controller = built.controller({ setup: setupStage, inspection: forming })
  controller.start()
  built.subagents.complete('seed-2', json({ decision: 'details', reason: 'ok' }))
  await settle(controller)
  assert.equal(controller.snapshot.outbox?.length, 1)
  assert.equal(controller.snapshot.prompts.length, 1)
  built.subagents.complete('seed-1', WAIT)
  await settle(controller)
  assert.deepEqual(controller.snapshot.results.inspection, { done: true })
  assert.equal(controller.snapshot.outbox, undefined)
  assert.equal(controller.snapshot.prompts.length, 0)
  const scoutCalls = built.subagents.calls.filter((call) =>
    call.id === 'session-seed-1' && call.method !== 'status')
  assert.deepEqual(scoutCalls, [])
  controller.close()
})
void test('an amendment outlives the exit of the stage before its answer', async () => {
  const { built, controller } = await stubRun({
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  await controller.amend('task', 'новая редакция')
  await settle(controller)
  const architect = built.subagents.calls.at(-1)
  assert.equal(controller.snapshot.amends.length, 1)
  built.subagents.complete('seed-1', WAIT)
  await settle(controller)
  built.subagents.complete(architect?.runId ?? '', '', PAUSED)
  await settle(controller)
  assert.equal(controller.snapshot.amends.length, 1)
  const ledger = await readFile(join(built.runDir, 'ledger.md'), 'utf8')
  assert.ok(ledger.includes('поправка ждёт архитектора'))
  controller.close()
})
void test('a request to a stopped agent without fresh pauses the run once', async () => {
  const built = await buildRun({
    stage: { id: 'inspection', data: {} },
    setup: validSetup(),
    worktree: true,
    paused: 'test',
    agents: [{ role: 'executor', model: WORKER }]
  })
  const executor = `executor/${WORKER}`
  built.state.agents[executor].retired = true
  built.state.outbox = [
    { kind: 'request', stage: 'inspection', spec: { ...SCOUT, role: 'executor' } }
  ]
  const controller = built.controller(STAGES)
  controller.start()
  await controller.resume()
  await settle(controller)
  assert.ok((controller.snapshot.paused?.reason ?? '').includes('без fresh'))
  assert.equal(controller.snapshot.outbox, undefined)
  await controller.resume()
  await settle(controller)
  assert.equal(controller.snapshot.paused, undefined)
  assert.equal(built.subagents.calls.length, 0)
  controller.close()
})
void test('a stop of a busy agent records the stop with its dropped requests',
  async () => {
    const built = await buildRun({
      stage: { id: 'inspection', data: {} },
      setup: validSetup(),
      worktree: true,
      paused: 'test',
      agents: [{ role: 'executor', model: WORKER, running: RUNNING }]
    })
    const executor = `executor/${WORKER}`
    built.state.outbox = [
      { kind: 'retire', agentKey: executor },
      { kind: 'request', stage: 'inspection', spec: { ...SCOUT, role: 'executor' } }
    ]
    // The interrupt hangs: what state.json holds then is what a restart would find.
    const release: Array<() => void> = []
    built.subagents.interrupt = async () => {
      await new Promise<void>((resolve) => { release.push(resolve) })
    }
    const controller = built.controller(STAGES)
    controller.start()
    const resumed = controller.resume()
    for (let round = 0; round < 300 && release.length === 0; round++) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.equal(release.length, 1)
    const saved = await loadState(built.runDir)
    assert.equal(saved.agents[executor].intent, 'retire')
    assert.equal(saved.outbox?.length ?? 0, 0)
    for (const done of release) done()
    await resumed
    built.subagents.complete('seed-1', '', PAUSED)
    await settle(controller)
    assert.equal(controller.snapshot.agents[executor].retired, true)
    controller.close()
  })
void test('a Stop of the human on a dropped turn pauses the run', async () => {
  const { built, controller } = await stubRun({
    agents: [{ role: 'scout', model: WORKER, running: RUNNING },
      { role: 'expert', model: WORKER, running: RUNNING }]
  })
  built.subagents.failNext = new RpcError('timeout', 'pi-subagents did not answer')
  built.subagents.complete('seed-1', WAIT)
  await settle(controller)
  built.subagents.complete('seed-2', '', PAUSED)
  await settle(controller)
  assert.equal(controller.snapshot.agents[`expert/${WORKER}`].pending, undefined)
  assert.ok((controller.snapshot.paused?.reason ?? '').includes('Stop'))
  controller.close()
})
void test('a stage that exits drops the supervisor contacts of its agents', async () => {
  const { built, controller } = await stubRun({
    agents: [{ role: 'scout', model: WORKER, running: RUNNING },
      { role: 'expert', model: WORKER, running: RUNNING }]
  })
  built.subagents.ask({
    runId: 'seed-2', replyTo: 'r1', agent: 'x', reason: 'need', message: 'Так?'
  })
  await settle(controller)
  assert.equal(controller.snapshot.prompts.length, 1)
  built.subagents.complete('seed-1', WAIT)
  await settle(controller)
  assert.equal(controller.snapshot.prompts.length, 0)
  controller.close()
})
void test('a launch of unknown outcome dropped by an exit waits for the human',
  async () => {
    const built = await buildRun({
      stage: { id: 'inspection', data: {} },
      setup: validSetup(),
      worktree: true,
      agents: [{ role: 'scout', model: WORKER, running: RUNNING },
        { role: 'expert', model: WORKER, running: RUNNING }]
    })
    const expert = built.state.agents[`expert/${WORKER}`]
    const pending = expert.pending
    if (pending !== undefined) {
      pending.runId = undefined
      pending.stale = true
      pending.unknownLaunch = true
    }
    expert.sessionKey = undefined
    const controller = built.controller(STAGES)
    controller.start()
    built.subagents.complete('seed-1', WAIT)
    await settle(controller)
    const live = controller.snapshot.agents[`expert/${WORKER}`]
    assert.equal(live.pending?.unknownLaunch, true)
    assert.equal(live.intent, 'drop')
    await controller.resume()
    await settle(controller)
    const asked = controller.snapshot.prompts.find((item) =>
      item.target.kind === 'relaunch')
    assert.ok(asked?.questions?.[0].question.includes('Освободить') === true)
    built.ui.script.push('1. Освободить')
    await controller.showPrompts()
    await settle(controller)
    assert.equal(live.pending, undefined)
    assert.equal(built.subagents.calls.some((call) => call.method === 'spawn'), false)
    controller.close()
  })
void test('an idle session of a stop or a dropped request ends it on a restart',
  async () => {
    const built = await buildRun({
      stage: { id: 'inspection', data: {} },
      setup: validSetup(),
      worktree: true,
      agents: [{ role: 'executor', model: WORKER, running: RUNNING },
        { role: 'expert', model: WORKER, running: RUNNING }]
    })
    built.state.agents[`executor/${WORKER}`].intent = 'retire'
    built.state.agents[`expert/${WORKER}`].intent = 'drop'
    const controller = built.controller(STAGES)
    controller.start()
    await controller.reconcile()
    await settle(controller)
    const executor = controller.snapshot.agents[`executor/${WORKER}`]
    const expert = controller.snapshot.agents[`expert/${WORKER}`]
    assert.equal(executor.retired, true)
    assert.equal(executor.pending, undefined)
    assert.equal(expert.pending, undefined)
    assert.equal(expert.retired, undefined)
    const sent = built.subagents.calls.filter((call) =>
      call.method === 'resume' || call.method === 'spawn')
    assert.deepEqual(sent, [])
    // The interrupt of the dropped request goes out again after the restart.
    const interrupts = built.subagents.calls.filter((call) => call.method === 'interrupt')
    assert.deepEqual(interrupts.map((call) => call.id), ['session-seed-2'])
    controller.close()
  })
void test('a stop under way stays a stop when its stage exits', async () => {
  const built = await buildRun({
    stage: { id: 'inspection', data: {} },
    setup: validSetup(),
    worktree: true,
    agents: [{ role: 'scout', model: WORKER, running: RUNNING },
      { role: 'executor', model: WORKER, running: RUNNING }]
  })
  const executor = `executor/${WORKER}`
  built.state.agents[executor].intent = 'retire'
  const controller = built.controller(STAGES)
  controller.start()
  built.subagents.complete('seed-1', WAIT)
  await settle(controller)
  assert.equal(controller.snapshot.agents[executor].intent, 'retire')
  built.subagents.complete('seed-2', '', PAUSED)
  await settle(controller)
  assert.equal(controller.snapshot.agents[executor].retired, true)
  assert.equal(controller.snapshot.paused, undefined)
  controller.close()
})
void test('a stop of a launch of unknown outcome interrupts its session', async () => {
  const built = await buildRun({
    stage: { id: 'inspection', data: {} },
    setup: validSetup(),
    worktree: true,
    paused: 'test',
    agents: [{ role: 'executor', model: WORKER, running: RUNNING }]
  })
  const executor = `executor/${WORKER}`
  const pending = built.state.agents[executor].pending
  if (pending !== undefined) {
    pending.runId = undefined
    pending.stale = true
    pending.unknownLaunch = true
  }
  built.state.outbox = [{ kind: 'retire', agentKey: executor }]
  const controller = built.controller(STAGES)
  controller.start()
  await controller.resume()
  await settle(controller)
  assert.equal(controller.snapshot.agents[executor].retired, true)
  const interrupts = built.subagents.calls.filter((call) => call.method === 'interrupt')
  assert.deepEqual(interrupts.map((call) => call.id), ['session-seed-1'])
  assert.equal(controller.snapshot.paused, undefined)
  controller.close()
})
void test('a stop of a launch no session names goes to the human', async () => {
  for (const kind of ['terminal', 'spawn', 'refused'] as const) {
    const built = await buildRun({
      stage: { id: 'inspection', data: {} },
      setup: validSetup(),
      worktree: true,
      paused: 'test',
      agents: [{ role: 'executor', model: WORKER, running: RUNNING }]
    })
    const executor = `executor/${WORKER}`
    const record = built.state.agents[executor]
    // The terminal names the run of a resume only in its reply; a spawn has no session.
    if (kind === 'terminal') {
      record.sessionKey = 'seed-1'
      record.sessionByRun = true
    } else if (kind === 'spawn') {
      record.sessionKey = undefined
    }
    if (record.pending !== undefined) {
      record.pending.runId = undefined
      record.pending.stale = true
      record.pending.unknownLaunch = true
    }
    built.state.outbox = [{ kind: 'retire', agentKey: executor }]
    const controller = built.controller(STAGES)
    controller.start()
    // pi-web refuses the interrupt of the session the launch may run in.
    const refusal = new RpcError('timeout', 'no answer')
    if (kind === 'refused') built.subagents.failNext = refusal
    // The stop reaches the ledger right after its save: a crash here must find the pause.
    const ledger = controller.ledger as { event: (text: string) => Promise<void> }
    const event = ledger.event
    const onDisk: boolean[] = []
    ledger.event = async (text) => {
      if (text.startsWith(`${executor}: остановлен`)) {
        const saved = readFileSync(statePath(built.runDir), 'utf8')
        onDisk.push((JSON.parse(saved) as RunState).paused !== undefined)
      }
      await event(text)
    }
    await controller.resume()
    await settle(controller)
    assert.equal(controller.snapshot.agents[executor].retired, true, kind)
    assert.equal(built.subagents.calls.filter((call) => call.method === 'interrupt')
      .length, 0, kind)
    assert.equal(built.subagents.failNext, undefined, kind)
    assert.ok((controller.snapshot.paused?.reason ?? '').includes('запуск неизвестного'),
      kind)
    assert.deepEqual(onDisk, [true], kind)
    controller.close()
  }
})
void test('the poll does not send a deferred launch of unknown outcome', async () => {
  const built = await buildRun({
    stage: { id: 'inspection', data: {} },
    setup: validSetup(),
    worktree: true,
    agents: [{ role: 'executor', model: WORKER, running: RUNNING }]
  })
  const pending = built.state.agents[`executor/${WORKER}`].pending
  if (pending !== undefined) {
    pending.runId = undefined
    pending.deferred = 'повтор'
    pending.stale = true
    pending.unknownLaunch = true
  }
  const controller = built.controller(STAGES, { pollMs: 5 })
  controller.start()
  await new Promise((resolve) => setTimeout(resolve, 60))
  await settle(controller)
  const sent = built.subagents.calls.filter((call) =>
    call.method === 'resume' || call.method === 'spawn')
  assert.deepEqual(sent, [])
  controller.close()
})
void test('a supervisor request of a dropped turn asks nothing', async () => {
  const { built, controller } = await stubRun({
    agents: [{ role: 'scout', model: WORKER, running: RUNNING },
      { role: 'expert', model: WORKER, running: RUNNING }]
  })
  built.subagents.complete('seed-1', WAIT)
  await settle(controller)
  built.subagents.ask({
    runId: 'seed-2', replyTo: 'r1', agent: 'x', reason: 'need', message: 'Так?'
  })
  await settle(controller)
  assert.equal(controller.snapshot.prompts.length, 0)
  // A late request of the same turn after its completion asks nothing either.
  built.subagents.complete('seed-2', '', PAUSED)
  await settle(controller)
  built.subagents.ask({
    runId: 'seed-2', replyTo: 'r2', agent: 'x', reason: 'need', message: 'Так?'
  })
  await settle(controller)
  assert.equal(controller.snapshot.prompts.length, 0)
  controller.close()
})
void test('a supervisor request of a turn whose stop failed to interrupt asks nothing',
  async () => {
    const built = await buildRun({
      stage: { id: 'inspection', data: {} },
      setup: validSetup(),
      worktree: true,
      paused: 'test',
      agents: [{ role: 'executor', model: WORKER, running: RUNNING }]
    })
    const executor = `executor/${WORKER}`
    built.state.outbox = [{ kind: 'retire', agentKey: executor }]
    built.subagents.interrupt = async () => {
      throw new RpcError('failed', 'no interrupt')
    }
    const controller = built.controller(STAGES)
    controller.start()
    await controller.resume()
    await settle(controller)
    assert.equal(controller.snapshot.agents[executor].retired, true)
    built.subagents.ask({
      runId: 'seed-1', replyTo: 'r1', agent: 'x', reason: 'need', message: 'Так?'
    })
    await settle(controller)
    assert.equal(controller.snapshot.prompts.length, 0)
    controller.close()
  })
void test('a restart of a paused run interrupts a dropped turn only on continue',
  async () => {
    const built = await buildRun({
      stage: { id: 'inspection', data: {} },
      setup: validSetup(),
      worktree: true,
      paused: 'test',
      agents: [{ role: 'expert', model: WORKER, running: RUNNING }]
    })
    built.state.agents[`expert/${WORKER}`].intent = 'drop'
    built.subagents.setStatus('x: task running; session running, 3 messages')
    const controller = built.controller(STAGES)
    controller.start()
    await controller.reconcile()
    await settle(controller)
    const interrupts = (): number => built.subagents.calls
      .filter((call) => call.method === 'interrupt').length
    assert.equal(interrupts(), 0)
    await controller.resume()
    await settle(controller)
    assert.equal(interrupts(), 1)
    controller.close()
  })
void test('a launch reply without a run id is a launch of unknown outcome', async () => {
  const { built, controller } = await stubRun({
    agents: [{ role: 'executor', model: WORKER, running: RUNNING }]
  })
  built.subagents.failNext = new RpcError('bad_reply', 'spawn reply without a run id')
  await controller.amend('task', 'стоп')
  await settle(controller)
  assert.ok(controller.snapshot.paused?.reason.includes('неизвестен исход') === true)
  const spawns = (): number => built.subagents.calls
    .filter((call) => call.method === 'spawn').length
  assert.equal(spawns(), 0)
  await controller.resume()
  await settle(controller)
  assert.equal(spawns(), 0)
  controller.close()
})
void test('the stop of the architect leaves an idle fixer alone', async () => {
  const { built, controller } = await stubRun({
    agents: [{ role: 'executor', model: WORKER, running: RUNNING },
      { role: 'fixer', model: WORKER }]
  })
  await controller.amend('task', 'стоп')
  await settle(controller)
  const architect = built.subagents.calls.at(-1)
  built.subagents.complete(architect?.runId ?? '', json({ action: 'stop', reason: 'x' }))
  await settle(controller)
  built.subagents.complete('seed-1', '', PAUSED)
  await settle(controller)
  assert.equal(controller.snapshot.agents[`executor/${WORKER}`].retired, true)
  assert.equal(controller.snapshot.agents[`fixer/${WORKER}`].retired, undefined)
  controller.close()
})
void test('an amendment the state cannot keep leaves the contract unchanged',
  async () => {
    const { built, controller } = await stubRun({
      agents: [{ role: 'executor', model: WORKER, running: RUNNING }]
    })
    const decisionsPath = join(built.runDir, 'decisions.md')
    const before = existsSync(decisionsPath) ? await readFile(decisionsPath, 'utf8') : ''
    // A directory in place of state.json makes every save fail.
    const statePath = join(built.runDir, 'state.json')
    await rm(statePath)
    await mkdir(statePath)
    await assert.rejects(controller.amend('answer', 'новый ответ', 'q1: вопрос'))
    const after = existsSync(decisionsPath) ? await readFile(decisionsPath, 'utf8') : ''
    assert.equal(after, before)
    assert.deepEqual(controller.snapshot.amends, [])
    controller.close()
  })
void test('a run that never entered a stage enters setup on a restart', async () => {
  const built = await buildRun()
  const controller = built.controller(STAGES)
  controller.start()
  await controller.reconcile()
  await settle(controller)
  const spawn = built.subagents.calls.find((call) => call.method === 'spawn')
  assert.equal(spawn?.id, 'mega-slam-moderator')
  controller.close()
})
void test('a resume reply without a run id waits for the status of the session',
  async () => {
    const { built, controller } = await stubRun({
      agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
    })
    await controller.pause('test')
    built.subagents.complete('seed-1', '', PAUSED)
    await settle(controller)
    built.subagents.failNext = new RpcError('bad_reply', 'resume reply without a run id')
    await controller.resume()
    await settle(controller)
    assert.ok(controller.snapshot.paused?.reason.includes('неизвестен исход') === true)
    const count = (method: string): number => built.subagents.calls
      .filter((call) => call.method === method).length
    built.subagents.setStatus('x: task running; session running, 3 messages')
    await controller.resume()
    await settle(controller)
    assert.ok(count('status') > 0)
    assert.equal(count('resume'), 0)
    controller.close()
  })
void test('an amendment its contract cannot take pauses the run until continue',
  async () => {
    const { built, controller } = await stubRun({
      agents: [{ role: 'executor', model: WORKER, running: RUNNING }]
    })
    const taskPath = join(built.runDir, 'task.md')
    const before = await readFile(taskPath, 'utf8')
    // A directory in place of task.md makes the append fail.
    await rm(taskPath)
    await mkdir(taskPath)
    await controller.amend('task', 'новая редакция')
    await settle(controller)
    assert.ok(controller.snapshot.paused?.reason.includes('не записана') === true)
    assert.equal(controller.snapshot.amends.length, 1)
    const architects = (): number => built.subagents.calls
      .filter((call) => call.id === 'mega-slam-architect').length
    assert.equal(architects(), 0)
    // What the run writes to the file during the pause stays in front of the amendment.
    const paused = before + 'запись в паузе\n'
    await rm(taskPath, { recursive: true })
    await writeFile(taskPath, paused)
    await controller.resume()
    await settle(controller)
    const after = await readFile(taskPath, 'utf8')
    assert.ok(after.startsWith(paused))
    assert.equal(after.split('(источник: /mega-slam amend)').length, 2)
    assert.ok(after.endsWith('(источник: /mega-slam amend)\n\nновая редакция\n'))
    assert.equal(architects(), 1)
    controller.close()
  })
void test('a restart writes the contract of an amendment saved before a crash',
  async () => {
    const { built, controller } = await stubRun()
    const taskPath = join(built.runDir, 'task.md')
    const before = await readFile(taskPath, 'utf8')
    // A directory in place of task.md stops the amendment between its save and its write.
    await rm(taskPath)
    await mkdir(taskPath)
    await controller.amend('task', 'новая редакция')
    await settle(controller)
    controller.close()
    await rm(taskPath, { recursive: true })
    await writeFile(taskPath, before)
    // The restarted controller knows only what state.json kept.
    const saved = await loadState(built.runDir)
    assert.equal(saved.contractWrites?.length, 1)
    assert.equal(saved.amends.length, 1)
    Object.assign(built.state, saved)
    const restarted = built.controller(STAGES)
    restarted.start()
    await restarted.reconcile()
    await settle(restarted)
    const after = await readFile(taskPath, 'utf8')
    assert.ok(after.startsWith(before))
    assert.ok(after.endsWith('(источник: /mega-slam amend)\n\nновая редакция\n'))
    assert.deepEqual(restarted.snapshot.contractWrites, [])
    restarted.close()
  })
void test('a write a crash left unrecorded after a pause is not repeated', async () => {
  const { built, controller } = await stubRun()
  const taskPath = join(built.runDir, 'task.md')
  const statePath = join(built.runDir, 'state.json')
  const before = await readFile(taskPath, 'utf8')
  await rm(taskPath)
  await mkdir(taskPath)
  await controller.amend('task', 'новая редакция')
  await settle(controller)
  controller.close()
  // The file grows during the pause, as decisions.md does with replies to forms.
  const paused = before + 'запись в паузе\n'
  await rm(taskPath, { recursive: true })
  await writeFile(taskPath, paused)
  const kept = await readFile(statePath, 'utf8')
  // A state.json that takes no save stands for a crash before the run records anything.
  Object.assign(built.state, await loadState(built.runDir))
  await rm(statePath)
  await mkdir(statePath)
  const crashed = built.controller(STAGES)
  crashed.start()
  await crashed.reconcile()
  await settle(crashed)
  crashed.close()
  await rm(statePath, { recursive: true })
  await writeFile(statePath, kept)
  Object.assign(built.state, await loadState(built.runDir))
  const restarted = built.controller(STAGES)
  restarted.start()
  await restarted.reconcile()
  await settle(restarted)
  const after = await readFile(taskPath, 'utf8')
  assert.ok(after.startsWith(paused))
  assert.equal(after.split('(источник: /mega-slam amend)').length, 2)
  assert.ok(after.endsWith('(источник: /mega-slam amend)\n\nновая редакция\n'))
  assert.deepEqual(restarted.snapshot.contractWrites, [])
  restarted.close()
})
void test('a restart keeps once an amendment written before its record', async () => {
  const { built, controller } = await stubRun()
  controller.close()
  const taskPath = join(built.runDir, 'task.md')
  const before = await readFile(taskPath, 'utf8')
  const text = '\n## Новая редакция задания t (источник: /mega-slam amend)\n\nстоп\n'
  // The write replaced the file, and the crash came before the run recorded it.
  await writeFile(taskPath, before + text)
  built.state.amends = ['стоп']
  built.state.contractWrites = [
    { path: taskPath, text, offset: Buffer.byteLength(before) }
  ]
  await saveState(built.state)
  Object.assign(built.state, await loadState(built.runDir))
  const restarted = built.controller(STAGES)
  restarted.start()
  await restarted.reconcile()
  await settle(restarted)
  assert.equal(await readFile(taskPath, 'utf8'), before + text)
  assert.deepEqual(restarted.snapshot.contractWrites, [])
  restarted.close()
})
void test('an amendment keeps the bytes of a contract cut inside a character',
  async () => {
    const { built, controller } = await stubRun()
    const taskPath = join(built.runDir, 'task.md')
    // A write the disk cut short leaves the first byte of a two-byte letter at the end.
    const cut = Buffer.concat([await readFile(taskPath), Buffer.from('ё').subarray(0, 1)])
    await writeFile(taskPath, cut)
    await controller.amend('task', 'новая редакция')
    await settle(controller)
    const after = await readFile(taskPath)
    assert.ok(after.subarray(0, cut.length).equals(cut))
    assert.ok(after.toString('utf8')
      .endsWith('(источник: /mega-slam amend)\n\nновая редакция\n'))
    controller.close()
  })
void test('a write over a file grown since its offset is kept once over a crash',
  async () => {
    const { built, controller } = await stubRun()
    controller.close()
    const taskPath = join(built.runDir, 'task.md')
    const statePath = join(built.runDir, 'state.json')
    const before = await readFile(taskPath, 'utf8')
    const text = '\n## Новая редакция задания t (источник: /mega-slam amend)\n\nстоп\n'
    // The first try took its offset and failed, and the file grew during the pause.
    built.state.amends = ['стоп']
    built.state.contractWrites = [
      { path: taskPath, text, offset: Buffer.byteLength(before) }
    ]
    await saveState(built.state)
    const paused = before + 'запись в паузе\n'
    await writeFile(taskPath, paused)
    const kept = await readFile(statePath, 'utf8')
    // A state.json that takes no save stands for a crash before the run records anything.
    await rm(statePath)
    await mkdir(statePath)
    const crashed = built.controller(STAGES)
    crashed.start()
    await crashed.reconcile()
    await settle(crashed)
    crashed.close()
    await rm(statePath, { recursive: true })
    await writeFile(statePath, kept)
    Object.assign(built.state, await loadState(built.runDir))
    const restarted = built.controller(STAGES)
    restarted.start()
    await restarted.reconcile()
    await settle(restarted)
    assert.equal(await readFile(taskPath, 'utf8'), paused + text)
    assert.deepEqual(restarted.snapshot.contractWrites, [])
    restarted.close()
  })
void test('an amendment of an answer decisions.md cannot take waits for continue',
  async () => {
    const { built, controller } = await stubRun()
    const decisionsPath = join(built.runDir, 'decisions.md')
    const before = existsSync(decisionsPath) ? await readFile(decisionsPath, 'utf8') : ''
    await rm(decisionsPath, { force: true })
    await mkdir(decisionsPath)
    await controller.amend('answer', 'новый ответ', 'q1: вопрос')
    await settle(controller)
    assert.ok(controller.snapshot.paused?.reason.includes('decisions.md') === true)
    // A reply to a form during the pause goes to decisions.md before the amendment.
    const paused = before + '\n## Ответы в паузе\n'
    await rm(decisionsPath, { recursive: true })
    await writeFile(decisionsPath, paused)
    await controller.resume()
    await settle(controller)
    const after = await readFile(decisionsPath, 'utf8')
    assert.ok(after.startsWith(paused))
    assert.ok(after.endsWith('(заменяет прежний): новый ответ\n'))
    assert.deepEqual(controller.snapshot.contractWrites, [])
    controller.close()
  })
void test('continue enters no stage while the write of an amendment fails',
  async () => {
    const built = await buildRun({
      phase: 'waiting', setup: validSetup(), worktree: true, paused: 'test'
    })
    built.state.next = { id: 'inspection', input: {} }
    const taskPath = join(built.runDir, 'task.md')
    await rm(taskPath)
    await mkdir(taskPath)
    built.state.amends = ['новая редакция']
    built.state.contractWrites = [{ path: taskPath, text: '\nновая редакция\n' }]
    const controller = built.controller(STAGES)
    controller.start()
    await controller.resume()
    await settle(controller)
    assert.ok(controller.snapshot.paused?.reason.includes('не записана') === true)
    assert.equal(controller.snapshot.phase, 'waiting')
    assert.equal(built.subagents.calls.filter((call) => call.method === 'spawn').length,
      0)
    controller.close()
  })
void test('a contract file gone since its offset pauses the run, not recreates it',
  async () => {
    const { built, controller } = await stubRun()
    const taskPath = join(built.runDir, 'task.md')
    built.state.amends = ['новая редакция']
    built.state.contractWrites = [
      { path: taskPath, text: '\nновая редакция\n', offset: 10 }
    ]
    await rm(taskPath)
    await controller.reconcile()
    await settle(controller)
    assert.ok(controller.snapshot.paused?.reason.includes('не записана') === true)
    assert.equal(existsSync(taskPath), false)
    assert.equal(controller.snapshot.contractWrites?.length, 1)
    controller.close()
  })
void test('the terminal controls a resumed agent by its latest run', async () => {
  const { built, controller } = await stubRun()
  built.subagents.terminal = true
  await controller.begin({}, 'inspection')
  await settle(controller)
  built.subagents.complete('run-1', 'no json here')
  await settle(controller)
  const resume = built.subagents.calls.at(-1)
  assert.equal(resume?.method, 'resume')
  assert.equal(resume?.id, 'run-1')
  const latest = built.subagents.lastRun()
  await controller.note(AGENT, 'смотри тесты')
  assert.deepEqual(built.subagents.calls.at(-1),
    { method: 'steer', id: latest, text: 'Заметка человека: смотри тесты' })
  controller.close()
  const reopened = built.controller(STAGES)
  reopened.start()
  built.subagents.setStatus(`Run ${latest}\nState: running`)
  await reopened.reconcile()
  await settle(reopened)
  assert.deepEqual(built.subagents.calls.at(-1),
    { method: 'status', id: latest, text: '' })
  await reopened.pause('test')
  assert.deepEqual(built.subagents.calls.at(-1),
    { method: 'interrupt', id: latest, text: '' })
  reopened.close()
})
void test('a terminal resume of unknown outcome goes to the human', async () => {
  const { built, controller } = await stubRun()
  built.subagents.terminal = true
  await controller.begin({}, 'inspection')
  await settle(controller)
  built.subagents.failNext = new RpcError('timeout', 'pi-subagents did not answer')
  built.subagents.complete('run-1', 'no json here')
  await settle(controller)
  assert.ok((controller.snapshot.paused?.reason ?? '').includes('неизвестен исход'))
  const calls = built.subagents.calls.length
  await controller.resume()
  await settle(controller)
  assert.equal(built.subagents.calls.length, calls)
  assert.ok(controller.snapshot.prompts.some((item) => item.target.kind === 'relaunch'))
  built.ui.script.push('1. Запустить заново')
  await controller.showPrompts()
  await settle(controller)
  const again = built.subagents.calls.at(-1)
  assert.equal(again?.method, 'resume')
  assert.ok(again?.text.startsWith('Ответ не по схеме'))
  controller.close()
})
void test('questions whose file fails wait for continue with their result', async () => {
  const { built, controller } = await stubRun({
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  // A directory in place of the questions file makes its write fail.
  const file = join(built.runDir, 'questions-01.md')
  await mkdir(file)
  const asked = json({ questions: [{ id: 'q1', question: 'Как?' }] })
  built.subagents.complete('seed-1', asked)
  await settle(controller)
  controller.close()
  const saved = await loadState(built.runDir)
  assert.ok(saved.paused !== undefined)
  assert.equal(saved.agents[AGENT].pending?.asking, undefined)
  assert.ok(saved.agents[AGENT].pending?.held !== undefined)
  await rm(file, { recursive: true })
  Object.assign(built.state, saved)
  const reopened = built.controller(STAGES)
  reopened.start()
  await reopened.reconcile()
  await reopened.resume()
  await settle(reopened)
  assert.equal(reopened.snapshot.agents[AGENT].pending?.asking, true)
  const forms = reopened.snapshot.prompts.filter((item) => item.target.kind === 'agent')
  assert.equal(forms.length, 1)
  reopened.close()
})
void test('the mark of questions reaches state.json only with their form', async () => {
  const { built, controller } = await stubRun({
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  const prompts = controller.snapshot.prompts
  const onDisk: Array<boolean | undefined> = []
  // The form joins the state right before its save: a crash here must find no mark.
  prompts.push = (...items) => {
    const saved = JSON.parse(readFileSync(statePath(built.runDir), 'utf8')) as RunState
    onDisk.push(saved.agents[AGENT].pending?.asking)
    return Array.prototype.push.apply(prompts, items)
  }
  const asked = json({ questions: [{ id: 'q1', question: 'Как?' }] })
  built.subagents.complete('seed-1', asked)
  await settle(controller)
  assert.deepEqual(onDisk, [undefined])
  const saved = await loadState(built.runDir)
  assert.equal(saved.agents[AGENT].pending?.asking, true)
  assert.equal(saved.prompts.length, 1)
  controller.close()
})
void test('a full disk at the questions of an agent leaves the run paused', async () => {
  const { built, controller } = await stubRun({
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  // Directories in place of the questions file, the ledger and state.json refuse
  // every write, as a full disk does.
  const blocked = [join(built.runDir, 'questions-01.md'), controller.ledger.path,
    statePath(built.runDir)]
  for (const path of blocked) {
    await rm(path, { force: true })
    await mkdir(path)
  }
  const asked = json({ questions: [{ id: 'q1', question: 'Как?' }] })
  built.subagents.complete('seed-1', asked)
  await settle(controller)
  assert.ok(controller.snapshot.paused !== undefined)
  for (const path of blocked) await rm(path, { recursive: true })
  await controller.resume()
  await settle(controller)
  assert.equal(controller.snapshot.agents[AGENT].pending?.asking, true)
  const forms = controller.snapshot.prompts.filter((item) => item.target.kind === 'agent')
  assert.equal(forms.length, 1)
  controller.close()
})
void test('a full disk at the save of a done run leaves its hook to continue',
  async () => {
    const built = await buildRun({
      stage: { id: 'execution', data: {} },
      setup: validSetup(),
      worktree: true,
      agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
    })
    // A directory in place of state.json refuses the save of done, as a full disk does.
    const last: Stage = {
      ...stub,
      id: 'execution',
      onAnswer: async () => {
        await rm(statePath(built.runDir), { force: true })
        await mkdir(statePath(built.runDir))
        return { kind: 'exit', result: { done: true } }
      }
    }
    const finished: string[] = []
    const controller = built.controller({ execution: last }, {
      finished: async (host) => { finished.push(host.state.phase) }
    })
    controller.start()
    built.subagents.complete('seed-1', WAIT)
    await settle(controller)
    assert.equal(controller.snapshot.phase, 'done')
    assert.ok(controller.snapshot.paused !== undefined)
    assert.deepEqual(finished, [])
    await rm(statePath(built.runDir), { recursive: true })
    await controller.resume()
    await settle(controller)
    assert.equal(controller.snapshot.paused, undefined)
    assert.deepEqual(finished, ['done'])
    controller.close()
  })
void test('a restart hands an amendment its contract has to the architect', async () => {
  const { built, controller } = await stubRun()
  controller.close()
  // A crash after the write of the contract, before the request to the architect.
  built.state.amends = ['новая редакция']
  built.state.contractWrites = []
  const restarted = built.controller(STAGES)
  restarted.start()
  await restarted.reconcile()
  await settle(restarted)
  const architect = built.subagents.calls.at(-1)
  assert.equal(architect?.id, 'mega-slam-architect')
  assert.ok((architect?.text ?? '').includes('Архитектор: поправка прогона'))
  assert.ok((architect?.text ?? '').includes('новая редакция'))
  restarted.close()
})
void test('continue hands a waiting amendment to the architect of the stage it enters',
  async () => {
    const built = await buildRun({
      phase: 'waiting', setup: validSetup(), worktree: true, paused: 'test'
    })
    built.state.next = { id: 'inspection', input: {} }
    built.state.amends = ['новая редакция']
    const controller = built.controller(STAGES)
    controller.start()
    await controller.resume()
    await settle(controller)
    assert.equal(controller.snapshot.stage?.id, 'inspection')
    assert.ok(built.subagents.calls.some((call) => call.id === 'mega-slam-architect'))
    controller.close()
  })
void test('the poll sends nothing after a send of the same round pauses the run',
  async () => {
    const built = await buildRun({
      stage: { id: 'inspection', data: {} },
      setup: validSetup(),
      worktree: true,
      agents: [{ role: 'scout', model: WORKER, running: RUNNING },
        { role: 'expert', model: WORKER, running: RUNNING }]
    })
    for (const key of [AGENT, `expert/${WORKER}`]) {
      const pending = built.state.agents[key].pending
      if (pending !== undefined) {
        pending.runId = undefined
        pending.deferred = 'повтор'
      }
    }
    built.subagents.failNext = new RpcError('timeout', 'pi-subagents did not answer')
    const controller = built.controller(STAGES, { pollMs: 5 })
    controller.start()
    await new Promise((resolve) => setTimeout(resolve, 60))
    await settle(controller)
    assert.ok((controller.snapshot.paused?.reason ?? '').includes('неизвестен исход'))
    const sent = built.subagents.calls.filter((call) =>
      call.method === 'resume' || call.method === 'spawn')
    assert.deepEqual(sent, [])
    controller.close()
  })
void test('a repeated completion with questions opens one form', async () => {
  const { built, controller } = await stubRun({
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  const questions = [{ id: 'q1', question: 'Как быть?' }]
  built.subagents.complete('seed-1', json({ questions }))
  built.subagents.complete('seed-1', json({ questions }))
  await settle(controller)
  assert.equal(controller.snapshot.prompts.length, 1)
  assert.equal(existsSync(join(built.runDir, 'questions-02.md')), false)
  controller.close()
})
void test('a deferred message goes out again with its deferral cleared first',
  async () => {
    const built = await buildRun({
      stage: { id: 'inspection', data: {} },
      setup: validSetup(),
      worktree: true,
      agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
    })
    const pending = built.state.agents[AGENT].pending
    if (pending !== undefined) {
      pending.runId = undefined
      pending.deferred = 'повтор'
    }
    const seen: Array<string | undefined> = []
    const resume = built.subagents.resume
    built.subagents.resume = async (id, message) => {
      // What a crash during the call would leave in state.json.
      seen.push((await loadState(built.runDir)).agents[AGENT].pending?.deferred)
      return await resume(id, message)
    }
    const controller = built.controller(STAGES, { pollMs: 5 })
    controller.start()
    await new Promise((resolve) => setTimeout(resolve, 60))
    await settle(controller)
    assert.deepEqual(seen, [undefined])
    controller.close()
  })
void test('a failed ledger write after a confirmed launch keeps the turn', async () => {
  const { built, controller } = await stubRun({
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  const ledger = join(built.runDir, 'ledger.md')
  const resume = built.subagents.resume
  built.subagents.resume = async (id, message) => {
    const launch = await resume(id, message)
    // The ledger fails once pi-subagents took the launch.
    await rm(ledger)
    await mkdir(ledger)
    return launch
  }
  built.subagents.complete('seed-1', 'no json here')
  await settle(controller)
  controller.close()
  const pending = (await loadState(built.runDir)).agents[AGENT].pending
  assert.equal(pending?.runId, built.subagents.lastRun())
  assert.equal(pending?.stale, undefined)
  assert.equal(pending?.unknownLaunch, undefined)
})
void test('a restart inside continue leaves the run paused for the next continue',
  async () => {
    const { built, controller } = await stubRun({
      agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
    })
    controller.close()
    // continue saved the lifted pause and stopped before the interrupted turn went on.
    const pending = built.state.agents[AGENT].pending
    if (pending !== undefined) pending.interrupted = true
    const restarted = built.controller(STAGES)
    restarted.start()
    await restarted.reconcile()
    await settle(restarted)
    assert.ok(restarted.snapshot.paused !== undefined)
    await restarted.resume()
    await settle(restarted)
    assert.equal(built.subagents.calls.at(-1)?.text, MESSAGES.resumed)
    restarted.close()
  })
void test('a restart inside continue pauses for held and stale turns', async () => {
  for (const mark of ['held', 'stale'] as const) {
    const { built, controller } = await stubRun({
      agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
    })
    controller.close()
    // continue saved the lifted pause before it took up the turn.
    const pending = built.state.agents[AGENT].pending
    if (pending !== undefined && mark === 'held') {
      pending.held = { success: true, state: 'complete', output: WAIT }
    }
    if (pending !== undefined && mark === 'stale') pending.stale = true
    const restarted = built.controller(STAGES)
    restarted.start()
    await restarted.reconcile()
    await settle(restarted)
    assert.ok(restarted.snapshot.paused !== undefined, mark)
    restarted.close()
  }
})
void test('a syllable the moderator keeps getting wrong goes to the human', async () => {
  const built = await buildRun()
  const controller = built.controller(STAGES)
  controller.start()
  await controller.begin({})
  await settle(controller)
  const setup = validSetup({ repo_syllable: 'my-repo' })
  for (let round = 1; round <= 4; round++) {
    built.subagents.complete(built.subagents.lastRun(), json(setup))
    await settle(controller)
  }
  assert.equal(controller.snapshot.paused, undefined)
  assert.deepEqual(controller.snapshot.stage?.data, { step: 'confirm', proposal: setup })
  const titles = controller.snapshot.prompts.map((item) => item.title)
  assert.ok(titles.includes('Настройка прогона'))
  controller.close()
})
void test('a turn stopped while the regulation was closed pauses the run', async () => {
  const { built, controller } = await stubRun({
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  built.subagents.setStatus('Run seed-1\nState: paused')
  await controller.reconcile()
  await settle(controller)
  assert.ok((controller.snapshot.paused?.reason ?? '').includes('Stop'))
  assert.equal(built.subagents.calls.filter((call) => call.method === 'resume').length, 0)
  await controller.resume()
  await settle(controller)
  assert.equal(built.subagents.calls.at(-1)?.text, MESSAGES.resumed)
  controller.close()
})
void test('a question asked after a reopening gets no repeat of the timer', async () => {
  const built = await buildRun({
    stage: { id: 'inspection', data: {} },
    setup: validSetup(),
    worktree: true,
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  const controller = built.controller(STAGES, { pollMs: 5 })
  controller.start()
  built.subagents.setStatus('x: task running; session running, 3 messages')
  await controller.reconcile()
  await settle(controller)
  const asked = json({ questions: [{ id: 'q1', question: 'Как?' }] })
  built.subagents.complete('seed-1', asked)
  built.subagents.setStatus('x: task settled; session idle, 5 messages')
  await new Promise((resolve) => setTimeout(resolve, 60))
  await settle(controller)
  assert.equal(built.subagents.calls.filter((call) => call.method === 'resume').length, 0)
  assert.equal(controller.snapshot.agents[AGENT].pending?.asking, true)
  controller.close()
})
void test('an amendment waits while the stage cannot carry out an action', async () => {
  const bare: Stage = {
    id: stub.id,
    enter: stub.enter,
    onAnswer: stub.onAnswer,
    amendContext: stub.amendContext
  }
  const built = await buildRun({
    stage: { id: 'inspection', data: {} }, setup: validSetup(), worktree: true
  })
  const controller = built.controller({ setup: setupStage, inspection: bare })
  controller.start()
  await controller.amend('task', 'новая редакция')
  await settle(controller)
  assert.equal(built.subagents.calls.length, 0)
  assert.equal(controller.snapshot.amends.length, 1)
  const ledger = await readFile(join(built.runDir, 'ledger.md'), 'utf8')
  assert.ok(ledger.includes('поправка ждёт архитектора'))
  controller.close()
})
void test('a stage reads the status of its agent and steers its turn', async () => {
  const probe: Stage = {
    id: 'inspection',
    enter: async (ctx) => {
      const status = await ctx.status(AGENT)
      const steered = await ctx.steer(AGENT, 'короче')
      const absent = await ctx.status('nobody')
      return { kind: 'continue', data: { status, steered, absent: absent ?? null } }
    },
    onAnswer: async (ctx, data) => {
      await ctx.request(SCOUT)
      return { kind: 'continue', data }
    }
  }
  const built = await buildRun({
    setup: validSetup(),
    worktree: true,
    agents: [
      { role: 'scout', model: WORKER, running: { ...RUNNING, stage: 'inspection' } }
    ]
  })
  const status = 'x: task running; session running, 3 messages'
  built.subagents.setStatus(status)
  const controller = built.controller({ setup: setupStage, inspection: probe })
  controller.start()
  await controller.begin({}, 'inspection')
  await settle(controller)
  assert.deepEqual(controller.snapshot.stage?.data,
    { status, steered: true, absent: null })
  assert.deepEqual(built.subagents.calls.filter((call) => call.method === 'steer'),
    [{ method: 'steer', id: 'session-seed-1', text: 'короче' }])
  // A turn that ended before the steer gets the text with the next message.
  assert.deepEqual((await loadState(built.runDir)).agents[AGENT].notes,
    ['Сообщение этапа: короче (повтор, отправлено во время хода)'])
  built.subagents.complete('seed-1', WAIT)
  await settle(controller)
  const next = built.subagents.calls.at(-1)
  assert.equal(next?.method, 'resume')
  assert.ok((next?.text ?? '').startsWith(
    'Заметки к заданию:\n- Сообщение этапа: короче (повтор, отправлено во время хода)'))
  controller.close()
})
void test('the architect revives a stopped agent in its own session', async () => {
  const built = await buildRun({
    stage: { id: 'inspection', data: {} },
    setup: validSetup(),
    worktree: true,
    paused: 'test',
    agents: [{ role: 'scout', model: WORKER }]
  })
  built.state.agents[AGENT].retired = true
  built.state.outbox = [
    { kind: 'request', stage: 'inspection', spec: { ...SCOUT, revive: true } }
  ]
  const controller = built.controller(STAGES)
  controller.start()
  await controller.resume()
  await settle(controller)
  const call = built.subagents.calls.at(-1)
  assert.equal(call?.method, 'resume')
  assert.equal(call?.id, 'session-seed-1')
  assert.equal(controller.snapshot.agents[AGENT].retired, undefined)
  assert.equal(controller.snapshot.paused, undefined)
  controller.close()
})
// A stub run whose scout a watcher meant to interrupt before the restart.
async function watchedRun (status: string, fail?: Error): Promise<StubRun> {
  const run = await stubRun({
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  const pending = run.built.state.agents[AGENT].pending
  assert.ok(pending !== undefined)
  pending.watchFor = 'seed-1'
  run.built.subagents.setStatus(status)
  run.built.subagents.failNext = fail
  await run.controller.reconcile()
  await settle(run.controller)
  return run
}
void test('a watcher interrupt saved before a restart goes out again', async () => {
  const { built, controller } = await watchedRun('Run seed-1\nState: running')
  const interrupts = built.subagents.calls.filter((call) => call.method === 'interrupt')
  assert.deepEqual(interrupts.map((call) => call.id), ['session-seed-1'])
  assert.equal(controller.snapshot.agents[AGENT].pending?.watchFor, 'seed-1')
  built.subagents.complete('seed-1', '', PAUSED)
  await settle(controller)
  assert.equal(controller.snapshot.paused, undefined)
  assert.equal(built.subagents.calls.at(-1)?.text, MESSAGES.resumed)
  controller.close()
})
void test('a failed repeat of a watcher interrupt drops the intent', async () => {
  const { built, controller } = await watchedRun('Run seed-1\nState: running',
    new RpcError('failed', 'no such run'))
  assert.equal(controller.snapshot.agents[AGENT].pending?.watchFor, undefined)
  built.subagents.complete('seed-1', '', PAUSED)
  await settle(controller)
  assert.ok((controller.snapshot.paused?.reason ?? '').includes('Stop'))
  controller.close()
})
void test('a watcher interrupt found on a restart resumes the turn', async () => {
  const { built, controller } = await watchedRun('Run seed-1\nState: paused')
  assert.equal(controller.snapshot.paused, undefined)
  assert.equal(built.subagents.calls.at(-1)?.method, 'resume')
  assert.equal(built.subagents.calls.at(-1)?.text, MESSAGES.resumed)
  const ledger = await readFile(join(built.runDir, 'ledger.md'), 'utf8')
  assert.ok(ledger.includes('ход прерван надзором'))
  controller.close()
})
void test('a new launch drops the intent of a watcher', async () => {
  const { built, controller } = await watchedRun('session idle')
  assert.equal(built.subagents.calls.at(-1)?.text, MESSAGES.repeat)
  const pending = controller.snapshot.agents[AGENT].pending
  assert.equal(pending?.runId, built.subagents.lastRun())
  assert.equal(pending?.watchFor, undefined)
  controller.close()
})
void test('a watcher tick waiting for its RPC skips the next tick', async () => {
  let ticks = 0
  let open = (): void => undefined
  const gate = new Promise<void>((resolve) => { open = resolve })
  const built = await buildRun({
    stage: { id: 'inspection', data: {} }, setup: validSetup(), worktree: true
  })
  const controller = built.controller(STAGES, {
    watchers: [{ periodMs: 5, tick: async () => { ticks++; await gate } }]
  })
  controller.start()
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(ticks, 1)
  open()
  // A skipped tick is not queued: none runs before the next timer.
  await controller.idle()
  assert.equal(ticks, 1)
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.ok(ticks > 1)
  controller.close()
})
void test('a pause tells the watchers once it is saved', async () => {
  const built = await buildRun({
    stage: { id: 'inspection', data: {} }, setup: validSetup(), worktree: true
  })
  const seen: string[] = []
  const controller = built.controller(STAGES, {
    watchers: [{
      periodMs: 3_600_000,
      tick: async () => undefined,
      paused: async (host) => {
        const saved = await loadState(built.runDir)
        seen.push(`${host.state.paused?.reason ?? ''}/${saved.paused?.reason ?? ''}`)
      }
    }]
  })
  controller.start()
  await controller.pause('test')
  assert.deepEqual(seen, ['test/test'])
  controller.close()
})
void test('continue tells the watchers of the pause before it lifts it', async () => {
  const built = await buildRun({
    stage: { id: 'inspection', data: {} },
    setup: validSetup(),
    worktree: true,
    paused: 'test'
  })
  const seen: string[] = []
  const controller = built.controller(STAGES, {
    watchers: [{
      periodMs: 3_600_000,
      tick: async () => undefined,
      paused: async (host) => { seen.push(host.state.paused?.reason ?? '') }
    }]
  })
  controller.start()
  await controller.resume()
  await settle(controller)
  assert.deepEqual(seen, ['test'])
  assert.equal(controller.snapshot.paused, undefined)
  controller.close()
})
void test('continue keeps the pause when the watcher fails to end it', async () => {
  const built = await buildRun({
    stage: { id: 'inspection', data: {} },
    setup: validSetup(),
    worktree: true,
    paused: 'test'
  })
  const controller = built.controller(STAGES, {
    watchers: [{
      periodMs: 3_600_000,
      tick: async () => undefined,
      paused: async () => { throw new Error('диск') }
    }]
  })
  controller.start()
  await controller.resume()
  await settle(controller)
  assert.notEqual(controller.snapshot.paused, undefined)
  assert.ok(built.ui.notices.some((text) => text.includes('пауза осталась')))
  controller.close()
})
void test('a launch counts from the moment its message goes out', async () => {
  const built = await buildRun({
    stage: { id: 'inspection', data: {} },
    setup: validSetup(),
    worktree: true,
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  let clock = Date.parse('2099-01-01T00:00:00.000Z')
  const resume = built.subagents.resume
  built.subagents.resume = async (id, message) => {
    clock += 5_000
    return await resume(id, message)
  }
  built.subagents.setStatus('session idle')
  const controller = built.controller(STAGES, { now: () => new Date(clock) })
  controller.start()
  await controller.reconcile()
  await settle(controller)
  assert.equal(built.subagents.calls.at(-1)?.text, MESSAGES.repeat)
  assert.equal(controller.snapshot.agents[AGENT].pending?.launchedAt,
    '2099-01-01T00:00:00.000Z')
  controller.close()
})
void test('a lost completion of a watcher interrupt is found by the poll', async () => {
  const built = await buildRun({
    stage: { id: 'inspection', data: {} },
    setup: validSetup(),
    worktree: true,
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  let taken = false
  const controller = built.controller(STAGES, {
    pollMs: 5,
    watchers: [{
      periodMs: 5,
      tick: async (host) => { if (!taken) taken = await host.interrupt(AGENT) }
    }]
  })
  built.subagents.setStatus('Run seed-1\nState: paused')
  controller.start()
  await new Promise((resolve) => setTimeout(resolve, 100))
  await settle(controller)
  assert.equal(controller.snapshot.paused, undefined)
  assert.equal(built.subagents.calls.at(-1)?.text, MESSAGES.resumed)
  controller.close()
})
void test('a running turn a watcher interrupted is not interrupted again', async () => {
  const built = await buildRun({
    stage: { id: 'inspection', data: {} },
    setup: validSetup(),
    worktree: true,
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  let taken = false
  const controller = built.controller(STAGES, {
    pollMs: 5,
    watchers: [{
      periodMs: 5,
      tick: async (host) => { if (!taken) taken = await host.interrupt(AGENT) }
    }]
  })
  built.subagents.setStatus('Run seed-1\nState: running')
  controller.start()
  await new Promise((resolve) => setTimeout(resolve, 100))
  await settle(controller)
  const interrupts = built.subagents.calls.filter((call) => call.method === 'interrupt')
  assert.equal(interrupts.length, 1)
  assert.equal(controller.snapshot.agents[AGENT].pending?.watchFor, 'seed-1')
  built.subagents.setStatus('Run seed-1\nState: paused')
  await new Promise((resolve) => setTimeout(resolve, 100))
  await settle(controller)
  assert.equal(controller.snapshot.paused, undefined)
  assert.equal(built.subagents.calls.at(-1)?.text, MESSAGES.resumed)
  controller.close()
})
void test('a watcher interrupt that outlives its controller writes nothing', async () => {
  const built = await buildRun({
    stage: { id: 'inspection', data: {} },
    setup: validSetup(),
    worktree: true,
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  let open = (): void => undefined
  const gate = new Promise<void>((resolve) => { open = resolve })
  const interrupt = built.subagents.interrupt
  let reach = (): void => undefined
  const reached = new Promise<void>((resolve) => { reach = resolve })
  built.subagents.interrupt = async (id) => {
    reach()
    await gate
    await interrupt(id)
  }
  let started = false
  let result: boolean | undefined
  let ended = (): void => undefined
  const done = new Promise<void>((resolve) => { ended = resolve })
  const controller = built.controller(STAGES, {
    watchers: [{
      periodMs: 5,
      tick: async (host) => {
        if (started) return
        started = true
        result = await host.interrupt(AGENT)
        ended()
      }
    }]
  })
  controller.start()
  // The intent is saved once the interrupt is called.
  await reached
  controller.close()
  built.subagents.failNext = new RpcError('failed', 'no such run')
  open()
  await done
  assert.equal(result, false)
  const saved = await loadState(built.runDir)
  assert.equal(saved.agents[AGENT].pending?.watchFor, 'seed-1')
  const ledger = await readFile(join(built.runDir, 'ledger.md'), 'utf8')
  assert.ok(!ledger.includes('interrupt не удался'))
})
// A watcher run that calls host.interrupt once; the controller closes when the ledger
// gets a line with the given text.
async function closingInterrupt (
  closeOn: string, fail?: Error
): Promise<{ built: BuiltRun, result: boolean | undefined }> {
  const built = await buildRun({
    stage: { id: 'inspection', data: {} },
    setup: validSetup(),
    worktree: true,
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  let started = false
  let result: boolean | undefined
  let ended = (): void => undefined
  const done = new Promise<void>((resolve) => { ended = resolve })
  const controller = built.controller(STAGES, {
    watchers: [{
      periodMs: 5,
      tick: async (host) => {
        if (started) return
        started = true
        result = await host.interrupt(AGENT)
        ended()
      }
    }]
  })
  const ledger = controller.ledger as { event: (text: string) => Promise<void> }
  const event = ledger.event
  ledger.event = async (text) => {
    if (text.includes(closeOn)) controller.close()
    await event(text)
  }
  built.subagents.failNext = fail
  controller.start()
  await done
  return { built, result }
}
void test('a watcher interrupt sends nothing once its controller closes', async () => {
  const { built, result } = await closingInterrupt('надзор прерывает ход')
  assert.equal(result, false)
  const interrupts = built.subagents.calls.filter((call) => call.method === 'interrupt')
  assert.equal(interrupts.length, 0)
})
void test('a failed watcher interrupt saves nothing once its controller closes',
  async () => {
    const { built, result } = await closingInterrupt('interrupt не удался',
      new RpcError('failed', 'no such run'))
    assert.equal(result, false)
    const saved = await loadState(built.runDir)
    assert.equal(saved.agents[AGENT].pending?.watchFor, 'seed-1')
  })
void test('a watcher interrupt repeated on a restart is not repeated again', async () => {
  const built = await buildRun({
    stage: { id: 'inspection', data: {} },
    setup: validSetup(),
    worktree: true,
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  const pending = built.state.agents[AGENT].pending
  assert.ok(pending !== undefined)
  pending.watchFor = 'seed-1'
  built.subagents.setStatus('Run seed-1\nState: running')
  const controller = built.controller(STAGES, { pollMs: 5 })
  controller.start()
  await controller.reconcile()
  await new Promise((resolve) => setTimeout(resolve, 100))
  await settle(controller)
  const interrupts = built.subagents.calls.filter((call) => call.method === 'interrupt')
  assert.equal(interrupts.length, 1)
  assert.equal(controller.snapshot.agents[AGENT].pending?.watchFor, 'seed-1')
  controller.close()
})
void test('a dropped request a watcher interrupted is no Stop of the human', async () => {
  const { built, controller } = await stubRun({
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  const record = built.state.agents[AGENT]
  const pending = record.pending
  assert.ok(pending !== undefined)
  pending.watchFor = 'seed-1'
  record.intent = 'drop'
  built.subagents.complete('seed-1', '', PAUSED)
  await settle(controller)
  assert.equal(controller.snapshot.paused, undefined)
  assert.equal(controller.snapshot.agents[AGENT].pending, undefined)
  controller.close()
})
void test('a watcher tick that outlives its controller writes nothing', async () => {
  let open = (): void => undefined
  const gate = new Promise<void>((resolve) => { open = resolve })
  let ended = (): void => undefined
  const done = new Promise<void>((resolve) => { ended = resolve })
  const built = await buildRun({
    stage: { id: 'inspection', data: {} }, setup: validSetup(), worktree: true
  })
  const controller = built.controller(STAGES, {
    watchers: [{
      periodMs: 5,
      tick: async (host) => {
        await gate
        host.state.watch = { episodes: {}, pausedAt: '2099-01-01T00:00:00.000Z' }
        await host.ledger.event('надзор: поздний тик')
        await host.save()
        ended()
      }
    }]
  })
  controller.start()
  await new Promise((resolve) => setTimeout(resolve, 30))
  controller.close()
  open()
  await done
  assert.equal((await loadState(built.runDir)).watch, undefined)
  const path = join(built.runDir, 'ledger.md')
  const ledger = existsSync(path) ? await readFile(path, 'utf8') : ''
  assert.ok(!ledger.includes('поздний тик'))
})
void test('an agent a watcher took over stays with it after a restart', async () => {
  const built = await buildRun({
    stage: { id: 'inspection', data: {} },
    setup: validSetup(),
    worktree: true,
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  const taken: string[] = []
  const watchers: Watcher[] = [{
    periodMs: 3_600_000,
    tick: async () => undefined,
    interrupted: async (_host, key) => { taken.push(key); return true }
  }]
  const pending = built.state.agents[AGENT].pending
  assert.ok(pending !== undefined)
  pending.watchFor = 'seed-1'
  const first = built.controller(STAGES, { watchers })
  first.start()
  built.subagents.complete('seed-1', '', PAUSED)
  await settle(first)
  first.close()
  built.subagents.setStatus('Run seed-1\nState: paused')
  const second = built.controller(STAGES, { watchers })
  second.start()
  await second.reconcile()
  await settle(second)
  assert.deepEqual(taken, [AGENT, AGENT])
  assert.equal(second.snapshot.paused, undefined)
  second.close()
})
void test('continue saves the time of the pause the watch saw', async () => {
  const built = await buildRun({
    stage: { id: 'inspection', data: {} },
    setup: validSetup(),
    worktree: true,
    paused: 'test'
  })
  const controller = built.controller(STAGES, { watchers: [idleWatch()] })
  controller.start()
  await controller.resume()
  await settle(controller)
  const saved = await loadState(built.runDir)
  assert.equal(saved.paused, undefined)
  assert.notEqual(saved.watch?.pausedAt, undefined)
  controller.close()
})
void test('a pause a stop sets tells the watchers too', async () => {
  const built = await buildRun({
    stage: { id: 'inspection', data: {} },
    setup: validSetup(),
    worktree: true,
    paused: 'test',
    agents: [{ role: 'executor', model: WORKER, running: RUNNING }]
  })
  const executor = `executor/${WORKER}`
  const record = built.state.agents[executor]
  record.sessionKey = undefined
  if (record.pending !== undefined) {
    record.pending.runId = undefined
    record.pending.stale = true
    record.pending.unknownLaunch = true
  }
  built.state.outbox = [{ kind: 'retire', agentKey: executor }]
  const seen: string[] = []
  const controller = built.controller(STAGES, {
    watchers: [{
      periodMs: 3_600_000,
      tick: async () => undefined,
      paused: async (host) => { seen.push(host.state.paused?.reason ?? '') }
    }]
  })
  controller.start()
  await controller.resume()
  await settle(controller)
  assert.equal(seen[0], 'test')
  assert.ok((seen.at(-1) ?? '').includes('мог начаться'))
  controller.close()
})
// A turn a watcher interrupted whose end came in a pause; continue resumes it, with the
// text of the watcher, after the given failure of the next launch.
async function pausedWatchTurn (
  fail?: Error
): Promise<{ built: BuiltRun, ledger: string }> {
  const built = await buildRun({
    stage: { id: 'inspection', data: {} },
    setup: validSetup(),
    worktree: true,
    paused: 'test',
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  const pending = built.state.agents[AGENT].pending
  assert.ok(pending !== undefined)
  pending.watchFor = 'seed-1'
  const controller = built.controller(STAGES, {
    watchers: [{
      periodMs: 3_600_000,
      tick: async () => undefined,
      resumeText: async (_host, key) => key === AGENT ? 'текст надзора' : undefined
    }]
  })
  controller.start()
  built.subagents.complete('seed-1', '', PAUSED)
  await settle(controller)
  assert.equal(controller.snapshot.agents[AGENT].pending?.interrupted, true)
  built.subagents.failNext = fail
  await controller.resume()
  await settle(controller)
  controller.close()
  return { built, ledger: await readFile(join(built.runDir, 'ledger.md'), 'utf8') }
}
void test('the text of a watcher resumes the turn a pause took over', async () => {
  const { built, ledger } = await pausedWatchTurn()
  const resumes = built.subagents.calls.filter((call) => call.method === 'resume')
  assert.equal(resumes.at(-1)?.text, 'текст надзора')
  assert.ok(ledger.includes(`${AGENT}: текст надзора отправлен`))
})
void test('the line of a watcher text never claims a launch that did not start',
  async () => {
    const busy = await pausedWatchTurn(new RpcError('failed', 'session busy'))
    assert.ok(busy.ledger.includes(
      `${AGENT}: текст надзора отложен до свободной сессии`))
    assert.ok(!busy.ledger.includes(`${AGENT}: текст надзора отправлен`))
    const failed = await pausedWatchTurn(new RpcError('failed', 'no such session'))
    assert.ok(failed.ledger.includes(`${AGENT}: текст надзора не отправлен`))
  })
void test('a deferred text of a watcher that later fails to launch is cancelled',
  async () => {
    const built = await buildRun({
      stage: { id: 'inspection', data: {} },
      setup: validSetup(),
      worktree: true,
      paused: 'test',
      agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
    })
    const pending = built.state.agents[AGENT].pending
    assert.ok(pending !== undefined)
    pending.watchFor = 'seed-1'
    // The session is busy at continue and gone when the poll sends the text again.
    const failures = [
      new RpcError('failed', 'session busy'),
      new RpcError('failed', 'no such session')
    ]
    const resume = built.subagents.resume
    built.subagents.resume = async (id, message) => {
      const failure = failures.shift()
      if (failure !== undefined) throw failure
      return await resume(id, message)
    }
    const controller = built.controller(STAGES, {
      pollMs: 5,
      watchers: [{
        periodMs: 3_600_000,
        tick: async () => undefined,
        resumeText: async (_host, key) => key === AGENT ? 'текст надзора' : undefined
      }]
    })
    controller.start()
    built.subagents.complete('seed-1', '', PAUSED)
    await settle(controller)
    await controller.resume()
    await new Promise((resolve) => setTimeout(resolve, 60))
    await settle(controller)
    controller.close()
    assert.deepEqual(failures, [])
    const ledger = await readFile(join(built.runDir, 'ledger.md'), 'utf8')
    assert.ok(ledger.includes(`${AGENT}: текст надзора отложен до свободной сессии`))
    assert.ok(ledger.includes(`${AGENT}: текст надзора не отправлен: запуск не удался`))
  })
void test('the answer of a watcher that outlives a reload leaves state.json alone',
  async () => {
    const built = await buildRun({
      stage: { id: 'inspection', data: {} },
      setup: validSetup(),
      worktree: true,
      agents: [{
        role: 'scout',
        model: WORKER,
        running: { purpose: 'watch:idle:x', template: IDLE, stage: 'watch' }
      }]
    })
    let open = (): void => undefined
    const gate = new Promise<void>((resolve) => { open = () => { resolve() } })
    let reached = (): void => undefined
    const inside = new Promise<void>((resolve) => { reached = () => { resolve() } })
    const controller = built.controller(STAGES, {
      watchers: [{
        periodMs: 3_600_000,
        tick: async () => undefined,
        answered: async () => {
          reached()
          await gate
          return true
        }
      }]
    })
    controller.start()
    built.subagents.complete('seed-1', WAIT)
    await inside
    // The reload: the new controller owns state.json from here on.
    controller.close()
    const before = await readFile(statePath(built.runDir), 'utf8')
    open()
    await settle(controller)
    assert.equal(await readFile(statePath(built.runDir), 'utf8'), before)
  })
void test('a request a watcher queued before a reload stays for the new controller',
  async () => {
    const built = await buildRun({
      stage: { id: 'inspection', data: {} },
      setup: validSetup(),
      worktree: true,
      agents: [{
        role: 'scout',
        model: WORKER,
        running: { purpose: 'watch:idle:x', template: IDLE, stage: 'watch' }
      }]
    })
    let open = (): void => undefined
    const gate = new Promise<void>((resolve) => { open = () => { resolve() } })
    let reached = (): void => undefined
    const inside = new Promise<void>((resolve) => { reached = () => { resolve() } })
    const controller = built.controller(STAGES, {
      watchers: [{
        periodMs: 3_600_000,
        tick: async () => undefined,
        answered: async (host) => {
          // Another escalation waits in the queue for the agent that just answered.
          await host.request({ ...SCOUT, purpose: 'watch:idle:y' })
          reached()
          await gate
          return true
        }
      }]
    })
    controller.start()
    built.subagents.complete('seed-1', WAIT)
    await inside
    controller.close()
    const before = await readFile(statePath(built.runDir), 'utf8')
    const calls = built.subagents.calls.length
    open()
    await settle(controller)
    assert.equal(await readFile(statePath(built.runDir), 'utf8'), before)
    assert.deepEqual(built.subagents.calls.slice(calls), [])
  })
void test('a turn of the watch a reload closed under its watcher is not resumed',
  async () => {
    const built = await buildRun({
      stage: { id: 'inspection', data: {} },
      setup: validSetup(),
      worktree: true,
      agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
    })
    const pending = built.state.agents[AGENT].pending
    assert.ok(pending !== undefined)
    pending.watchFor = 'seed-1'
    let open = (): void => undefined
    const gate = new Promise<void>((resolve) => { open = () => { resolve() } })
    let reached = (): void => undefined
    const inside = new Promise<void>((resolve) => { reached = () => { resolve() } })
    const controller = built.controller(STAGES, {
      watchers: [{
        periodMs: 3_600_000,
        tick: async () => undefined,
        interrupted: async () => {
          reached()
          await gate
          return false
        }
      }]
    })
    controller.start()
    built.subagents.complete('seed-1', '', PAUSED)
    await inside
    // The reload: the new controller owns state.json from here on.
    controller.close()
    const before = await readFile(statePath(built.runDir), 'utf8')
    const calls = built.subagents.calls.length
    open()
    await settle(controller)
    assert.equal(await readFile(statePath(built.runDir), 'utf8'), before)
    assert.deepEqual(built.subagents.calls.slice(calls), [])
  })
// The child a watcher interrupted has not written its session file yet.
const NO_FILE = new RpcError('failed',
  "Async run 'seed-1' session file does not exist: /runs/seed-1/session.jsonl")
// A stub run whose scout a watcher interrupted before a restart, resumed with the text
// of the watcher: the first resume finds no session file, the next ones fail with then,
// every resume finds no file when always.
async function missingFileRun (
  options: {
    now?: () => Date
    always?: boolean
    then?: Error[]
    missing?: RpcError
    pollMs?: number
  } = {}
): Promise<StubRun> {
  const built = await buildRun({
    stage: { id: 'inspection', data: {} },
    setup: validSetup(),
    worktree: true,
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  const pending = built.state.agents[AGENT].pending
  assert.ok(pending !== undefined)
  pending.watchFor = 'seed-1'
  built.subagents.setStatus('Run seed-1\nState: paused')
  const subagents = built.subagents
  const resume = subagents.resume
  const missing = options.missing ?? NO_FILE
  const failures = [missing, ...(options.then ?? [])]
  subagents.resume = async (id, message) => {
    const error = options.always === true ? missing : failures.shift()
    if (error === undefined) return await resume(id, message)
    subagents.calls.push({ method: 'resume', id, text: message })
    throw error
  }
  const controller = built.controller(STAGES, {
    pollMs: options.pollMs ?? 5,
    watchers: [{
      periodMs: 3_600_000,
      tick: async () => undefined,
      resumeText: async (_host, key) => key === AGENT ? 'текст надзора' : undefined
    }],
    ...(options.now === undefined ? {} : { now: options.now })
  })
  controller.start()
  await controller.reconcile()
  await settle(controller)
  return { built, controller }
}
// Waits for a condition with a wide margin instead of a fixed sleep.
async function until (check: () => boolean | Promise<boolean>): Promise<void> {
  const end = Date.now() + 15_000
  while (!await check()) {
    assert.ok(Date.now() < end, 'the condition did not come true in time')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}
function resumeCount (built: BuiltRun): number {
  return built.subagents.calls.filter((call) => call.method === 'resume').length
}
void test('a resume after a watcher interrupt waits for the session file', async () => {
  const { built, controller } = await missingFileRun()
  await until(() => resumeCount(built) >= 2)
  await settle(controller)
  const resumes = built.subagents.calls.filter((call) => call.method === 'resume')
  assert.deepEqual(resumes.map((call) => call.text), ['текст надзора', 'текст надзора'])
  assert.equal(controller.snapshot.paused, undefined)
  const pending = controller.snapshot.agents[AGENT].pending
  assert.equal(pending?.runId, built.subagents.lastRun())
  assert.equal(pending?.missingSince, undefined)
  const ledger = await readFile(join(built.runDir, 'ledger.md'), 'utf8')
  assert.equal(ledger.split('файла сессии ещё нет, продолжение отложено').length, 2)
  assert.equal(ledger.split('текст надзора отложен до файла сессии').length, 2)
  assert.equal(ledger.split('текст надзора отправлен').length, 2)
  controller.close()
})
// Read again after each wait: an assertion on the snapshot narrows it for the compiler.
function pausedReason (controller: RunController): string {
  return controller.snapshot.paused?.reason ?? ''
}
void test('a session file missing for the whole wait pauses the run', async () => {
  let clock = Date.parse('2099-01-01T00:00:00Z')
  const now = (): Date => new Date(clock)
  const { built, controller } = await missingFileRun({ now, always: true })
  await until(() => resumeCount(built) >= 2)
  await settle(controller)
  assert.equal(controller.snapshot.paused, undefined)
  clock += 30_000
  await until(() => controller.snapshot.paused !== undefined)
  await settle(controller)
  const reason = pausedReason(controller)
  assert.ok(reason.includes('session file does not exist'), reason)
  const pending = controller.snapshot.agents[AGENT].pending
  assert.equal(pending?.stale, true)
  assert.equal(pending?.missingSince, undefined)
  // The poll leaves the resume to its timer; the retries add no lines of their own.
  const resumes = built.subagents.calls.filter((call) => call.method === 'resume')
  assert.equal(resumes.length, 3)
  const ledger = await readFile(join(built.runDir, 'ledger.md'), 'utf8')
  assert.equal(ledger.split('файла сессии ещё нет, продолжение отложено').length, 2)
  assert.equal(ledger.split('текст надзора отложен до файла сессии').length, 2)
  controller.close()
})
void test('a retry timer that fired in a pause goes on after continue', async () => {
  // The poll is too slow for the test: only a timer can bring the retry.
  const { built, controller } = await missingFileRun({ pollMs: 3_600_000 })
  try {
    await until(() => resumeCount(built) === 1)
    await settle(controller)
    await controller.pause('пауза теста')
    // Past the timer of the retry, which finds the run paused.
    await new Promise((resolve) => setTimeout(resolve, 2500))
    assert.equal(resumeCount(built), 1)
    await controller.resume()
    const since = Date.now()
    await until(() => resumeCount(built) === 2)
    assert.ok(Date.now() - since < 3000)
    await settle(controller)
    const ledger = await readFile(join(built.runDir, 'ledger.md'), 'utf8')
    assert.equal(ledger.split('файла сессии ещё нет, продолжение отложено').length, 2)
    assert.equal(ledger.split('текст надзора отложен до файла сессии').length, 2)
  } finally {
    controller.close()
  }
})
// The path of the session file comes from the directory of the project: its words are
// no sign of a busy session.
for (const word of ['running', 'steer', 'busy']) {
  void test(`a session file path with "${word}" still waits for the file`, async () => {
    let clock = Date.parse('2099-01-01T00:00:00Z')
    const now = (): Date => new Date(clock)
    const missing = new RpcError('failed',
      `Async run 'seed-1' session file does not exist: /runs/${word}-queue/s.jsonl`)
    const { built, controller } = await missingFileRun({ now, always: true, missing })
    try {
      await until(() => resumeCount(built) >= 2)
      // No settle here: a busy loop would keep the queue from ever resting.
      const ledger = await readFile(join(built.runDir, 'ledger.md'), 'utf8')
      assert.ok(!ledger.includes('сессия занята'), ledger)
      assert.equal(controller.snapshot.paused, undefined)
      assert.equal(ledger.split('файла сессии ещё нет, продолжение отложено').length, 2)
      clock += 30_000
      await until(() => controller.snapshot.paused !== undefined)
      assert.ok(pausedReason(controller).includes('session file does not exist'))
    } finally {
      controller.close()
    }
  })
}
void test('a pause on a timeout starts the wait for the session file anew', async () => {
  let clock = Date.parse('2099-01-01T00:00:00Z')
  const now = (): Date => new Date(clock)
  const timeout = new RpcError('timeout', 'pi-subagents did not answer')
  const { built, controller } = await missingFileRun({ now, then: [timeout, NO_FILE] })
  try {
    await until(() => controller.snapshot.paused !== undefined)
    await settle(controller)
    assert.equal(controller.snapshot.agents[AGENT].pending?.missingSince, undefined)
    clock += 30_000
    built.subagents.setStatus('session idle')
    await controller.resume()
    await settle(controller)
    assert.equal(controller.snapshot.paused, undefined)
    const text = await readFile(join(built.runDir, 'ledger.md'), 'utf8')
    assert.equal(text.split('файла сессии ещё нет, продолжение отложено').length, 3)
  } finally {
    controller.close()
  }
})
void test('a busy session on the retry ends the wait for the session file', async () => {
  // The clock passes the whole wait before the retry: a wait the busy session did not
  // end would pause the run on the next missing file.
  let clock = Date.parse('2099-01-01T00:00:00Z')
  const now = (): Date => new Date(clock)
  const busy = new RpcError('failed', 'the session is running a turn')
  const { built, controller } = await missingFileRun({ now, then: [busy, NO_FILE] })
  clock += 30_000
  await until(async () => (await readFile(join(built.runDir, 'ledger.md'), 'utf8'))
    .split('файла сессии ещё нет, продолжение отложено').length === 3)
  await settle(controller)
  assert.equal(controller.snapshot.paused, undefined)
  const ledger = await readFile(join(built.runDir, 'ledger.md'), 'utf8')
  assert.ok(ledger.includes(`${AGENT}: сессия занята, запрос отложен`))
  // The missing file after the busy session starts a wait of its own.
  assert.equal(ledger.split('файла сессии ещё нет, продолжение отложено').length, 3)
  controller.close()
})
// Refuses the first write that matches once armed, as a disk full for a moment.
function failOnce (
  name: 'rename' | 'appendFile', match: (args: string[]) => boolean, armed = true
): { arm: () => void, failed: () => boolean, restore: () => void } {
  let ready = armed
  let failed = false
  const restore = failFs(name, (args) => {
    if (!ready || failed || !match(args)) return false
    failed = true
    return true
  })
  return { arm: () => { ready = true }, failed: () => failed, restore }
}
const isState = (args: string[]): boolean => args[1].endsWith('/state.json')
function launched (built: BuiltRun): string[] {
  return built.subagents.calls
    .filter((call) => call.method === 'spawn' || call.method === 'resume')
    .map((call) => call.text)
}
// The seeds of a run for a controller of the test's own.
async function seededRun (
  options: Parameters<typeof buildRun>[0] = {}
): Promise<BuiltRun> {
  const { built, controller } = await stubRun(options)
  controller.close()
  return built
}
const EXPERT = `expert/${WORKER}`
// The scout hands its answer on to the expert.
const relay: Stage = {
  ...stub,
  onAnswer: async (ctx, data, answer) => {
    if (answer.role === 'scout') await ctx.request({ ...SCOUT, role: 'expert' })
    return { kind: 'continue', data }
  }
}
for (const point of ['the request', 'the launch'] as const) {
  for (const reopen of [false, true]) {
    void test(`${point} whose save failed goes out once${reopen ? ' reopened' : ''}`,
      async () => {
        const built = await seededRun({
          agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
        })
        const stages = { setup: setupStage, inspection: relay }
        let controller = built.controller(stages)
        controller.start()
        let assigned = false
        let skip = point === 'the request' ? 0 : 1
        const disk = failOnce('rename', (args) => {
          if (args[1].includes('assignment-expert')) assigned = true
          return assigned && isState(args) && skip-- === 0
        })
        try {
          built.subagents.complete('seed-1', WAIT)
          await settle(controller)
          assert.ok(disk.failed())
          assert.ok(controller.snapshot.paused !== undefined)
          assert.deepEqual(launched(built), [])
          if (reopen) {
            controller.close()
            controller = built.controller(stages, {}, await loadState(built.runDir))
            controller.start()
            await controller.reconcile()
          }
          await controller.resume()
          await settle(controller)
          assert.equal(controller.snapshot.paused, undefined)
          assert.equal(launched(built).length, 1)
          assert.deepEqual(controller.snapshot.prompts, [])
          assert.ok(controller.snapshot.agents[EXPERT].pending?.runId !== undefined)
        } finally {
          disk.restore()
          controller.close()
        }
      })
  }
}
// The session the request would go to: none yet, one of the terminal, one of pi-web.
for (const session of ['no session', 'a terminal session', 'a pi-web session'] as const) {
  const name = 'a request saved before a crash goes out on continue without a ' +
    `question, with ${session}`
  void test(name, async () => {
    const built = await seededRun({
      agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
    })
    const pending = built.state.agents[AGENT].pending
    assert.ok(pending !== undefined)
    pending.runId = undefined
    pending.unsent = true
    const record = built.state.agents[AGENT]
    if (session === 'no session') {
      record.sessionKey = undefined
      record.runIds = []
    } else if (session === 'a terminal session') {
      record.sessionByRun = true
    }
    await writeFile(pending.assignmentPath, 'задание')
    const controller = built.controller(STAGES)
    controller.start()
    await controller.reconcile()
    await settle(controller)
    assert.ok(controller.snapshot.paused !== undefined)
    await controller.resume()
    await settle(controller)
    assert.deepEqual(controller.snapshot.prompts, [])
    assert.deepEqual(launched(built), ['задание'])
    assert.equal(built.subagents.calls.at(-1)?.method,
      session === 'no session' ? 'spawn' : 'resume')
    controller.close()
  })
}
void test('a result whose handling failed is handled on continue', async () => {
  // The line refused, the output, and what the agent gets once continue handles it.
  const cases: Array<[string, string, boolean, string]> = [
    ['ход не удался', '', false, 'Ход завершился ошибкой'],
    ['ответ не по схеме', 'не json', true, 'Ответ не по схеме задания']
  ]
  for (const [line, output, success, text] of cases) {
    const { built, controller } = await stubRun({
      agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
    })
    const disk = failOnce('appendFile', (args) => args[1].includes(line))
    try {
      built.subagents.complete('seed-1', output, { success, state: 'failed' })
      await settle(controller)
      assert.ok(controller.snapshot.paused !== undefined)
      assert.deepEqual(launched(built), [])
      await controller.resume()
      await settle(controller)
      assert.equal(launched(built).length, 1)
      assert.ok(launched(built)[0].includes(text))
      const pending = controller.snapshot.agents[AGENT].pending
      assert.equal((pending?.corrections ?? 0) + (pending?.failures ?? 0), 1)
    } finally {
      disk.restore()
      controller.close()
    }
  }
})
void test('an interrupted turn whose line failed resumes on continue', async () => {
  const { built, controller } = await stubRun({
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  const disk = failOnce('appendFile', (args) => args[1].includes('ход прерван'))
  try {
    built.subagents.complete('seed-1', '', PAUSED)
    await settle(controller)
    await controller.resume()
    await settle(controller)
    assert.deepEqual(launched(built), [MESSAGES.resumed])
  } finally {
    disk.restore()
    controller.close()
  }
})
for (const refused of [false, true]) {
  const how = refused ? 'refused launch' : 'failed turn'
  void test(`continue brings a ${how} to onFailure that threw`, async () => {
    let attempts = 0
    const kinds: string[] = []
    const failing: Stage = {
      ...stub,
      onFailure: async (ctx, data, failure) => {
        kinds.push(failure.kind)
        if (++attempts === 1) throw new Error('сбой замены')
        await ctx.request({ ...SCOUT, role: 'expert' })
        return { kind: 'continue', data }
      }
    }
    const built = await seededRun({
      agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
    })
    const pending = built.state.agents[AGENT].pending
    assert.ok(pending !== undefined)
    if (!refused) pending.failures = 2
    const controller = built.controller({ setup: setupStage, inspection: failing })
    controller.start()
    if (refused) built.subagents.failNext = new RpcError('error', 'boom')
    built.subagents.complete('seed-1', '', { success: false, state: 'failed' })
    await settle(controller)
    assert.ok((controller.snapshot.paused?.reason ?? '').includes('сбой замены'))
    if (refused) built.subagents.failNext = new RpcError('error', 'boom')
    await controller.resume()
    await settle(controller)
    assert.equal(attempts, 2)
    assert.deepEqual(kinds, Array(2).fill(refused ? 'launch' : 'model'))
    assert.equal(controller.snapshot.agents[AGENT].pending, undefined)
    assert.ok(controller.snapshot.agents[EXPERT].pending?.runId !== undefined)
    controller.close()
  })
}
void test('an answer whose step the disk refused is not handled again', async () => {
  let handled = 0
  const disk = failOnce('rename', isState, false)
  const counting: Stage = {
    ...stub,
    onAnswer: async (ctx) => {
      handled++
      disk.arm()
      await ctx.request({ ...SCOUT, role: 'expert' })
      return { kind: 'continue', data: { handled } }
    }
  }
  const built = await seededRun({
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  const controller = built.controller({ setup: setupStage, inspection: counting })
  controller.start()
  try {
    built.subagents.complete('seed-1', WAIT)
    await settle(controller)
    assert.ok(disk.failed())
    assert.ok(controller.snapshot.paused !== undefined)
    await controller.resume()
    await settle(controller)
    assert.equal(handled, 1)
    assert.deepEqual(controller.snapshot.stage?.data, { handled: 1 })
    assert.equal(launched(built).length, 1)
  } finally {
    disk.restore()
    controller.close()
  }
})
for (const line of ['этап inspection: выход', 'этап spec-review: вход']) {
  void test(`a refused line «${line}» leaves the next stage to continue`, async () => {
    let handled = 0
    const leaving: Stage = {
      ...stub,
      onAnswer: async () => {
        handled++
        return { kind: 'exit', result: { done: true } }
      }
    }
    const inputs: unknown[] = []
    const next: Stage = {
      ...stub,
      id: 'spec-review',
      enter: async (_ctx, input) => {
        inputs.push(input)
        return { kind: 'continue', data: { entered: true } }
      }
    }
    const built = await seededRun({
      agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
    })
    const controller = built.controller({ inspection: leaving, 'spec-review': next })
    controller.start()
    const disk = failOnce('appendFile', (args) => args[1].includes(line))
    try {
      built.subagents.complete('seed-1', WAIT)
      await settle(controller)
      assert.equal(controller.snapshot.phase, 'waiting')
      assert.deepEqual(inputs, [])
      await controller.resume()
      await settle(controller)
      assert.equal(handled, 1)
      assert.deepEqual(inputs, [{ done: true }])
      assert.deepEqual(controller.snapshot.stage,
        { id: 'spec-review', data: { entered: true } })
      const { specsRepo, runRel } = built.state
      assert.notEqual(git(specsRepo, 'log', '--oneline', '--', runRel), '')
    } finally {
      disk.restore()
      controller.close()
    }
  })
}
void test('an amendment whose line failed goes out on continue', async () => {
  const { built, controller } = await stubRun()
  const disk = failOnce('appendFile', (args) => args[1].includes('поправка: '))
  try {
    await controller.amend('task', 'новая редакция')
    await settle(controller)
    assert.ok(controller.snapshot.paused !== undefined)
    await controller.resume()
    await settle(controller)
    const task = await readFile(join(built.runDir, 'task.md'), 'utf8')
    assert.equal(task.split('новая редакция').length, 2)
    assert.equal(launched(built).length, 1)
    assert.ok(launched(built)[0].includes('новая редакция'))
  } finally {
    disk.restore()
    controller.close()
  }
})
void test('answers decisions.md refused are listed once', async () => {
  const { built, controller } = await stubRun({
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  built.ui.script.push('да')
  const disk = failOnce('appendFile', (args) => args[0].endsWith('decisions.md'))
  try {
    built.subagents.complete('seed-1',
      json({ questions: [{ id: 'q1', question: 'Так?' }] }))
    await settle(controller)
    assert.ok(disk.failed())
    await controller.resume()
    await settle(controller)
    assert.equal(controller.snapshot.answered.length, 1)
    assert.equal(launched(built).length, 1)
  } finally {
    disk.restore()
    controller.close()
  }
})
for (const how of ['stop', 'drop', 'pause'] as const) {
  void test(`a lost completion of a ${how} is found by the poll`, async () => {
    const built = await seededRun({
      agents: [{ role: 'executor', model: WORKER, running: RUNNING },
        { role: 'scout', model: WORKER, running: RUNNING }]
    })
    const executor = `executor/${WORKER}`
    if (how !== 'drop') built.state.agents[AGENT].pending = undefined
    built.subagents.setStatus('Run seed-1\nState: paused')
    const controller = built.controller(STAGES, { pollMs: 5 })
    controller.start()
    try {
      if (how === 'stop') {
        await controller.amend('task', 'стоп')
        built.subagents.complete(built.subagents.lastRun(),
          json({ action: 'stop', reason: 'x' }))
        await until(() => controller.snapshot.agents[executor].retired === true)
      } else if (how === 'drop') {
        built.subagents.complete('seed-2', WAIT)
        await until(() => controller.snapshot.agents[executor].pending === undefined)
      } else {
        await controller.pause('пауза')
        await controller.resume()
        await until(() => launched(built).includes(MESSAGES.resumed))
      }
      const interrupts = built.subagents.calls.filter((call) =>
        call.method === 'interrupt')
      assert.deepEqual(interrupts.map((call) => call.id), ['session-seed-1'])
    } finally {
      controller.close()
    }
  })
}
void test('a stop saved before a crash is sent to the running turn', async () => {
  for (const refused of [false, true]) {
    const built = await seededRun({
      agents: [{ role: 'executor', model: WORKER, running: RUNNING }]
    })
    const executor = `executor/${WORKER}`
    built.state.agents[executor].intent = 'retire'
    built.subagents.setStatus('session running')
    if (refused) built.subagents.failNext = new RpcError('error', 'boom')
    const controller = built.controller(STAGES)
    controller.start()
    await controller.reconcile()
    await settle(controller)
    if (!refused) {
      assert.equal(built.subagents.calls.at(-1)?.method, 'interrupt')
      built.subagents.complete('seed-1', '', PAUSED)
      await settle(controller)
    }
    assert.equal(controller.snapshot.agents[executor].retired, true)
    assert.equal(controller.snapshot.paused, undefined)
    assert.deepEqual(launched(built), [])
    controller.close()
  }
})
// A UI whose dialogs wait for the human until their signal closes them.
function waitingUi (built: BuiltRun): { shown: string[], closed: string[] } {
  const shown: string[] = []
  const closed: string[] = []
  const wait = async (title: string, signal?: AbortSignal): Promise<undefined> => {
    shown.push(title)
    await new Promise<void>((resolve) => {
      signal?.addEventListener('abort', () => { resolve() }, { once: true })
    })
    closed.push(title)
  }
  Object.assign(built.ui.context.ui, {
    select: async (title: string, _options: string[], opts?: { signal?: AbortSignal }) =>
      await wait(title, opts?.signal),
    input: async (title: string, _text?: string, opts?: { signal?: AbortSignal }) =>
      await wait(title, opts?.signal)
  })
  return { shown, closed }
}
void test('a dropped question closes its form and lets the next one show', async () => {
  const { built, controller } = await stubRun({
    agents: [{ role: 'executor', model: WORKER, running: RUNNING },
      { role: 'scout', model: WORKER, running: RUNNING }]
  })
  const { shown, closed } = waitingUi(built)
  const ask = (question: string): string => json({ questions: [{ id: 'q1', question }] })
  built.subagents.complete('seed-1', ask('Первый?'))
  await settle(controller)
  built.subagents.complete('seed-2', ask('Второй?'))
  await settle(controller)
  assert.deepEqual(shown, ['1/1. Первый?'])
  await controller.amend('task', 'стоп')
  await settle(controller)
  built.subagents.complete(built.subagents.lastRun(),
    json({ action: 'stop', reason: 'x' }))
  await settle(controller)
  assert.deepEqual(closed, ['1/1. Первый?'])
  assert.deepEqual(shown, ['1/1. Первый?', '1/1. Второй?'])
  assert.ok(!built.ui.notices.some((text) => text.includes('ждёт ответа')))
  controller.close()
})
void test('the close of the session closes the form of a stage', async () => {
  const forming: Stage = {
    ...stub,
    onAnswer: async (ctx, data) => {
      await ctx.prompt('Форма этапа', 'f')
      return { kind: 'continue', data }
    },
    form: async (ctx) => await ctx.ui?.ui.select('Выбор этапа', ['a'])
  }
  const built = await seededRun({
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  const { shown, closed } = waitingUi(built)
  const controller = built.controller({ setup: setupStage, inspection: forming })
  controller.start()
  built.subagents.complete('seed-1', WAIT)
  await settle(controller)
  assert.deepEqual(shown, ['Выбор этапа'])
  controller.close()
  await until(() => closed.length === 1)
})
void test('a pause whose line failed still interrupts the agents', async () => {
  const { built, controller } = await stubRun({
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  const disk = failOnce('appendFile', (args) => args[1].includes('пауза: '))
  try {
    await assert.rejects(controller.pause('стоп'), /диск отказал/)
    assert.ok(controller.snapshot.paused !== undefined)
    assert.equal(built.subagents.calls.at(-1)?.method, 'interrupt')
  } finally {
    disk.restore()
    controller.close()
  }
})
void test('continue asks the watcher before it resumes a turn of the watch', async () => {
  for (const paused of [undefined, 'test']) {
    const built = await buildRun({
      stage: { id: 'inspection', data: {} },
      setup: validSetup(),
      worktree: true,
      paused,
      agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
    })
    const pending = built.state.agents[AGENT].pending
    assert.ok(pending !== undefined)
    pending.watchFor = 'seed-1'
    const controller = built.controller(STAGES, {
      watchers: [{
        periodMs: 3_600_000,
        tick: async () => undefined,
        interrupted: async (host, key) => {
          const stopped = host.state.agents[key].pending
          if (stopped !== undefined) stopped.interrupted = true
          await host.save()
          await host.pause('агент остановлен')
          return true
        },
        resumeText: async () => 'текст надзора'
      }]
    })
    controller.start()
    // Without the pause a refused line cuts the watcher off instead.
    const disk = failOnce('appendFile',
      (args) => paused === undefined && args[1].includes('ход прерван надзором'))
    try {
      built.subagents.complete('seed-1', '', PAUSED)
      await settle(controller)
      assert.equal(disk.failed(), paused === undefined)
      await controller.resume()
      await settle(controller)
      assert.deepEqual(launched(built), [])
      assert.equal(controller.snapshot.paused?.reason, 'агент остановлен')
    } finally {
      disk.restore()
      controller.close()
    }
  }
})
void test('a pause with a dead ledger still interrupts every agent', async () => {
  const built = await buildRun({
    stage: { id: 'inspection', data: {} },
    setup: validSetup(),
    worktree: true,
    agents: [WORKER, MODEL].map((model) => ({ role: 'scout', model, running: RUNNING }))
  })
  const controller = built.controller(STAGES, {
    watchers: [{
      periodMs: 3_600_000,
      tick: async () => undefined,
      paused: async () => { throw new Error('надзор упал') }
    }]
  })
  controller.start()
  const restore = failFs('appendFile', () => true)
  try {
    await assert.rejects(controller.pause('стоп'), /диск отказал/)
    const { calls } = built.subagents
    assert.equal(calls.filter((call) => call.method === 'interrupt').length, 2)
  } finally {
    restore()
    controller.close()
  }
})
void test('a supervisor request whose question no save has is kept', async () => {
  for (const reopen of [false, true]) {
    const { built, controller } = await stubRun({
      agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
    })
    const disk = failOnce('rename', isState)
    try {
      built.subagents.ask({
        runId: 'seed-1',
        replyTo: 't1',
        agent: 'scout',
        reason: 'need_decision',
        message: 'какой путь?'
      })
      await settle(controller)
      assert.ok(disk.failed())
      assert.deepEqual(controller.snapshot.prompts, [])
      if (reopen) {
        controller.close()
        await takeOwnership(built.runDir)
        assert.equal(takeRequests(built.runDir).length, 1)
      } else {
        await controller.resume()
        await settle(controller)
        assert.deepEqual(built.ui.shown,
          [`1/1. какой путь?\nscout/${WORKER}: need_decision`])
      }
    } finally {
      disk.restore()
      controller.close()
    }
  }
})
// refused: the save of the first question fails, so the repeat comes before any save.
void test('a repeated supervisor request is one question and one reply', async () => {
  for (const when of ['queued', 'refused', 'saved'] as const) {
    const { built, controller } = await stubRun({
      agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
    })
    const ask = (): void => {
      built.subagents.ask({
        runId: 'seed-1', replyTo: 'r1', agent: 'x', reason: 'need', message: 'Так?'
      })
    }
    const disk = when === 'refused' ? failOnce('rename', isState) : undefined
    try {
      ask()
      if (when !== 'queued') await settle(controller)
      ask()
      await settle(controller)
      if (when === 'refused') {
        assert.ok(disk?.failed())
        await controller.resume()
        await settle(controller)
      }
      assert.equal(controller.snapshot.prompts.length, 1, when)
      built.ui.script.push('да')
      await controller.showPrompts()
      await settle(controller)
      assert.deepEqual(controller.snapshot.prompts, [], when)
      const replies = built.subagents.calls.filter((call) => call.method === 'reply')
      // The refused save paused the run and interrupted the turn: the reply rides with
      // the next message to the agent.
      const refused = when === 'refused'
      assert.deepEqual(replies.map((call) => call.text), refused ? [] : ['да'], when)
      assert.deepEqual(controller.snapshot.agents[AGENT].notes,
        refused ? ['Ответ человека на твой запрос: да'] : [], when)
    } finally {
      disk?.restore()
      controller.close()
    }
  }
})
void test('a repeat of a request answered in a pause asks nothing', async () => {
  for (const reopen of [false, true]) {
    const { built, controller: first } = await stubRun({
      agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
    })
    let controller = first
    const ask = (): void => {
      built.subagents.ask({
        runId: 'seed-1', replyTo: 'r1', agent: 'x', reason: 'need', message: 'Так?'
      })
    }
    try {
      await controller.pause('test')
      built.subagents.complete('seed-1', '', PAUSED)
      await settle(controller)
      built.ui.script.push('да')
      ask()
      await settle(controller)
      if (reopen) {
        controller.close()
        await takeOwnership(built.runDir)
        controller = built.controller(STAGES, {}, await loadState(built.runDir))
        controller.start()
        await controller.reconcile()
      }
      ask()
      await settle(controller)
      assert.equal(controller.snapshot.prompts.length, 1)
      assert.ok(controller.snapshot.prompts[0].reply !== undefined)
      await controller.resume()
      await settle(controller)
      assert.deepEqual(controller.snapshot.prompts, [])
      const sent = built.subagents.calls.map((call) => call.text ?? '').join('\n')
      assert.equal(sent.split('Ответ человека на твой запрос: да').length, 2)
      assert.equal(built.ui.shown.length, 1)
    } finally {
      controller.close()
    }
  }
})
void test('another supervisor request of the same turn asks its own question',
  async () => {
    const { built, controller } = await stubRun({
      agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
    })
    for (const replyTo of ['r1', 'r2']) {
      built.subagents.ask(
        { runId: 'seed-1', replyTo, agent: 'x', reason: 'need', message: 'Так?' })
    }
    await settle(controller)
    assert.deepEqual(controller.snapshot.prompts.flatMap(({ target }) =>
      target.kind === 'supervisor' ? [target.replyTo] : []), ['r1', 'r2'])
    controller.close()
  })
void test('forms that failed to show are told to the human', async () => {
  const { built, controller } = await stubRun({
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  Object.assign(built.ui.context.ui, {
    input: async () => { throw new Error('форма упала') }
  })
  const disk = failOnce('appendFile', (args) => args[1].includes('не показана'))
  try {
    built.subagents.complete('seed-1',
      json({ questions: [{ id: 'q1', question: 'Так?' }] }))
    await settle(controller)
    assert.ok(disk.failed())
    assert.ok(built.ui.notices.some((text) => text.includes('формы не показаны')))
  } finally {
    disk.restore()
    controller.close()
  }
})
void test('an error in a pause is told to the human', async () => {
  const { built, controller } = await stubRun({
    paused: 'test', agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  const disk = failOnce('appendFile', (args) => args[1].includes('ход прерван'))
  try {
    built.subagents.complete('seed-1', '', PAUSED)
    await settle(controller)
    assert.ok(built.ui.notices.some((text) => text.includes('ошибка регламента в паузе')))
  } finally {
    disk.restore()
    controller.close()
  }
})
// skip: which write of state.json the disk refuses; undefined: each one from the pause.
for (const skip of [0, 1, 2, undefined]) {
  const disk = skip === undefined ? 'every write' : `write ${String(skip + 1)}`
  void test(`a pause with ${disk} of state.json refused interrupts each agent`,
    async () => {
      const { built, controller } = await stubRun({
        agents: [{ role: 'scout', model: WORKER, running: RUNNING },
          { role: 'expert', model: WORKER, running: RUNNING }]
      })
      let writes = 0
      const restore = failFs('rename', (args) => {
        if (!isState(args)) return false
        const at = writes++
        return skip === undefined || at === skip
      })
      try {
        await assert.rejects(controller.pause('test'), /диск отказал/)
        const interrupts = built.subagents.calls
          .filter((call) => call.method === 'interrupt')
        assert.deepEqual(interrupts.map((call) => call.id),
          ['session-seed-1', 'session-seed-2'])
        assert.equal(controller.snapshot.paused?.reason, 'test')
        restore()
        built.subagents.complete('seed-1', '', PAUSED)
        built.subagents.complete('seed-2', '', PAUSED)
        await settle(controller)
        await controller.resume()
        await settle(controller)
        assert.equal(controller.snapshot.paused, undefined)
        assert.deepEqual(launched(built), [MESSAGES.resumed, MESSAGES.resumed])
      } finally {
        restore()
        controller.close()
      }
    })
}
// A run whose scout asked a question, the form not answered yet.
async function askedRun (): Promise<StubRun> {
  const run = await stubRun({
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  run.built.subagents.complete('seed-1', json({
    questions: [
      { id: 'q1', question: 'Как быть?', options: [{ value: 'a', label: 'A' }] }]
  }))
  await settle(run.controller)
  return run
}
async function answer (run: StubRun): Promise<void> {
  run.built.ui.script.push('1. A')
  await run.controller.showPrompts()
  await settle(run.controller)
}
for (const line of ['state.json', 'the ledger'] as const) {
  void test(`an answer whose launch ${line} did not record goes out once`, async () => {
    const run = await askedRun()
    const { built, controller } = run
    const disk = line === 'state.json'
      ? failOnce('rename', (args) => launched(built).length > 0 && isState(args))
      : failOnce('appendFile', (args) => args[1].includes('запуск run-'))
    try {
      await answer(run)
      assert.ok(disk.failed())
      assert.ok(controller.snapshot.paused !== undefined)
      assert.deepEqual(controller.snapshot.prompts, [])
      built.subagents.complete(built.subagents.lastRun(), WAIT)
      await settle(controller)
      await controller.resume()
      await settle(controller)
      assert.equal(launched(built).length, 1)
      assert.deepEqual(controller.snapshot.prompts, [])
      assert.equal(controller.snapshot.next?.id, 'spec-review')
    } finally {
      disk.restore()
      controller.close()
    }
  })
}
void test('an answer of an unknown launch outcome waits for the check of its session',
  async () => {
    const run = await askedRun()
    const { built, controller } = run
    built.subagents.failNext = new RpcError('timeout', 'pi-subagents did not answer')
    // The fake takes the error with the call: the next write is that of its outcome.
    const disk = failOnce('rename', (args) =>
      isState(args) && built.subagents.failNext === undefined)
    try {
      await answer(run)
      assert.ok(disk.failed())
      assert.deepEqual(controller.snapshot.prompts, [])
      assert.deepEqual(launched(built), [])
      built.subagents.setStatus('session running')
      await controller.resume()
      await settle(controller)
      assert.deepEqual(launched(built), [])
    } finally {
      disk.restore()
      controller.close()
    }
  })
void test('an answer put into the notes of an agent reaches it once', async () => {
  const { built, controller } = await stubRun({
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  built.subagents.ask({
    runId: 'seed-1',
    replyTo: 't1',
    agent: 'scout',
    reason: 'need_decision',
    message: 'какой путь?'
  })
  await settle(controller)
  await controller.pause('test')
  built.subagents.complete('seed-1', '', PAUSED)
  await settle(controller)
  built.ui.script.push('путь Б')
  await controller.showPrompts()
  await settle(controller)
  let noted = false
  const restore = failFs('appendFile', (args) => {
    noted ||= args[1].includes('ответ на запрос не доставлен')
    return false
  })
  const disk = failOnce('rename', (args) => noted && isState(args))
  try {
    await controller.resume()
    await settle(controller)
    assert.ok(disk.failed())
    assert.deepEqual(controller.snapshot.prompts, [])
    await controller.resume()
    await settle(controller)
    assert.equal(launched(built).length, 1)
    assert.equal(launched(built)[0].split('путь Б').length, 2)
    built.subagents.complete(built.subagents.lastRun(), WAIT)
    await settle(controller)
    assert.equal(controller.snapshot.next?.id, 'spec-review')
  } finally {
    disk.restore()
    restore()
    controller.close()
  }
})
// Records each answer it gets and keeps the stage.
function collecting (answers: string[]): Stage {
  return {
    ...stub,
    onAnswer: async (_ctx, data, answer) => {
      answers.push(answer.role)
      return { kind: 'continue', data }
    },
    onHuman: async (_ctx, data) => ({ kind: 'continue', data }),
    onAgentStopped: async (_ctx, data) => ({ kind: 'continue', data })
  }
}
const ROUND = [{ role: 'scout', model: WORKER, running: RUNNING },
  { role: 'expert', model: WORKER, running: RUNNING }] as const
for (const line of ['the accepted line', 'state.json'] as const) {
  void test(`a failed ${line} keeps the answer before the next one`, async () => {
    const answers: string[] = []
    const built = await seededRun({ agents: [...ROUND] })
    const controller = built.controller(
      { setup: setupStage, inspection: collecting(answers) })
    controller.start()
    const disk = line === 'state.json'
      ? failOnce('rename', isState)
      : failOnce('appendFile', (args) => args[1].includes('ответ принят'))
    try {
      built.subagents.complete('seed-1', WAIT)
      built.subagents.complete('seed-2', WAIT)
      await settle(controller)
      assert.ok(disk.failed())
      assert.deepEqual(answers, [])
      await controller.resume()
      await settle(controller)
      assert.deepEqual(answers, ['scout', 'expert'])
      assert.equal(controller.snapshot.paused, undefined)
    } finally {
      disk.restore()
      controller.close()
    }
  })
}
// An answer of the scout accepted before a restart and not handled yet.
const SAVED: NonNullable<RunState['inbox']> = {
  stage: 'inspection',
  answer: {
    agentKey: AGENT,
    role: 'scout',
    model: WORKER,
    purpose: 'stub',
    value: {},
    text: ''
  }
}
void test('a completion before the reconciliation keeps the saved answer', async () => {
  const answers: string[] = []
  const built = await seededRun({ agents: [...ROUND] })
  built.state.agents[AGENT].pending = undefined
  built.state.inbox = SAVED
  const controller = built.controller(
    { setup: setupStage, inspection: collecting(answers) })
  controller.start()
  built.subagents.complete('seed-2', WAIT)
  await controller.reconcile()
  await settle(controller)
  await controller.resume()
  await settle(controller)
  assert.deepEqual(answers, ['scout', 'expert'])
  controller.close()
})
// What the reconciliation pauses the run for, set on the first agent of the run.
const OPENINGS: Record<string, (built: BuiltRun) => void> = {
  'an inbox': (built) => {
    built.state.agents[AGENT].pending = undefined
    built.state.inbox = SAVED
  },
  'a stop': (built) => {
    built.state.agents[AGENT].pending = undefined
    built.state.stops = [{ stage: 'inspection', agentKey: AGENT, ended: true }]
  },
  'an answer of the human': (built) => {
    built.state.agents[AGENT].pending = undefined
    built.state.prompts = [{
      id: 'p01',
      title: 'Вопрос этапа',
      target: { kind: 'stage', stage: 'inspection', tag: 't' },
      reply: { kind: 'answers', answers: {} }
    }]
  },
  'an interrupted agent': (built) => {
    const pending = built.state.agents[AGENT].pending
    if (pending !== undefined) pending.interrupted = true
  },
  'an unknown launch': (built) => {
    const pending = built.state.agents[AGENT].pending
    if (pending !== undefined) pending.runId = undefined
  }
}
for (const [opening, prepare] of Object.entries(OPENINGS)) {
  for (const line of ['the pause line', 'state.json'] as const) {
    void test(`an opening with ${opening} and ${line} refused watches the agents`,
      async () => {
        const built = await seededRun({ agents: [...ROUND] })
        prepare(built)
        // A launch of unknown outcome starts over from its assignment.
        const path = built.state.agents[AGENT].pending?.assignmentPath
        if (path !== undefined) await writeFile(path, 'задание')
        const controller = built.controller(
          { setup: setupStage, inspection: collecting([]) })
        controller.start()
        const disk = line === 'state.json'
          ? failOnce('rename', isState)
          : failOnce('appendFile', (args) => args[1].includes('пауза: '))
        try {
          await controller.reconcile()
          await settle(controller)
          assert.ok(disk.failed())
          assert.ok(controller.snapshot.paused !== undefined)
          await controller.resume()
          await settle(controller)
          const sent = built.subagents.calls.filter((call) =>
            call.method === 'resume' && call.id === 'session-seed-2')
          assert.deepEqual(sent.map((call) => call.text), [MESSAGES.repeat])
        } finally {
          disk.restore()
          controller.close()
        }
      })
  }
}
void test('a failed check on an opening leaves the other agents watched', async () => {
  const built = await seededRun({ agents: [...ROUND] })
  const controller = built.controller(STAGES)
  controller.start()
  const disk = failOnce('appendFile', (args) => args[1].includes('итог хода потерян'))
  try {
    await controller.reconcile()
    await settle(controller)
    assert.ok(disk.failed())
    await controller.resume()
    await settle(controller)
    assert.deepEqual(launched(built), [MESSAGES.repeat, MESSAGES.repeat])
  } finally {
    disk.restore()
    controller.close()
  }
})
const SUPERVISOR = {
  runId: 'seed-1', replyTo: 'r1', agent: 'x', reason: 'need', message: 'Так?'
}
void test('a repeat of an answered supervisor request asks nothing', async () => {
  const { built, controller } = await stubRun({
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  built.ui.script.push('да')
  built.subagents.ask(SUPERVISOR)
  await settle(controller)
  built.subagents.ask(SUPERVISOR)
  await settle(controller)
  assert.deepEqual(controller.snapshot.prompts, [])
  assert.equal(built.ui.shown.length, 1)
  assert.equal(built.subagents.calls.filter((call) => call.method === 'reply').length, 1)
  controller.close()
})
// A channel whose every reply of the coordinator answers the given prompt.
function answering (prompt: string): NonNullable<ControllerDeps['questions']> {
  return {
    asked: async () => undefined,
    answered: async () => undefined,
    reopened: async () => undefined,
    takeOver: () => undefined,
    replied: async (host) => {
      await host.accept(prompt, { reply: { values: [], custom: 'да' } })
    }
  }
}
const PEER_REPLY: PeerReply = {
  requestId: 'ask-1', to: 'coordinator', status: 'replied', message: ''
}
void test('both early events of an answered request make one reply', async () => {
  const built = await seededRun({
    agents: [{ role: 'scout', model: WORKER, running: RUNNING }]
  })
  built.state.prompts = [{
    id: 'p01',
    title: 'Запрос агента',
    questions: [{ id: 'reply', question: 'Так?' }],
    target: { kind: 'supervisor', agentKey: AGENT, runId: 'seed-1', replyTo: 'r1' }
  }]
  built.subagents.setStatus('session running')
  const controller = built.controller(STAGES, { questions: answering('p01') })
  controller.start()
  await controller.reconcile()
  controller.peerReply(PEER_REPLY)
  controller.supervisorRequest(SUPERVISOR)
  controller.supervisorRequest(SUPERVISOR)
  await settle(controller)
  assert.deepEqual(controller.snapshot.prompts, [])
  assert.equal(built.subagents.calls.filter((call) => call.method === 'reply').length, 1)
  controller.close()
})
void test('a coordinator answer the disk refused still closes its form', async () => {
  const built = await seededRun({ agents: [...ROUND] })
  const { shown, closed } = waitingUi(built)
  const controller = built.controller(STAGES, { questions: answering('p01') })
  controller.start()
  const ask = (question: string): string => json({ questions: [{ id: 'q1', question }] })
  built.subagents.complete('seed-1', ask('Первый?'))
  await settle(controller)
  built.subagents.complete('seed-2', ask('Второй?'))
  await settle(controller)
  const disk = failOnce('rename', isState)
  try {
    controller.peerReply(PEER_REPLY)
    await settle(controller)
    assert.ok(disk.failed())
    assert.ok(controller.snapshot.paused !== undefined)
    assert.deepEqual(closed, ['1/1. Первый?'])
    assert.deepEqual(shown, ['1/1. Первый?', '1/1. Второй?'])
    await controller.resume()
    await settle(controller)
    assert.equal(launched(built).length, 1)
    assert.deepEqual(controller.snapshot.prompts.map((item) => item.id), ['p02'])
  } finally {
    disk.restore()
    controller.close()
  }
})
for (const tool of [true, false]) {
  const how = tool ? 'compaction message' : 'assignment without compact_context'
  void test(`a request cut before its call goes out as the ${how}`, async () => {
    const compacting: Stage = {
      ...stub,
      onAnswer: async (ctx, data) => {
        await ctx.request({ ...SCOUT, role: 'expert', compact: 'главное' })
        return { kind: 'continue', data }
      }
    }
    const built = await seededRun({
      agents: [{ role: 'scout', model: WORKER, running: RUNNING },
        { role: 'expert', model: WORKER }]
    })
    const stages = { setup: setupStage, inspection: compacting }
    const extra = tool ? {} : { toolNames: () => [] }
    let controller = built.controller(stages, extra)
    controller.start()
    let assigned = false
    let writes = 0
    // The process dies after the first write of the request: nothing later is saved.
    const restore = failFs('rename', (args) => {
      if (args[1].includes('assignment-expert')) assigned = true
      return assigned && isState(args) && writes++ > 0
    })
    try {
      built.subagents.complete('seed-1', WAIT)
      await settle(controller)
      assert.ok(writes > 1)
      controller.close()
      restore()
      controller = built.controller(stages, extra, await loadState(built.runDir))
      controller.start()
      await controller.reconcile()
      await controller.resume()
      await settle(controller)
      const path = controller.snapshot.agents[EXPERT].pending?.assignmentPath ?? ''
      assert.deepEqual(launched(built), [tool
        ? MESSAGES.compact('главное', path)
        : await readFile(path, 'utf8')])
    } finally {
      restore()
      controller.close()
    }
  })
}
for (const cut of ['the exit', 'a pause'] as const) {
  const name = `a turn ${cut} already interrupted is not interrupted again`
  void test(name, async () => {
    const built = await seededRun({
      agents: [{ role: 'scout', model: WORKER, running: RUNNING },
        { role: 'executor', model: WORKER, running: RUNNING }]
    })
    built.subagents.setStatus('session running')
    const controller = built.controller(STAGES)
    controller.start()
    const refusal = new RpcError('error', 'boom')
    if (cut === 'the exit') {
      built.subagents.complete('seed-1', WAIT)
      await settle(controller)
      built.subagents.failNext = refusal
      await controller.resume()
    } else {
      await controller.pause('test')
      built.subagents.complete('seed-1', '', PAUSED)
      await settle(controller)
      await controller.resume()
      await settle(controller)
      built.subagents.failNext = refusal
      built.subagents.complete(built.subagents.lastRun(), WAIT)
    }
    await settle(controller)
    built.subagents.complete('seed-2', '', PAUSED)
    await settle(controller)
    assert.equal(controller.snapshot.paused, undefined)
    const sent = built.subagents.calls.filter((call) =>
      call.method === 'interrupt' && call.id === 'session-seed-2')
    assert.equal(sent.length, 1)
    assert.equal(controller.snapshot.agents[`executor/${WORKER}`].pending, undefined)
    controller.close()
  })
}
