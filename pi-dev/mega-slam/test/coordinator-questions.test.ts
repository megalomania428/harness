// cspell:ignore subagents
import assert from 'node:assert/strict'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { reportOutcome } from '../src/coordinator/index.ts'
import { checkAnswers, coordinatorQuestions } from '../src/coordinator/questions.ts'
import { ledgerOf } from '../src/core/ledger.ts'
import type { Question } from '../src/core/questions.ts'
import { RpcError, type PeerReply } from '../src/core/rpc.ts'
import {
  takeOwnership, type ChannelHost, type RunController, type Watcher
} from '../src/core/run.ts'
import { loadState, saveState, type RunState } from '../src/core/state.ts'
import type { Stage } from '../src/core/stage.ts'
import {
  buildRun, json, validSetup, WORKER, type AgentSeed, type BuiltRun
} from './run-builder.ts'
import { holdFs } from './helpers.ts'
const OPTIONS = [{ value: 'a', label: 'Путь А' }, { value: 'b', label: 'Путь Б' }]
const QUESTIONS: Question[] = [
  { id: 'q1', question: 'Какой путь выбрать?', options: OPTIONS },
  { id: 'q2', question: 'Что ещё учесть?' }
]
const MULTI: Question = {
  id: 'q3',
  question: 'Что проверить?',
  options: [{ value: 'x', label: 'X' }, { value: 'y', label: 'Y' }],
  multiple: true
}
const TITLE = 'Вопросы этапа'
void test('answers the form could give pass the check', () => {
  const check = checkAnswers([...QUESTIONS, MULTI], {
    answers: {
      q1: { values: ['b'] },
      q2: { values: [], custom: ' учесть всё ' },
      q3: { values: ['x', 'y'] }
    }
  })
  assert.deepEqual(check, {
    ok: true,
    answers: {
      q1: { values: ['b'] },
      q2: { values: [], custom: 'учесть всё' },
      q3: { values: ['x', 'y'] }
    }
  })
})
void test('answers the form could not give are refused with every problem', () => {
  const check = checkAnswers([...QUESTIONS, MULTI], {
    answers: {
      q9: { values: [] },
      q1: { values: ['a', 'b'] },
      q2: { values: ['z'] },
      q3: { values: [] }
    }
  })
  assert.equal(check.ok, false)
  assert.deepEqual(check.ok ? [] : check.problems, [
    '$.answers.q9: no such question',
    '$.answers.q1.values: one value for a single choice',
    '$.answers.q2.values: no options z',
    '$.answers.q3: neither values nor custom; omit an unanswered question'
  ])
  assert.deepEqual(checkAnswers(QUESTIONS, 'да'),
    { ok: false, problems: ['$.answers: must be object'] })
  assert.deepEqual(checkAnswers(QUESTIONS, {
    answers: { q1: { values: ['a'], custom: 'свой путь' } }
  }), {
    ok: false,
    problems: ['$.answers.q1: a single choice takes a value or custom, not both']
  })
})
// The stage asks once and exits with the answers it got.
const asking: Stage = {
  id: 'inspection',
  enter: async (ctx) => {
    await ctx.ask(TITLE, QUESTIONS, 'tag')
    return { kind: 'continue', data: {} }
  },
  onAnswer: async (_ctx, data) => ({ kind: 'continue', data }),
  onHuman: async (_ctx, _data, _tag, answers) => ({ kind: 'exit', result: answers })
}
// The stage asks, and its answer from the form starts an agent: a stage effect.
const asksThenWorks: Stage = {
  ...asking,
  onHuman: async (ctx) => {
    await ctx.request({
      role: 'scout',
      model: WORKER,
      template: { stage: 'watch', name: 'moderator-idle' },
      data: { idle: '5', agent: 'x', summary: 'y' },
      purpose: 'stub'
    })
    return { kind: 'continue', data: {} }
  }
}
// A call of pi-subagents that never answers, as a hung one; open() ends the wait.
function hang (): { gate: Promise<void>, open: () => void } {
  let open = (): void => undefined
  const gate = new Promise<void>((resolve) => { open = () => { resolve() } })
  return { gate, open }
}
async function until (check: () => boolean | Promise<boolean>): Promise<void> {
  const end = Date.now() + 15_000
  while (!await check()) {
    assert.ok(Date.now() < end, 'the condition did not come true in time')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}
// The ledger is written beside the queue of the controller too: a test waits for its
// line rather than for the queue.
async function logged (built: BuiltRun, text: string): Promise<void> {
  await until(async () =>
    (await fileOf(built, 'ledger.md').catch(() => '')).includes(text))
}
const SENT = 'вопрос координатору coordinator:'
const GONE = 'координатор coordinator пропал'
// Holds the dialogs until release, so that a test sets when the form answers.
function holdForm (built: BuiltRun): () => void {
  let release = (): void => undefined
  built.ui.gate = new Promise((resolve) => { release = () => { resolve() } })
  return release
}
interface Asked {
  built: BuiltRun
  controller: RunController
  // The request id of the last question to the coordinator.
  last: () => string
}
// A run bound to a coordinator whose stage asks; held keeps the form open, prepare
// sees the run before its controller starts.
async function askedRun (
  held: boolean, gone = false, prepare?: (built: BuiltRun) => void
): Promise<Asked> {
  const built = await buildRun()
  const sessionFile = join(built.root, 'coordinator.jsonl')
  if (!gone) await writeFile(sessionFile, '')
  built.state.coordinator = { sessionId: 'coordinator', sessionFile }
  const release = holdForm(built)
  if (!held) built.ui.script.push('2. Путь Б', 'учесть всё')
  prepare?.(built)
  const controller = built.controller({ inspection: asking },
    { questions: coordinatorQuestions })
  controller.start()
  await controller.begin({}, 'inspection')
  if (gone) await logged(built, GONE)
  else await logged(built, SENT)
  if (!held) {
    // The form answers after the send: there is a request to cancel.
    release()
    await logged(built, 'вопрос координатору отменён')
    await until(() => controller.snapshot.results.inspection !== undefined)
    await controller.idle()
  }
  const last = (): string => {
    const asks = built.subagents.calls.filter((call) => call.method === 'peerAsk')
    return asks.at(-1)?.runId ?? ''
  }
  return { built, controller, last }
}
async function fileOf (built: BuiltRun, name: string): Promise<string> {
  return await readFile(join(built.runDir, name), 'utf8')
}
void test('a valid answer of the coordinator is taken and written as its own',
  async () => {
    const { built, controller, last } = await askedRun(true)
    const ask = built.subagents.calls.find((call) => call.method === 'peerAsk')
    assert.equal(ask?.id, 'coordinator')
    assert.equal(ask?.data?.type, 'mega-slam.questions')
    assert.deepEqual(ask?.data?.questions, QUESTIONS)
    built.subagents.peerReply({
      requestId: last(),
      to: 'coordinator',
      status: 'replied',
      message: '',
      structured: { answers: { q1: { values: ['b'] } } }
    })
    await controller.idle()
    assert.deepEqual(controller.snapshot.results.inspection, { q1: { values: ['b'] } })
    assert.ok((await fileOf(built, 'decisions.md'))
      .includes('   - Ответ координатора: selected b'))
    assert.ok((await fileOf(built, 'ledger.md')).includes(`ответ координатора: ${TITLE}`))
    assert.ok(built.ui.notices.includes(`mega-slam: на «${TITLE}» ответил координатор`))
    controller.close()
  })
void test('the form answered first withdraws the question to the coordinator',
  async () => {
    const { built, controller, last } = await askedRun(false)
    const requestId = last()
    const cancels = built.subagents.calls.filter((call) => call.method === 'peerCancel')
    assert.deepEqual(cancels.map((call) => call.id), [requestId])
    built.subagents.peerReply({
      requestId,
      to: 'coordinator',
      status: 'replied',
      message: '',
      structured: { answers: { q1: { values: ['a'] } } }
    })
    await logged(built,
      `ответ координатора ${requestId} не принят: вопрос уже закрыт`)
    const decisions = await fileOf(built, 'decisions.md')
    assert.ok(decisions.includes('   - Ответ пользователя: selected b'))
    assert.ok(!decisions.includes('Ответ координатора'))
    controller.close()
  })
void test('an answer to the question from another session is not taken', async () => {
  const { built, controller, last } = await askedRun(true)
  built.subagents.peerReply({
    requestId: last(),
    to: 'stranger',
    status: 'replied',
    message: '',
    structured: { answers: { q1: { values: ['b'] } } }
  })
  await controller.idle()
  assert.equal(controller.snapshot.results.inspection, undefined)
  assert.equal(controller.snapshot.prompts[0]?.reply, undefined)
  assert.ok((await fileOf(built, 'ledger.md')).includes('не привязанный координатор'))
  controller.close()
})
void test('answers out of shape go back three times, then the form alone', async () => {
  const { built, controller, last } = await askedRun(true)
  for (let round = 0; round < 4; round++) {
    built.subagents.peerReply({
      requestId: last(),
      to: 'coordinator',
      status: 'replied',
      message: '',
      structured: { answers: { q1: { values: ['z'] } } }
    })
    await controller.idle()
    if (round < 3) {
      await until(() => callsOf(built, 'peerAsk').length === round + 2)
      await logged(built, `(${last()})`)
    }
  }
  const asks = built.subagents.calls.filter((call) => call.method === 'peerAsk')
  assert.equal(asks.length, 4)
  assert.ok(asks[1].text.includes('Прошлый ответ не прошёл проверку'))
  assert.ok(asks[1].text.includes('$.answers.q1.values: no options z'))
  assert.ok((await fileOf(built, 'ledger.md')).includes('снова не по форме'))
  assert.equal(controller.snapshot.prompts[0]?.reply, undefined)
  controller.close()
})
void test('a coordinator without its session file leaves the questions to the form',
  async () => {
    const { built, controller } = await askedRun(true, true)
    assert.deepEqual(built.subagents.calls.filter((call) => call.method === 'peerAsk'),
      [])
    assert.equal(controller.snapshot.coordinator, undefined)
    controller.close()
  })
void test('a form answered after the coordinator hears that it came first',
  async () => {
    const built = await buildRun()
    const sessionFile = join(built.root, 'coordinator.jsonl')
    await writeFile(sessionFile, '')
    built.state.coordinator = { sessionId: 'coordinator', sessionFile }
    // The fake dialogs do not close on the signal: the form gives its answer after all.
    let release = (): void => undefined
    built.ui.gate = new Promise((resolve) => { release = () => { resolve() } })
    built.ui.script.push('2. Путь Б', 'учесть всё')
    const controller = built.controller({ inspection: asking },
      { questions: coordinatorQuestions })
    controller.start()
    await controller.begin({}, 'inspection')
    await logged(built, SENT)
    await until(() => built.ui.shown.length > 0)
    const ask = built.subagents.calls.find((call) => call.method === 'peerAsk')
    built.subagents.peerReply({
      requestId: ask?.runId ?? '',
      to: 'coordinator',
      status: 'replied',
      message: '',
      structured: { answers: { q1: { values: ['a'] } } }
    })
    await controller.idle()
    release()
    await logged(built,
      `ответ человека на «${TITLE}» не принят: уже отвечено координатором`)
    assert.deepEqual(controller.snapshot.results.inspection, { q1: { values: ['a'] } })
    assert.ok(built.ui.notices
      .includes(`mega-slam: на «${TITLE}» уже отвечено координатором`))
    controller.close()
  })
// A done run whose coordinator got the outcome outcome-1; gone leaves no session file.
async function reportedRun (gone: boolean, settled = false): Promise<BuiltRun> {
  const built = await buildRun({ phase: 'done' })
  const sessionFile = join(built.root, 'coordinator.jsonl')
  if (!gone) await writeFile(sessionFile, '')
  built.state.coordinator = {
    sessionId: 'coordinator',
    sessionFile,
    reported: 'outcome-1',
    ...(settled ? { settled } : {})
  }
  return built
}
function hostOf (built: BuiltRun): ChannelHost {
  return {
    state: built.state,
    ledger: ledgerOf(join(built.runDir, 'ledger.md')),
    rpc: built.subagents,
    save: async () => undefined,
    open: () => true,
    queued: async (work) => { await work() },
    detached: (work) => { void work() },
    replay: () => undefined,
    accept: async () => false,
    act: async () => undefined
  }
}
function cancelsOf (built: BuiltRun): string[] {
  return built.subagents.calls.filter((call) => call.method === 'peerCancel')
    .map((call) => call.id)
}
void test('a coordinator gone after the outcome gets it withdrawn unless answered',
  async () => {
    const hooks = [coordinatorQuestions.reopened, reportOutcome]
    for (const hook of hooks) {
      for (const settled of [false, true]) {
        const built = await reportedRun(true, settled)
        await hook(hostOf(built))
        assert.deepEqual(cancelsOf(built), settled ? [] : ['outcome-1'])
        assert.equal(built.state.coordinator, undefined)
      }
    }
  })
void test('a withdrawal pi-subagents failed goes again on the next check', async () => {
  const built = await reportedRun(true)
  const subagents = built.subagents
  const cancel = subagents.peerCancel
  subagents.peerCancel = async () => {
    subagents.peerCancel = cancel
    throw new RpcError('execution_failed', 'outbox unreadable')
  }
  await coordinatorQuestions.reopened(hostOf(built))
  assert.deepEqual(built.state.withdrawals, ['outcome-1'])
  await coordinatorQuestions.reopened(hostOf(built))
  assert.equal(built.state.withdrawals, undefined)
  assert.deepEqual(cancelsOf(built), ['outcome-1'])
})
void test('an answer to the outcome counts only from the coordinator', async () => {
  for (const to of ['stranger', 'coordinator']) {
    const built = await reportedRun(false)
    await coordinatorQuestions.replied(hostOf(built),
      { requestId: 'outcome-1', to, status: 'replied', message: '' })
    const own = to === 'coordinator'
    assert.equal(built.state.coordinator?.settled, own ? true : undefined)
    assert.equal((await fileOf(built, 'ledger.md'))
      .includes('ответ координатора на итог: replied'), own)
  }
})
// The withdrawals of the saved state at each peerCancel: what a restart before the
// cancel would find.
function savedAtCancel (built: BuiltRun): string[][] {
  const seen: string[][] = []
  const subagents = built.subagents
  const cancel = subagents.peerCancel
  subagents.peerCancel = async (requestId) => {
    seen.push((await loadState(built.runDir)).withdrawals ?? [])
    await cancel(requestId)
  }
  return seen
}
void test('a closed question is saved for withdrawal before pi-subagents cancels it',
  async () => {
    let seen: string[][] = []
    const { controller, last } =
      await askedRun(false, false, (built) => { seen = savedAtCancel(built) })
    assert.deepEqual(seen, [[last()]])
    controller.close()
    const gone = await reportedRun(true)
    const atCancel = savedAtCancel(gone)
    await coordinatorQuestions.reopened(
      { ...hostOf(gone), save: async () => { await saveState(gone.state) } })
    assert.deepEqual(atCancel, [['outcome-1']])
  })
void test('the stage effects of a form answer go while a withdrawal hangs', async () => {
  const built = await buildRun({ setup: validSetup(), worktree: true })
  const sessionFile = join(built.root, 'coordinator.jsonl')
  await writeFile(sessionFile, '')
  built.state.coordinator = { sessionId: 'coordinator', sessionFile }
  const release = holdForm(built)
  built.ui.script.push('2. Путь Б', 'учесть всё')
  const hung = hang()
  const subagents = built.subagents
  const cancel = subagents.peerCancel
  subagents.peerCancel = async (requestId) => {
    await cancel(requestId)
    await hung.gate
  }
  const controller = built.controller({ inspection: asksThenWorks },
    { questions: coordinatorQuestions })
  controller.start()
  try {
    await controller.begin({}, 'inspection')
    await logged(built, SENT)
    release()
    // The withdrawal hangs beside the queue: the effects of the answer do not wait.
    await until(() => subagents.calls.some((call) => call.method === 'peerCancel'))
    await until(() => subagents.calls.some((call) => call.method === 'spawn'))
  } finally {
    release()
    hung.open()
    controller.close()
  }
})
void test('a withdrawal a restart interrupted still goes from the state', async () => {
  const built = await buildRun()
  const sessionFile = join(built.root, 'coordinator.jsonl')
  await writeFile(sessionFile, '')
  built.state.coordinator = { sessionId: 'coordinator', sessionFile }
  built.state.withdrawals = ['ask-9']
  const controller = built.controller({ inspection: asking },
    { questions: coordinatorQuestions })
  await coordinatorQuestions.reopened({
    ...hostOf(built), save: async () => { await saveState(built.state) }
  })
  assert.deepEqual(cancelsOf(built), ['ask-9'])
  assert.equal((await loadState(built.runDir)).withdrawals, undefined)
  controller.close()
})
void test('the form opens while the question to the coordinator hangs', async () => {
  const built = await buildRun()
  const sessionFile = join(built.root, 'coordinator.jsonl')
  await writeFile(sessionFile, '')
  built.state.coordinator = { sessionId: 'coordinator', sessionFile }
  built.ui.gate = new Promise(() => undefined)
  const hung = hang()
  const subagents = built.subagents
  const ask = subagents.peerAsk
  subagents.peerAsk = async (to, text, interview) => {
    const requestId = await ask(to, text, interview)
    await hung.gate
    return requestId
  }
  const controller = built.controller({ inspection: asking },
    { questions: coordinatorQuestions })
  controller.start()
  try {
    // Not awaited: a send inside the work of the question would hold begin back too.
    void controller.begin({}, 'inspection')
    await until(() => built.ui.shown.length > 0)
    await until(() => callsOf(built, 'peerAsk').length > 0)
    assert.equal(callsOf(built, 'peerAsk').length, 1)
    hung.open()
    await until(() => controller.snapshot.prompts[0]?.peer?.requestId !== undefined)
  } finally {
    hung.open()
    controller.close()
  }
})
void test('a coordinator gone before the correction gets no new question', async () => {
  const { built, controller, last } = await askedRun(true)
  const requestId = last()
  await rm(join(built.root, 'coordinator.jsonl'))
  built.subagents.peerReply({
    requestId,
    to: 'coordinator',
    status: 'replied',
    message: '',
    structured: { answers: { q1: { values: ['z'] } } }
  })
  await logged(built, GONE)
  await controller.idle()
  const asks = built.subagents.calls.filter((call) => call.method === 'peerAsk')
  assert.equal(asks.length, 1)
  assert.equal(controller.snapshot.coordinator, undefined)
  assert.equal(controller.snapshot.prompts[0]?.reply, undefined)
  assert.equal(controller.snapshot.prompts[0]?.peer?.requestId, undefined)
  controller.close()
})
// The next call of pi-subagents to the method waits for the gate after it is recorded.
function hangNext (
  built: BuiltRun, method: 'peerAsk' | 'peerCancel', gate: Promise<void>
): void {
  const subagents = built.subagents
  if (method === 'peerAsk') {
    const ask = subagents.peerAsk
    subagents.peerAsk = async (to, text, interview) => {
      subagents.peerAsk = ask
      const requestId = await ask(to, text, interview)
      await gate
      return requestId
    }
    return
  }
  const cancel = subagents.peerCancel
  subagents.peerCancel = async (requestId) => {
    subagents.peerCancel = cancel
    await cancel(requestId)
    await gate
  }
}
async function boundRun (): Promise<BuiltRun> {
  const built = await buildRun({ setup: validSetup(), worktree: true })
  const sessionFile = join(built.root, 'coordinator.jsonl')
  await writeFile(sessionFile, '')
  built.state.coordinator = { sessionId: 'coordinator', sessionFile }
  return built
}
function callsOf (built: BuiltRun, method: string): string[] {
  return built.subagents.calls.filter((call) => call.method === method)
    .map((call) => call.runId ?? call.id)
}
void test('a form answer goes through while its question hangs in peerAsk',
  async () => {
    const built = await boundRun()
    const release = holdForm(built)
    built.ui.script.push('2. Путь Б', 'учесть всё')
    const hung = hang()
    hangNext(built, 'peerAsk', hung.gate)
    const controller = built.controller({ inspection: asksThenWorks },
      { questions: coordinatorQuestions })
    controller.start()
    try {
      void controller.begin({}, 'inspection')
      await until(() => callsOf(built, 'peerAsk').length === 1)
      release()
      await until(() => built.subagents.calls.some((call) => call.method === 'spawn'))
      assert.ok((await fileOf(built, 'decisions.md'))
        .includes('   - Ответ пользователя: selected b'))
      assert.deepEqual(callsOf(built, 'peerCancel'), [])
      hung.open()
      await until(() => callsOf(built, 'peerCancel').length === 1)
      await until(() => controller.snapshot.withdrawals === undefined)
      const requestId = built.subagents.calls
        .find((call) => call.method === 'peerAsk')?.runId
      assert.deepEqual(callsOf(built, 'peerCancel'), [requestId])
      assert.deepEqual(controller.snapshot.prompts, [])
    } finally {
      release()
      hung.open()
      controller.close()
    }
  })
// The first answer of the form asks the next question set.
const asksTwice: Stage = {
  ...asking,
  onHuman: async (ctx, data) => {
    if ((data as { again?: boolean }).again === true) return { kind: 'exit', result: {} }
    await ctx.ask('Вторые вопросы', QUESTIONS, 'again')
    return { kind: 'continue', data: { again: true } }
  }
}
void test('a new form opens while the cancel of the last question hangs', async () => {
  const built = await boundRun()
  const release = holdForm(built)
  built.ui.script.push('2. Путь Б', 'учесть всё')
  const hung = hang()
  hangNext(built, 'peerCancel', hung.gate)
  const controller = built.controller({ inspection: asksTwice },
    { questions: coordinatorQuestions })
  controller.start()
  try {
    void controller.begin({}, 'inspection')
    await logged(built, SENT)
    release()
    await until(() => built.ui.shown.length > QUESTIONS.length)
    await until(() => callsOf(built, 'peerCancel').length > 0)
    assert.equal(callsOf(built, 'peerCancel').length, 1)
    assert.equal(controller.snapshot.prompts[0]?.title, 'Вторые вопросы')
    await until(() => callsOf(built, 'peerAsk').length === 2)
  } finally {
    release()
    hung.open()
    controller.close()
  }
})
void test('an answer of the form while old cancels hang sends no question',
  async () => {
    const built = await boundRun()
    built.state.withdrawals = ['old-1']
    const release = holdForm(built)
    built.ui.script.push('2. Путь Б', 'учесть всё')
    const hung = hang()
    hangNext(built, 'peerCancel', hung.gate)
    const controller = built.controller({ inspection: asking },
      { questions: coordinatorQuestions })
    controller.start()
    try {
      void controller.begin({}, 'inspection')
      // The question waits for the old cancel when the form answers.
      await until(() => callsOf(built, 'peerCancel').length > 0)
      release()
      await until(() => controller.snapshot.results.inspection !== undefined)
      assert.deepEqual(callsOf(built, 'peerCancel'), ['old-1'])
      hung.open()
      await until(() => controller.snapshot.withdrawals === undefined)
      await controller.idle()
      assert.deepEqual(callsOf(built, 'peerAsk'), [])
    } finally {
      release()
      hung.open()
      controller.close()
    }
  })
void test('a correction hanging in peerAsk does not hold the answer of the form',
  async () => {
    const built = await boundRun()
    let release = (): void => undefined
    built.ui.gate = new Promise((resolve) => { release = () => { resolve() } })
    built.ui.script.push('2. Путь Б', 'учесть всё')
    const hung = hang()
    const controller = built.controller({ inspection: asksThenWorks },
      { questions: coordinatorQuestions })
    controller.start()
    try {
      await controller.begin({}, 'inspection')
      await until(() => callsOf(built, 'peerAsk').length === 1)
      hangNext(built, 'peerAsk', hung.gate)
      built.subagents.peerReply({
        requestId: callsOf(built, 'peerAsk')[0],
        to: 'coordinator',
        status: 'replied',
        message: '',
        structured: { answers: { q1: { values: ['z'] } } }
      })
      await until(() => callsOf(built, 'peerAsk').length === 2)
      release()
      await until(() => built.subagents.calls.some((call) => call.method === 'spawn'))
      assert.ok((await fileOf(built, 'decisions.md'))
        .includes('   - Ответ пользователя: selected b'))
      hung.open()
      const retry = callsOf(built, 'peerAsk')[1]
      await until(() => callsOf(built, 'peerCancel').includes(retry))
      await until(() => controller.snapshot.withdrawals === undefined)
    } finally {
      release()
      hung.open()
      controller.close()
    }
  })
const BAD = { answers: { q1: { values: ['z'] } } }
const GOOD = { answers: { q1: { values: ['b'] } } }
interface Hung {
  built: BuiltRun
  controller: RunController
  hung: ReturnType<typeof hang>
  // The request id of the peerAsk that hangs.
  id: string
  // Releases the held form, which then answers.
  release: () => void
}
// A question of the first set ('first') or the retry with corrections ('retry') hangs
// in peerAsk with its request id recorded; the form stays open until release.
async function hungRun (mode: 'first' | 'retry'): Promise<Hung> {
  const built = await boundRun()
  let release = (): void => undefined
  built.ui.gate = new Promise((resolve) => { release = () => { resolve() } })
  built.ui.script.push('2. Путь Б', 'учесть всё')
  const hung = hang()
  const controller = built.controller({ inspection: asking },
    { questions: coordinatorQuestions })
  controller.start()
  if (mode === 'first') {
    hangNext(built, 'peerAsk', hung.gate)
    void controller.begin({}, 'inspection')
    await until(() => callsOf(built, 'peerAsk').length === 1)
    return { built, controller, hung, id: callsOf(built, 'peerAsk')[0], release }
  }
  await controller.begin({}, 'inspection')
  await logged(built, SENT)
  hangNext(built, 'peerAsk', hung.gate)
  built.subagents.peerReply({
    requestId: callsOf(built, 'peerAsk')[0],
    to: 'coordinator',
    status: 'replied',
    message: '',
    structured: BAD
  })
  await until(() => callsOf(built, 'peerAsk').length === 2)
  return { built, controller, hung, id: callsOf(built, 'peerAsk')[1], release }
}
function replyOf (id: string, structured: unknown): Parameters<
BuiltRun['subagents']['peerReply']>[0] {
  return { requestId: id, to: 'coordinator', status: 'replied', message: '', structured }
}
async function decisionsOf (built: BuiltRun): Promise<string> {
  return await fileOf(built, 'decisions.md').catch(() => '')
}
for (const mode of ['first', 'retry'] as const) {
  void test(`${mode}: a right answer before the result of peerAsk beats the form`,
    async () => {
      const { built, controller, hung, id, release } = await hungRun(mode)
      try {
        await until(() => built.ui.shown.length > 0)
        built.subagents.peerReply(replyOf(id, GOOD))
        await controller.idle()
        assert.deepEqual(controller.snapshot.results.inspection, GOOD.answers)
        release()
        await logged(built,
          `ответ человека на «${TITLE}» не принят: уже отвечено координатором`)
        assert.ok(built.ui.notices
          .includes(`mega-slam: на «${TITLE}» уже отвечено координатором`))
        hung.open()
        await logged(built, `(${id})`)
        await controller.idle()
        const decisions = await decisionsOf(built)
        assert.ok(decisions.includes('   - Ответ координатора: selected b'))
        assert.ok(!decisions.includes('Ответ пользователя'))
        assert.ok(!(await fileOf(built, 'ledger.md')).includes('уже закрыт'))
        assert.deepEqual(callsOf(built, 'peerCancel'), [])
        assert.equal(controller.snapshot.withdrawals, undefined)
        assert.deepEqual(controller.snapshot.prompts, [])
      } finally {
        release()
        hung.open()
        controller.close()
      }
    })
  void test(`${mode}: a wrong answer before the result of peerAsk goes back`,
    async () => {
      const { built, controller, hung, id, release } = await hungRun(mode)
      try {
        const before = callsOf(built, 'peerAsk').length
        built.subagents.peerReply(replyOf(id, BAD))
        await until(() => callsOf(built, 'peerAsk').length === before + 1)
        const asks = built.subagents.calls.filter((call) => call.method === 'peerAsk')
        assert.ok(asks.at(-1)?.text.includes('$.answers.q1.values: no options z'))
        const retry = asks.at(-1)?.runId ?? ''
        await logged(built, `(${retry})`)
        hung.open()
        await logged(built, `(${id})`)
        await controller.idle()
        assert.equal(controller.snapshot.prompts[0]?.reply, undefined)
        assert.deepEqual(controller.snapshot.prompts[0]?.peer, {
          requestId: retry, to: 'coordinator', corrections: mode === 'first' ? 1 : 2
        })
        assert.deepEqual(callsOf(built, 'peerCancel'), [])
      } finally {
        release()
        hung.open()
        controller.close()
      }
    })
  void test(`${mode}: another sender before the result of peerAsk is not taken`,
    async () => {
      const { built, controller, hung, id, release } = await hungRun(mode)
      try {
        built.subagents.peerReply({ ...replyOf(id, GOOD), to: 'stranger' })
        await controller.idle()
        hung.open()
        await until(() => controller.snapshot.prompts[0]?.peer?.requestId === id)
        await controller.idle()
        assert.equal(controller.snapshot.prompts[0]?.reply, undefined)
        assert.equal(controller.snapshot.results.inspection, undefined)
      } finally {
        release()
        hung.open()
        controller.close()
      }
    })
  void test(`${mode}: an answer to a question closed meanwhile is not taken`,
    async () => {
      const { built, controller, hung, id, release } = await hungRun(mode)
      try {
        release()
        await until(() => controller.snapshot.results.inspection !== undefined)
        built.subagents.peerReply(replyOf(id, GOOD))
        await controller.idle()
        assert.ok(!(await fileOf(built, 'ledger.md')).includes('уже закрыт'))
        hung.open()
        await until(() => callsOf(built, 'peerCancel').includes(id))
        await logged(built,
          `ответ координатора ${id} не принят: вопрос уже закрыт`)
        const decisions = await fileOf(built, 'decisions.md')
        assert.ok(decisions.includes('   - Ответ пользователя: selected b'))
        assert.ok(!decisions.includes('Ответ координатора'))
        assert.deepEqual(controller.snapshot.prompts, [])
      } finally {
        release()
        hung.open()
        controller.close()
      }
    })
}
void test('an answer with an unknown request id and no send on its way is logged',
  async () => {
    const { built, controller } = await askedRun(true)
    try {
      built.subagents.peerReply(replyOf('nobody', GOOD))
      await logged(built,
        'ответ координатора nobody не принят: вопрос уже закрыт')
      assert.equal(controller.snapshot.prompts[0]?.reply, undefined)
    } finally {
      controller.close()
    }
  })
void test('a session file removed while an old cancel hangs stops the first question',
  async () => {
    const built = await boundRun()
    built.state.withdrawals = ['old-1']
    built.ui.gate = new Promise(() => undefined)
    const hung = hang()
    hangNext(built, 'peerCancel', hung.gate)
    const controller = built.controller({ inspection: asking },
      { questions: coordinatorQuestions })
    controller.start()
    try {
      void controller.begin({}, 'inspection')
      await until(() => callsOf(built, 'peerCancel').includes('old-1'))
      await rm(join(built.root, 'coordinator.jsonl'))
      hung.open()
      await logged(built, GONE)
      await controller.idle()
      assert.equal(controller.snapshot.coordinator, undefined)
      assert.deepEqual(callsOf(built, 'peerAsk'), [])
      assert.equal(controller.snapshot.prompts[0]?.reply, undefined)
    } finally {
      hung.open()
      controller.close()
    }
  })
void test('a session file removed while an old cancel hangs stops the correction',
  async () => {
    const { built, controller, last } = await askedRun(true)
    const hung = hang()
    try {
      ;(controller.snapshot as RunState).withdrawals = ['old-1']
      hangNext(built, 'peerCancel', hung.gate)
      built.subagents.peerReply(replyOf(last(), BAD))
      await until(() => callsOf(built, 'peerCancel').includes('old-1'))
      await rm(join(built.root, 'coordinator.jsonl'))
      hung.open()
      await logged(built, GONE)
      await controller.idle()
      assert.equal(controller.snapshot.coordinator, undefined)
      assert.equal(callsOf(built, 'peerAsk').length, 1)
      assert.equal(controller.snapshot.prompts[0]?.reply, undefined)
    } finally {
      hung.open()
      controller.close()
    }
  })
// The stage asks a second set with the given questions once the first is answered.
function asksNext (questions: Question[]): Stage {
  return {
    ...asking,
    onHuman: async (ctx, data, _tag, answers) => {
      if ((data as { again?: boolean }).again === true) {
        return { kind: 'exit', result: answers }
      }
      await ctx.ask('Вторые вопросы', questions, 'again')
      return { kind: 'continue', data: { again: true } }
    }
  }
}
// Both sets hang in peerAsk: the form has answered the first, the second is open.
async function twoSends (
  questions: Question[]
): Promise<Omit<Hung, 'release'> & { first: string }> {
  const built = await boundRun()
  let release = (): void => undefined
  built.ui.gate = new Promise((resolve) => { release = () => { resolve() } })
  built.ui.script.push('2. Путь Б', 'учесть всё')
  const hung = hang()
  const controller = built.controller({ inspection: asksNext(questions) },
    { questions: coordinatorQuestions })
  controller.start()
  hangNext(built, 'peerAsk', hung.gate)
  void controller.begin({}, 'inspection')
  await until(() => callsOf(built, 'peerAsk').length === 1)
  hangNext(built, 'peerAsk', hung.gate)
  release()
  await until(() => callsOf(built, 'peerAsk').length === 2)
  const [first, id] = callsOf(built, 'peerAsk')
  return { built, controller, hung, id, first }
}
const NEXT: Question = { id: 'r1', question: 'Что дальше?', options: OPTIONS }
const EARLY = [
  ['two sends with the same ids', GOOD, QUESTIONS],
  ['two sends told apart by ids', { answers: { r1: { values: ['a'] } } }, [NEXT]]
] as const
for (const [name, early, second] of EARLY) {
  void test(`an early answer to one of ${name} waits for the result`, async () => {
    const { built, controller, hung, id } = await twoSends([...second])
    try {
      built.subagents.peerReply(replyOf(id, early))
      await controller.idle()
      assert.equal(controller.snapshot.prompts[0]?.reply, undefined)
      assert.equal(controller.snapshot.results.inspection, undefined)
      hung.open()
      await until(() => controller.snapshot.results.inspection !== undefined)
      assert.deepEqual(controller.snapshot.results.inspection, early.answers)
      assert.ok((await decisionsOf(built)).includes('   - Ответ координатора: selected'))
    } finally {
      hung.open()
      controller.close()
    }
  })
}
void test('a late answer of a set still on its way closes no new question', async () => {
  const { built, controller, hung, id, first } =
    await twoSends([...QUESTIONS.slice(0, 1), NEXT])
  try {
    built.subagents.peerReply(replyOf(first, { answers: { r1: { values: ['a'] } } }))
    await controller.idle()
    assert.equal(controller.snapshot.prompts[0]?.reply, undefined)
    assert.equal(controller.snapshot.results.inspection, undefined)
    hung.open()
    await logged(built, `ответ координатора ${first} не принят: вопрос уже закрыт`)
    await controller.idle()
    assert.equal(controller.snapshot.prompts[0]?.reply, undefined)
    assert.equal(controller.snapshot.prompts[0]?.peer?.requestId, id)
    assert.ok(!(await decisionsOf(built)).includes('Ответ координатора'))
  } finally {
    hung.open()
    controller.close()
  }
})
// The first peerAsk reaches the coordinator and times out; then the form answers and the
// second set hangs in peerAsk. rebound binds another coordinator in between.
async function lostSend (
  questions: Question[], rebound = false
): Promise<Omit<Hung, 'release'> & { lost: string }> {
  const built = await boundRun()
  const release = holdForm(built)
  built.ui.script.push('2. Путь Б', 'учесть всё')
  const subagents = built.subagents
  const ask = subagents.peerAsk
  const hung = hang()
  subagents.peerAsk = async (to, text, interview) => {
    subagents.peerAsk = ask
    await ask(to, text, interview)
    throw new RpcError('timeout', 'pi-subagents did not answer peerAsk')
  }
  const controller = built.controller({ inspection: asksNext(questions) },
    { questions: coordinatorQuestions })
  controller.start()
  void controller.begin({}, 'inspection')
  await logged(built, 'вопрос координатору не отправлен')
  if (rebound) {
    const coordinator = (controller.snapshot as RunState).coordinator
    assert.ok(coordinator)
    coordinator.sessionId = 'other'
  }
  hangNext(built, 'peerAsk', hung.gate)
  release()
  await until(() => callsOf(built, 'peerAsk').length === 2)
  const [lost, id] = callsOf(built, 'peerAsk')
  return { built, controller, hung, id, lost }
}
const LATE = [
  ['the same ids', GOOD, QUESTIONS],
  ['no ids', { answers: {} }, QUESTIONS],
  ['an id only the new set has', { answers: { r1: { values: ['a'] } } },
    [...QUESTIONS.slice(0, 1), NEXT]]
] as const
for (const [name, late, second] of LATE) {
  void test(`a late answer with ${name} to a failed send closes no new question`,
    async () => {
      const { built, controller, hung, id, lost } = await lostSend([...second])
      try {
        built.subagents.peerReply(replyOf(lost, late))
        await controller.idle()
        assert.equal(controller.snapshot.prompts[0]?.reply, undefined)
        assert.equal(controller.snapshot.results.inspection, undefined)
        hung.open()
        await logged(built, `ответ координатора ${lost} не принят: вопрос уже закрыт`)
        await controller.idle()
        assert.equal(controller.snapshot.prompts[0]?.reply, undefined)
        assert.equal(controller.snapshot.prompts[0]?.peer?.requestId, id)
        assert.ok(!(await decisionsOf(built)).includes('Ответ координатора'))
      } finally {
        hung.open()
        controller.close()
      }
    })
}
void test('a failed send with other question ids holds the early answer', async () => {
  const { built, controller, hung, id } = await lostSend([NEXT])
  const answers = { r1: { values: ['a'] } }
  try {
    built.subagents.peerReply(replyOf(id, { answers }))
    await controller.idle()
    assert.equal(controller.snapshot.prompts[0]?.reply, undefined)
    assert.equal(controller.snapshot.results.inspection, undefined)
    hung.open()
    await until(() => controller.snapshot.results.inspection !== undefined)
    assert.deepEqual(controller.snapshot.results.inspection, answers)
    assert.ok((await decisionsOf(built)).includes('   - Ответ координатора: selected a'))
  } finally {
    hung.open()
    controller.close()
  }
})
void test('a failed send to another coordinator keeps the early answer', async () => {
  const { built, controller, hung, id } = await lostSend(QUESTIONS, true)
  try {
    built.subagents.peerReply({ ...replyOf(id, GOOD), to: 'other' })
    await controller.idle()
    assert.deepEqual(controller.snapshot.results.inspection, GOOD.answers)
  } finally {
    hung.open()
    controller.close()
  }
})
// A watcher tick that holds the queue of the controller until open: the events after
// hold() wait behind it, as behind a slow tick.
function slowTick (): {
  watcher: Watcher
  hold: () => Promise<void>
  open: () => void
} {
  let gate: Promise<void> | undefined
  let held = false
  let open = (): void => undefined
  return {
    watcher: {
      periodMs: 5,
      tick: async () => {
        if (gate === undefined) return
        held = true
        await gate
      }
    },
    hold: async () => {
      gate = new Promise((resolve) => { open = () => { resolve() } })
      await until(() => held)
    },
    open: () => { open() }
  }
}
// Dialogs the test answers one by one; the signal of a dialog closes it, as in Pi.
interface Dialog { title: string, closed: boolean, answer: (value: string) => void }
function manualForm (built: BuiltRun): Dialog[] {
  const dialogs: Dialog[] = []
  const show = async (
    title: string, _: unknown, options?: { signal?: AbortSignal }
  ): Promise<string | undefined> => await new Promise((resolve) => {
    const dialog: Dialog = { title, closed: false, answer: resolve }
    dialogs.push(dialog)
    options?.signal?.addEventListener('abort', () => {
      dialog.closed = true
      resolve(undefined)
    }, { once: true })
  })
  built.ui.context.ui.select = show
  built.ui.context.ui.input = show
  return dialogs
}
// Answers the two questions of the form whose first dialog has the number from.
async function answerForm (dialogs: Dialog[], from = 0): Promise<void> {
  await until(() => dialogs.length === from + 1)
  dialogs[from].answer('2. Путь Б')
  await until(() => dialogs.length === from + 2)
  dialogs[from + 1].answer('учесть всё')
}
async function pause (ms = 50): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}
const AGENTS: AgentSeed[] = ['scout', 'executor'].map((role) => ({
  role: role as AgentSeed['role'],
  model: WORKER,
  running: { purpose: 'stub', template: { stage: 'watch', name: 'moderator-idle' } }
}))
const WAIT = json({ decision: 'wait', reason: 'ok' })
// A run with two agents at work whose stage asks, bound to a coordinator.
async function workingRun (): Promise<BuiltRun> {
  const built = await buildRun({
    stage: { id: 'inspection', data: {} },
    setup: validSetup(),
    worktree: true,
    agents: AGENTS
  })
  const sessionFile = join(built.root, 'coordinator.jsonl')
  await writeFile(sessionFile, '')
  built.state.coordinator = { sessionId: 'coordinator', sessionFile }
  return built
}
// Holds the work of the controller right after its ledger line with the given text.
function holdLine (controller: RunController, text: string): {
  held: () => boolean
  open: () => void
} {
  const { gate, open } = hang()
  let held = false
  const ledger = controller.ledger as { event: (line: string) => Promise<void> }
  const event = ledger.event
  ledger.event = async (line) => {
    await event(line)
    if (!line.includes(text)) return
    held = true
    await gate
  }
  return { held: () => held, open }
}
// The files a closed controller must leave alone.
async function runFiles (built: BuiltRun): Promise<string[]> {
  return [
    await fileOf(built, 'state.json'),
    await fileOf(built, 'ledger.md'),
    await decisionsOf(built)
  ]
}
// The controller of the reopened run, with the state read from the disk once the closed
// ones have ended, and the replies they left.
async function takenOver (
  built: BuiltRun, stage: Stage = asking
): Promise<{ next: RunController, left: PeerReply[] }> {
  const left = await takeOwnership(built.runDir)
  const next = built.controller({ inspection: stage },
    { questions: coordinatorQuestions }, await loadState(built.runDir))
  next.start()
  return { next, left }
}

async function reopen (
  built: BuiltRun, stage: Stage = asking
): Promise<RunController> {
  return (await takenOver(built, stage)).next
}

// Tells whether the promise is still pending after the events in flight have run.
async function pending (promise: Promise<unknown>): Promise<boolean> {
  let done = false
  void promise.then(() => { done = true }, () => { done = true })
  await pause()
  return !done
}

function count (text: string, part: string): number {
  return text.split(part).length - 1
}
void test('the queue of a closed controller ends its work and hands the reply over',
  async () => {
    const built = await workingRun()
    const dialogs = manualForm(built)
    let ticks = 0
    const counting: Watcher = { periodMs: 5, tick: async () => { ticks++ } }
    const controller = built.controller({ inspection: asking },
      { questions: coordinatorQuestions, watchers: [counting] })
    const line = holdLine(controller, 'ответ принят (stub)')
    controller.start()
    let next: RunController | undefined
    try {
      await controller.begin({}, 'inspection')
      await logged(built, SENT)
      await until(() => dialogs.length === 1)
      built.subagents.complete('seed-1', WAIT)
      await until(line.held)
      const reply = replyOf(callsOf(built, 'peerAsk')[0], GOOD)
      built.subagents.peerReply(reply)
      built.subagents.complete('seed-2', WAIT)
      await pause()
      const counted = ticks
      controller.close()
      assert.equal(dialogs[0].closed, true)
      assert.equal(await decisionsOf(built), '')
      assert.deepEqual(built.ui.notices.filter((text) => text.includes('ответил')), [])
      const reopening = takenOver(built)
      assert.ok(await pending(reopening))
      line.open()
      const taken = await reopening
      next = taken.next
      assert.deepEqual(taken.left, [reply])
      for (const item of taken.left) next.peerReply(item)
      await next.idle()
      assert.equal(count(await decisionsOf(built), 'Ответ координатора: selected b'), 1)
      const files = await runFiles(built)
      await controller.idle()
      await pause()
      assert.equal(ticks, counted)
      assert.deepEqual(await runFiles(built), files)
    } finally {
      line.open()
      controller.close()
      next?.close()
    }
  })

void test('a delivery waiting for rpc.reply ends before the run is taken over',
  async () => {
    const built = await workingRun()
    manualForm(built)
    const hung = hang()
    const answer = built.subagents.reply
    built.subagents.reply = async (runId, replyTo, text) => {
      built.subagents.reply = answer
      await answer(runId, replyTo, text)
      await hung.gate
    }
    const controller = built.controller({ inspection: asking },
      { questions: coordinatorQuestions })
    controller.start()
    let next: RunController | undefined
    try {
      for (const [runId, agent] of [['seed-1', 'scout'], ['seed-2', 'executor']]) {
        built.subagents.ask({
          runId,
          agent,
          replyTo: `contact-${agent}`,
          reason: 'need_decision',
          message: 'что выбрать?'
        })
      }
      await until(() => controller.snapshot.prompts
        .filter((prompt) => prompt.peer?.requestId !== undefined).length === 2)
      const ids = controller.snapshot.prompts
        .map((prompt) => prompt.peer?.requestId ?? '')
      const yes = { answers: { reply: { values: [], custom: 'да' } } }
      built.subagents.peerReply(replyOf(ids[0], yes))
      await until(() => built.subagents.calls.some((call) => call.method === 'reply'))
      built.subagents.peerReply(replyOf(ids[1], yes))
      controller.close()
      const reopening = takenOver(built)
      assert.ok(await pending(reopening))
      hung.open()
      const taken = await reopening
      next = taken.next
      assert.deepEqual(taken.left, [replyOf(ids[1], yes)])
      for (const item of taken.left) next.peerReply(item)
      await next.idle()
      assert.deepEqual((await loadState(built.runDir)).prompts, [])
      assert.equal(count(await decisionsOf(built), 'Ответ координатора: custom'), 2)
      assert.equal(built.subagents.calls
        .filter((call) => call.method === 'reply').length, 2)
    } finally {
      hung.open()
      controller.close()
      next?.close()
    }
  })

void test('an answer waiting for its ledger line writes its decisions once',
  async () => {
    const built = await boundRun()
    const dialogs = manualForm(built)
    const controller = built.controller({ inspection: asking },
      { questions: coordinatorQuestions })
    const line = holdLine(controller, 'ответ координатора:')
    controller.start()
    let next: RunController | undefined
    try {
      await controller.begin({}, 'inspection')
      await logged(built, SENT)
      await until(() => dialogs.length === 1)
      built.subagents.peerReply(replyOf(callsOf(built, 'peerAsk')[0], GOOD))
      await until(line.held)
      controller.close()
      const reopening = reopen(built)
      assert.ok(await pending(reopening))
      line.open()
      next = await reopening
      await next.reconcile()
      await next.idle()
      assert.equal(count(await decisionsOf(built), 'Ответ координатора: selected b'), 1)
      assert.equal(controller.snapshot.paused, undefined)
    } finally {
      line.open()
      controller.close()
      next?.close()
    }
  })

void test('a cancel that returns after the close writes nothing', async () => {
  const built = await boundRun()
  const release = holdForm(built)
  built.ui.script.push('2. Путь Б', 'учесть всё')
  const hung = hang()
  hangNext(built, 'peerCancel', hung.gate)
  const controller = built.controller({ inspection: asksTwice },
    { questions: coordinatorQuestions })
  controller.start()
  try {
    await controller.begin({}, 'inspection')
    await logged(built, SENT)
    release()
    await until(() => callsOf(built, 'peerCancel').length === 1)
    await logged(built, 'вопрос человеку: Вторые вопросы')
    await until(() => callsOf(built, 'peerAsk').length === 2)
    await logged(built, `(${callsOf(built, 'peerAsk')[1]})`)
    await controller.idle()
    await pause(200)
    controller.close()
    const files = await runFiles(built)
    hung.open()
    await pause()
    assert.deepEqual(await runFiles(built), files)
  } finally {
    hung.open()
    controller.close()
  }
})
// The peerAsk of the closed controller returns before the reopened one starts, while its
// result waits for the queue, or after the start, with the answer before or after it.
const HANDOVERS = [
  'returned before the reopening', 'returned behind the queue',
  'answered before the result', 'answered after the result'
] as const
for (const mode of HANDOVERS) {
  void test(`a request on its way at the close, ${mode}, is taken over`, async () => {
    const built = await boundRun()
    manualForm(built)
    const slow = slowTick()
    const hung = hang()
    hangNext(built, 'peerAsk', hung.gate)
    const controller = built.controller({ inspection: asking },
      { questions: coordinatorQuestions, watchers: [slow.watcher] })
    controller.start()
    let next: RunController | undefined
    try {
      await controller.begin({}, 'inspection')
      await until(() => callsOf(built, 'peerAsk').length === 1)
      const [id] = callsOf(built, 'peerAsk')
      if (mode === 'returned behind the queue') {
        await slow.hold()
        hung.open()
        await pause()
      }
      controller.close()
      const files = await runFiles(built)
      if (mode === 'returned before the reopening') {
        hung.open()
        await pause()
        assert.deepEqual(await runFiles(built), files)
      }
      slow.open()
      next = await reopen(built)
      if (mode === 'answered before the result') {
        // The only send on its way: the reply is taken at once.
        built.subagents.peerReply(replyOf(id, GOOD))
        await next.idle()
        assert.deepEqual(next.snapshot.results.inspection, GOOD.answers)
        hung.open()
      } else {
        hung.open()
        await logged(built, `(${id})`)
        built.subagents.peerReply(replyOf(id, GOOD))
      }
      const reopened = next
      await until(() => reopened.snapshot.results.inspection !== undefined)
      assert.deepEqual(reopened.snapshot.results.inspection, GOOD.answers)
      assert.ok(
        (await decisionsOf(built)).includes('   - Ответ координатора: selected b'))
      assert.deepEqual(callsOf(built, 'peerCancel'), [])
    } finally {
      slow.open()
      hung.open()
      controller.close()
      next?.close()
    }
  })
}
void test('a request on its way for a question already closed is withdrawn', async () => {
  const built = await boundRun()
  const release = holdForm(built)
  built.ui.script.push('2. Путь Б', 'учесть всё')
  const seen = stateAtCancel(built)
  const hung = hang()
  hangNext(built, 'peerAsk', hung.gate)
  const controller = built.controller({ inspection: asking },
    { questions: coordinatorQuestions })
  controller.start()
  let next: RunController | undefined
  try {
    await controller.begin({}, 'inspection')
    await until(() => callsOf(built, 'peerAsk').length === 1)
    const [id] = callsOf(built, 'peerAsk')
    release()
    await until(() => controller.snapshot.results.inspection !== undefined)
    await controller.idle()
    controller.close()
    next = await reopen(built)
    hung.open()
    await until(() => callsOf(built, 'peerCancel').includes(id))
    assert.deepEqual(seen[0]?.withdrawals, [id])
    const reopened = next
    await until(() => reopened.snapshot.withdrawals === undefined)
  } finally {
    hung.open()
    controller.close()
    next?.close()
  }
})
void test('an answer held for the result goes over with its send', async () => {
  const built = await boundRun()
  const dialogs = manualForm(built)
  const hung = hang()
  const ask = built.subagents.peerAsk
  let asks = 0
  built.subagents.peerAsk = async (to, text, interview) => {
    const requestId = await ask(to, text, interview)
    asks++
    if (asks === 1) throw new RpcError('timeout', 'no answer of peerAsk')
    await hung.gate
    return requestId
  }
  const controller = built.controller({ inspection: asksTwice },
    { questions: coordinatorQuestions })
  controller.start()
  let next: RunController | undefined
  try {
    await controller.begin({}, 'inspection')
    await logged(built, 'вопрос координатору не отправлен')
    await answerForm(dialogs)
    await until(() => callsOf(built, 'peerAsk').length === 2)
    built.subagents.peerReply(replyOf(callsOf(built, 'peerAsk')[1], GOOD))
    await controller.idle()
    controller.close()
    next = await reopen(built, asksTwice)
    hung.open()
    const reopened = next
    await until(() => reopened.snapshot.results.inspection !== undefined)
    assert.ok((await decisionsOf(built)).includes('   - Ответ координатора: selected b'))
  } finally {
    hung.open()
    controller.close()
    next?.close()
  }
})
for (const mode of ['first', 'failed', 'retry'] as const) {
  // With failed, the send of an earlier set failed past a possible delivery; with retry,
  // the request is the one that asks again with corrections.
  const failed = mode === 'failed'
  const after = failed
    ? ' after a failed send'
    : mode === 'retry' ? ' of the retry with corrections' : ''
  const title = failed ? 'Вторые вопросы' : TITLE
  void test(`an answer to the request id peerAsk returned beats a later form${after}`,
    async () => {
      const built = await boundRun()
      const dialogs = manualForm(built)
      const slow = slowTick()
      const hung = hang()
      const ask = built.subagents.peerAsk
      let asks = 0
      built.subagents.peerAsk = async (to, text, interview) => {
        const requestId = await ask(to, text, interview)
        asks++
        if (failed && asks === 1) throw new RpcError('timeout', 'no answer of peerAsk')
        if (mode !== 'retry' || asks > 1) await hung.gate
        return requestId
      }
      const controller = built.controller(
        { inspection: failed ? asksTwice : asking },
        { questions: coordinatorQuestions, watchers: [slow.watcher] })
      controller.start()
      try {
        void controller.begin({}, 'inspection')
        if (failed) {
          await logged(built, 'вопрос координатору не отправлен')
          await answerForm(dialogs)
        }
        const form = failed ? 2 : 0
        await until(() => dialogs.length === form + 1)
        if (mode === 'retry') {
          await logged(built, SENT)
          built.subagents.peerReply(replyOf(callsOf(built, 'peerAsk')[0],
            { answers: { q1: { values: ['z'] } } }))
        }
        await until(() => callsOf(built, 'peerAsk').length === (mode === 'first' ? 1 : 2))
        const id = callsOf(built, 'peerAsk').at(-1) ?? ''
        // Behind the tick: the reply, the answer of the form, the result of peerAsk.
        await slow.hold()
        built.subagents.peerReply(replyOf(id, GOOD))
        await answerForm(dialogs, form)
        await pause()
        hung.open()
        await pause()
        slow.open()
        await logged(built,
          `ответ человека на «${title}» не принят: уже отвечено координатором`)
        assert.ok(built.ui.notices
          .includes(`mega-slam: на «${title}» уже отвечено координатором`))
        assert.ok((await decisionsOf(built))
          .includes('   - Ответ координатора: selected b'))
      } finally {
        slow.open()
        hung.open()
        controller.close()
      }
    })
}
// What the saved state held at each peerCancel.
function stateAtCancel (built: BuiltRun): RunState[] {
  const seen: RunState[] = []
  const cancel = built.subagents.peerCancel
  built.subagents.peerCancel = async (requestId) => {
    seen.push(await loadState(built.runDir))
    await cancel(requestId)
  }
  return seen
}
// The stage holds its form open; the answer of the executor exits it or stops the scout.
async function droppedBy (stops: boolean): Promise<void> {
  const built = await workingRun()
  const scout = `scout/${WORKER}`
  manualForm(built)
  const seen = stateAtCancel(built)
  const stage: Stage = {
    ...asking,
    onAnswer: async (ctx, data) => {
      if (!stops) return { kind: 'exit', result: {} }
      await ctx.retire(scout)
      return { kind: 'continue', data }
    }
  }
  const controller = built.controller({ inspection: stage },
    { questions: coordinatorQuestions })
  controller.start()
  try {
    await controller.begin({}, 'inspection')
    built.subagents.ask({
      runId: 'seed-1',
      agent: 'scout',
      replyTo: 'contact-1',
      reason: 'need_decision',
      message: 'что выбрать?'
    })
    await until(() => controller.snapshot.prompts
      .filter((prompt) => prompt.peer?.requestId !== undefined).length === 2)
    const ids = controller.snapshot.prompts
      .filter((prompt) => !stops || prompt.target.kind === 'supervisor')
      .map((prompt) => prompt.peer?.requestId ?? '')
    built.subagents.complete('seed-2', WAIT)
    if (stops) {
      await until(() => built.subagents.calls.some((call) => call.method === 'interrupt'))
      built.subagents.complete('seed-1', '', { success: false, interrupted: true })
    }
    await until(() => cancelsOf(built).length === ids.length)
    assert.deepEqual(cancelsOf(built).sort(), ids.sort())
    for (const state of seen.slice(0, 1)) {
      assert.deepEqual(state.withdrawals?.sort(), ids)
      assert.equal(state.prompts.length, stops ? 1 : 0)
    }
    await until(() => controller.snapshot.withdrawals === undefined)
  } finally {
    controller.close()
  }
}
void test('the exit of a stage withdraws its form and the question of a dropped request',
  async () => { await droppedBy(false) })
void test('the stop of an agent withdraws its question', async () => {
  await droppedBy(true)
})
void test('a session file removed while a cancel hangs stops the outcome', async () => {
  const built = await reportedRun(false)
  delete built.state.coordinator?.reported
  built.state.withdrawals = ['old-1']
  const hung = hang()
  hangNext(built, 'peerCancel', hung.gate)
  const reported = reportOutcome(hostOf(built))
  await until(() => cancelsOf(built).length === 1)
  await rm(join(built.root, 'coordinator.jsonl'))
  hung.open()
  await reported
  assert.deepEqual(callsOf(built, 'peerAsk'), [])
  assert.equal(built.state.coordinator, undefined)
  assert.ok((await fileOf(built, 'ledger.md')).includes(GONE))
})
void test('a session file that cannot be checked keeps the coordinator', async () => {
  const built = await reportedRun(false)
  const dir = join(built.root, 'closed')
  await mkdir(dir)
  const sessionFile = join(dir, 'coordinator.jsonl')
  await writeFile(sessionFile, '')
  const coordinator = { sessionId: 'coordinator', sessionFile, reported: 'outcome-1' }
  built.state.coordinator = coordinator
  await chmod(dir, 0)
  try {
    await coordinatorQuestions.reopened(hostOf(built))
  } finally {
    await chmod(dir, 0o700)
  }
  assert.equal(built.state.coordinator, coordinator)
  assert.deepEqual(cancelsOf(built), [])
  const ledger = await fileOf(built, 'ledger.md')
  assert.ok(ledger.includes('не проверен, привязка остаётся: EACCES'), ledger)
})
void test('a failed ledger write still closes the form the coordinator answered',
  async () => {
    const built = await boundRun()
    const dialogs = manualForm(built)
    const controller = built.controller({ inspection: asksTwice },
      { questions: coordinatorQuestions })
    controller.start()
    const ledger = join(built.runDir, 'ledger.md')
    try {
      await controller.begin({}, 'inspection')
      await logged(built, SENT)
      await until(() => dialogs.length === 1)
      // A directory in place of the ledger fails every write of it.
      await rename(ledger, `${ledger}.kept`)
      await mkdir(ledger)
      built.subagents.peerReply(replyOf(callsOf(built, 'peerAsk')[0], GOOD))
      await until(() => controller.snapshot.paused !== undefined)
      await controller.idle()
      assert.equal(dialogs[0].closed, true)
      assert.ok(built.ui.notices.includes(`mega-slam: на «${TITLE}» ответил координатор`))
      await rm(ledger, { recursive: true })
      await rename(`${ledger}.kept`, ledger)
      await controller.resume()
      await until(() => dialogs.length === 2)
      assert.equal(controller.snapshot.prompts[0]?.title, 'Вторые вопросы')
    } finally {
      controller.close()
    }
  })
for (const [name, peer, asks] of [
  ['a question lost with the process goes out on the reopening', undefined, 1],
  ['a correction lost with the process goes out on the reopening',
    { to: 'coordinator', corrections: 1 }, 1],
  ['an expired question stays with the form after the reopening',
    { to: 'coordinator', corrections: 0, over: true }, 0]
] as const) {
  void test(name, async () => {
    const built = await boundRun()
    manualForm(built)
    built.state.phase = 'stage'
    built.state.stage = { id: 'inspection', data: {} }
    built.state.prompts = [{
      id: 'p01',
      title: TITLE,
      file: join(built.runDir, 'questions-01.md'),
      questions: QUESTIONS,
      target: { kind: 'stage', stage: 'inspection', tag: 'tag' },
      ...(peer === undefined ? {} : { peer: { ...peer } })
    }]
    const controller = built.controller({ inspection: asking },
      { questions: coordinatorQuestions })
    controller.start()
    try {
      await controller.reconcile()
      if (asks > 0) await logged(built, SENT)
      await pause()
      await controller.idle()
      assert.equal(callsOf(built, 'peerAsk').length, asks)
    } finally {
      controller.close()
    }
  })
}
// Cyrillic details: one copy of the set fits the 64 KiB of pi-subagents, two do not.
const LARGE: Question[] = Array.from({ length: 10 }, (_, index) => ({
  id: `q${String(index + 1)}`,
  question: 'Что выбрать?',
  options: ['a', 'b', 'c', 'd']
    .map((value) => ({ value, label: value, detail: 'я'.repeat(500) }))
}))
// peerAsk with the size limit of pi-subagents, measured as it writes the request.
function limitAsk (built: BuiltRun, limit: number): void {
  const ask = built.subagents.peerAsk
  built.subagents.peerAsk = async (to, message, interview) => {
    const size = Buffer.byteLength(JSON.stringify({ message, interview }, null, 2))
    if (size > limit) {
      throw new RpcError('invalid_params', 'Peer request is too large.')
    }
    return await ask(to, message, interview)
  }
}
const SETS = [
  ['a set too large twice goes with a short message', LARGE, 64 * 1024, true],
  ['a set too large even once stays in the form', LARGE, 1024, false],
  ['a set within the limit keeps its whole text', QUESTIONS, 64 * 1024, false]
] as const
for (const [name, questions, limit, short] of SETS) {
  void test(name, async () => {
    const built = await boundRun()
    manualForm(built)
    limitAsk(built, limit)
    const controller = built.controller({
      inspection: {
        ...asking,
        enter: async (ctx) => {
          await ctx.ask(TITLE, [...questions], 'tag')
          return { kind: 'continue', data: {} }
        }
      }
    }, { questions: coordinatorQuestions })
    controller.start()
    try {
      await controller.begin({}, 'inspection')
      await logged(built, limit === 1024 ? 'вопрос координатору не отправлен' : SENT)
      const asks = built.subagents.calls.filter((call) => call.method === 'peerAsk')
      if (limit === 1024) {
        assert.deepEqual(asks, [])
        return
      }
      assert.equal(asks.length, 1)
      assert.deepEqual(asks[0].data?.questions, questions)
      assert.ok(asks[0].text.includes('questions-01.md'))
      assert.ok(asks[0].text.includes('{"answers":'))
      assert.equal(asks[0].text.includes('Что выбрать?') ||
        asks[0].text.includes('Какой путь выбрать?'), !short)
    } finally {
      controller.close()
    }
  })
}
// The stage asks the large set.
const asksLarge: Stage = {
  ...asking,
  enter: async (ctx) => {
    await ctx.ask(TITLE, LARGE, 'tag')
    return { kind: 'continue', data: {} }
  }
}
void test('a session file gone at the size refusal stops the short message', async () => {
  const built = await boundRun()
  manualForm(built)
  let asks = 0
  built.subagents.peerAsk = async () => {
    asks++
    await rm(join(built.root, 'coordinator.jsonl'))
    throw new RpcError('invalid_params', 'Peer request is too large.')
  }
  const controller = built.controller({ inspection: asksLarge },
    { questions: coordinatorQuestions })
  controller.start()
  try {
    await controller.begin({}, 'inspection')
    await logged(built, GONE)
    await pause()
    assert.equal(asks, 1)
    assert.equal(controller.snapshot.coordinator, undefined)
  } finally {
    controller.close()
  }
})
void test('the short message of a correction names every problem', async () => {
  const built = await boundRun()
  manualForm(built)
  limitAsk(built, 64 * 1024)
  const controller = built.controller({ inspection: asksLarge },
    { questions: coordinatorQuestions })
  controller.start()
  try {
    await controller.begin({}, 'inspection')
    await logged(built, SENT)
    built.subagents.peerReply(replyOf(callsOf(built, 'peerAsk')[0],
      { answers: { q1: { values: ['z'] }, q99: { values: [] } } }))
    await until(() => callsOf(built, 'peerAsk').length === 2)
    const [, retry] = built.subagents.calls.filter((call) => call.method === 'peerAsk')
    assert.ok(!retry.text.includes('Что выбрать?'))
    assert.ok(retry.text.includes('- $.answers.q1.values: no options z'))
    assert.ok(retry.text.includes('- $.answers.q99: no such question'))
  } finally {
    controller.close()
  }
})

// A coordinator answer whose first matching write is held while the controller closes;
// the reopened one starts, delivers what is left and answers nothing twice.
async function closedDuringWrite (
  name: 'rename' | 'appendFile', match: (args: string[]) => boolean
): Promise<{ built: BuiltRun, next: RunController }> {
  const built = await boundRun()
  manualForm(built)
  const controller = built.controller({ inspection: asking },
    { questions: coordinatorQuestions })
  controller.start()
  let slow: ReturnType<typeof holdFs> | undefined
  try {
    await controller.begin({}, 'inspection')
    await logged(built, SENT)
    await controller.idle()
    slow = holdFs(name, match)
    built.subagents.peerReply(replyOf(callsOf(built, 'peerAsk')[0], GOOD))
    await until(slow.held)
    controller.close()
    const reopening = reopen(built)
    assert.ok(await pending(reopening))
    slow.open()
    const next = await reopening
    await next.reconcile()
    // A reply the closed one left undelivered waits for continue.
    await next.resume()
    await next.idle()
    return { built, next }
  } finally {
    slow?.open()
    slow?.restore()
    controller.close()
  }
}

void test('a state.json rename still going at the close ends before the takeover',
  async () => {
    const { built, next } = await closedDuringWrite('rename',
      (args) => args[1].endsWith('state.json'))
    try {
      const state = await loadState(built.runDir)
      assert.deepEqual(state.prompts, [])
      assert.deepEqual(state.results.inspection, GOOD.answers)
    } finally {
      next.close()
    }
  })

void test('decisions still being appended at the close are written once', async () => {
  const { built, next } = await closedDuringWrite('appendFile',
    (args) => args[0].endsWith('decisions.md'))
  try {
    assert.equal(count(await decisionsOf(built), 'Ответ координатора: selected b'), 1)
  } finally {
    next.close()
  }
})

void test('a ledger line still being appended at the close is written once', async () => {
  const { built, next } = await closedDuringWrite('appendFile',
    (args) => args[1].includes('ответ координатора:'))
  try {
    const ledger = await fileOf(built, 'ledger.md')
    assert.equal(count(ledger, `ответ координатора: ${TITLE}`), 1)
  } finally {
    next.close()
  }
})

void test('a close right after a send is applied applies it once', async () => {
  const built = await boundRun()
  manualForm(built)
  const controller = built.controller({ inspection: asking },
    { questions: coordinatorQuestions })
  const line = holdLine(controller, SENT)
  controller.start()
  let next: RunController | undefined
  try {
    await controller.begin({}, 'inspection')
    await until(line.held)
    controller.close()
    const reopening = reopen(built)
    line.open()
    next = await reopening
    await pause()
    await next.idle()
    assert.equal(count(await fileOf(built, 'ledger.md'), SENT), 1)
    assert.equal(next.snapshot.withdrawals, undefined)
  } finally {
    line.open()
    controller.close()
    next?.close()
  }
})

void test('work hung past the limit leaves the run with one owner', async () => {
  const built = await boundRun()
  manualForm(built)
  const controller = built.controller({ inspection: asking },
    { questions: coordinatorQuestions })
  const line = holdLine(controller, 'ответ координатора:')
  controller.start()
  let next: RunController | undefined
  try {
    await controller.begin({}, 'inspection')
    await logged(built, SENT)
    built.subagents.peerReply(replyOf(callsOf(built, 'peerAsk')[0], GOOD))
    await until(line.held)
    controller.close()
    await assert.rejects(takeOwnership(built.runDir, 50), /не закончил работу/)
    assert.ok((await fileOf(built, 'ledger.md')).includes('не закончил работу'))
    // Still owned by the closed one: a later try waits for it again and succeeds.
    await assert.rejects(takeOwnership(built.runDir, 50), /не закончил работу/)
    line.open()
    next = await reopen(built)
    await next.reconcile()
    await next.idle()
    assert.equal(count(await decisionsOf(built), 'Ответ координатора: selected b'), 1)
  } finally {
    line.open()
    controller.close()
    next?.close()
  }
})

for (const broken of ['hangs', 'fails']) {
  void test(`a refused handover does not wait for a ledger that ${broken}`,
    { timeout: 30_000 }, async () => {
      const built = await boundRun()
      manualForm(built)
      const controller = built.controller({ inspection: asking },
        { questions: coordinatorQuestions })
      const line = holdLine(controller, 'ответ координатора:')
      controller.start()
      let disk: ReturnType<typeof holdFs> | undefined
      try {
        await controller.begin({}, 'inspection')
        await logged(built, SENT)
        built.subagents.peerReply(replyOf(callsOf(built, 'peerAsk')[0], GOOD))
        await until(line.held)
        controller.close()
        disk = holdFs('appendFile', (args) => {
          const refusal = args[1].includes('не закончил работу')
          if (refusal && broken === 'fails') throw new Error('EIO')
          return refusal
        })
        await assert.rejects(takeOwnership(built.runDir, 50), /не закончил работу/)
      } finally {
        disk?.open()
        disk?.restore()
        line.open()
        controller.close()
      }
    })
}

void test('a close takes its open form, and the reopened run shows it once', async () => {
  const built = await boundRun()
  const dialogs = manualForm(built)
  const controller = built.controller({ inspection: asking },
    { questions: coordinatorQuestions })
  controller.start()
  let next: RunController | undefined
  try {
    await controller.begin({}, 'inspection')
    await until(() => dialogs.length === 1)
    controller.close()
    assert.equal(dialogs[0].closed, true)
    next = await reopen(built)
    await next.reconcile()
    await until(() => dialogs.length === 2)
    await pause()
    assert.equal(dialogs.filter((dialog) => !dialog.closed).length, 1)
  } finally {
    controller.close()
    next?.close()
  }
})

for (const reopened of [false, true]) {
  const after = reopened ? ' across a reopening' : ''
  void test(`an answer after the only send failed waits for the form${after}`,
    async () => {
      const built = await boundRun()
      const dialogs = manualForm(built)
      const ask = built.subagents.peerAsk
      built.subagents.peerAsk = async (to, text, interview) => {
        await ask(to, text, interview)
        throw new RpcError('timeout', 'no answer of peerAsk')
      }
      let controller = built.controller({ inspection: asking },
        { questions: coordinatorQuestions })
      controller.start()
      try {
        await controller.begin({}, 'inspection')
        await logged(built, 'вопрос координатору не отправлен')
        await controller.idle()
        const [id] = callsOf(built, 'peerAsk')
        built.subagents.peerReply(replyOf(id, GOOD))
        await logged(built, `ответ координатора ${id} отложен`)
        await controller.idle()
        assert.equal(controller.snapshot.prompts[0]?.reply, undefined)
        assert.ok(!(await fileOf(built, 'ledger.md')).includes('вопрос уже закрыт'))
        let from = 0
        if (reopened) {
          controller.close()
          controller = await reopen(built)
          await controller.reconcile()
          from = 1
        }
        await answerForm(dialogs, from)
        await logged(built,
          `ответ координатора ${id} не принят: вопрос уже закрыт`)
        assert.ok(!(await decisionsOf(built)).includes('Ответ координатора'))
      } finally {
        controller.close()
      }
    })
}

void test('a question added after the close goes out from the next one', async () => {
  const built = await boundRun()
  manualForm(built)
  const controller = built.controller({ inspection: asking },
    { questions: coordinatorQuestions })
  const line = holdLine(controller, 'вопрос человеку')
  controller.start()
  let next: RunController | undefined
  try {
    void controller.begin({}, 'inspection')
    await until(line.held)
    controller.close()
    const reopening = reopen(built)
    line.open()
    next = await reopening
    await logged(built, SENT)
    assert.equal(callsOf(built, 'peerAsk').length, 1)
  } finally {
    line.open()
    controller.close()
    next?.close()
  }
})

void test('a correction the closed controller asks for goes out from the next one',
  async () => {
    const built = await boundRun()
    manualForm(built)
    const controller = built.controller({ inspection: asking },
      { questions: coordinatorQuestions })
    const line = holdLine(controller, 'не по форме')
    controller.start()
    let next: RunController | undefined
    try {
      await controller.begin({}, 'inspection')
      await logged(built, SENT)
      await controller.idle()
      built.subagents.peerReply(replyOf(callsOf(built, 'peerAsk')[0],
        { answers: { q1: { values: ['z'] } } }))
      await until(line.held)
      controller.close()
      const reopening = reopen(built)
      line.open()
      next = await reopening
      await until(() => callsOf(built, 'peerAsk').length === 2)
      const asks = built.subagents.calls.filter((call) => call.method === 'peerAsk')
      assert.ok(asks[1].text.includes('no options z'))
    } finally {
      line.open()
      controller.close()
      next?.close()
    }
  })
