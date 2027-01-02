// cspell:ignore subagents
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { coordinatorCommand, findSession } from '../src/coordinator/change.ts'
import { reportOutcome } from '../src/coordinator/index.ts'
import { coordinatorQuestions } from '../src/coordinator/questions.ts'
import type { Question } from '../src/core/questions.ts'
import type { PeerReply } from '../src/core/rpc.ts'
import type { ChannelHost, RunController } from '../src/core/run.ts'
import type { Stage } from '../src/core/stage.ts'
import type { RunState } from '../src/core/state.ts'
import { buildRun, type BuildOptions, type BuiltRun } from './run-builder.ts'
import { holdFs, tempDir, withEnv } from './helpers.ts'
const QUESTIONS: Question[] = [{
  id: 'q1',
  question: 'Какой путь выбрать?',
  options: [{ value: 'a', label: 'Путь А' }, { value: 'b', label: 'Путь Б' }]
}]
const asking: Stage = {
  id: 'inspection',
  enter: async (ctx) => {
    await ctx.ask('Вопросы этапа', QUESTIONS, 'tag')
    return { kind: 'continue', data: {} }
  },
  onAnswer: async (_ctx, data) => ({ kind: 'continue', data }),
  onHuman: async (_ctx, _data, _tag, answers) => ({ kind: 'exit', result: answers })
}
const askingTwo: Stage = {
  ...asking,
  enter: async (ctx) => {
    await ctx.ask('Вопросы 1', QUESTIONS, 'one')
    await ctx.ask('Вопросы 2', QUESTIONS, 'two')
    return { kind: 'continue', data: {} }
  },
  onHuman: async (_ctx, data, tag, answers) =>
    tag === 'two' ? { kind: 'exit', result: answers } : { kind: 'continue', data }
}
async function until (check: () => boolean | Promise<boolean>): Promise<void> {
  const end = Date.now() + 15_000
  while (!await check()) {
    assert.ok(Date.now() < end, 'the condition did not come true in time')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}
async function ledgerText (built: BuiltRun): Promise<string> {
  return await readFile(join(built.runDir, 'ledger.md'), 'utf8')
}
async function logged (built: BuiltRun, text: string): Promise<void> {
  await until(async () => (await ledgerText(built)).includes(text))
}
type Method = BuiltRun['subagents']['calls'][number]['method']
function callsOf (built: BuiltRun, method: Method): BuiltRun['subagents']['calls'] {
  return built.subagents.calls.filter((call) => call.method === method)
}
async function sessionFile (dir: string, id: string): Promise<string> {
  const path = join(dir, `2099-01-01T00-00-00-000Z_${id}.jsonl`)
  await mkdir(dir, { recursive: true })
  await writeFile(path, `${JSON.stringify({ type: 'session', version: 3, id })}\n`)
  return path
}
function answerOf (call: BuiltRun['subagents']['calls'][number]): PeerReply {
  return {
    requestId: call.runId ?? '',
    to: call.id,
    status: 'replied',
    message: '',
    structured: { answers: { q1: { values: ['b'] } } }
  }
}
function latch (): { wait: Promise<void>, open: () => void } {
  let open = (): void => undefined
  const wait = new Promise<void>((resolve) => { open = () => { resolve() } })
  return { wait, open }
}
// Puts gates before the work of the commands on the coordinator: entry before a command
// starts, queued before each of its works goes into the queue, both counted from one.
function gateCommands (
  controller: RunController,
  entry: (command: number) => Promise<void> | void,
  queued: (command: number, work: number) => Promise<void> | void
): void {
  const coordinate = controller.coordinate.bind(controller)
  let commands = 0
  controller.coordinate = async <T>(work: (host: ChannelHost) => Promise<T>) => {
    const command = ++commands
    let works = 0
    return await coordinate(async (host) => {
      await entry(command)
      return await work({
        ...host,
        queued: async (change) => {
          await queued(command, ++works)
          await host.queued(change)
        }
      })
    })
  }
}
interface Bound {
  built: BuiltRun
  controller: RunController
  // The command in the regulation session, with the files of old and new at hand.
  command: (argument: string) => Promise<string>
}
// A started run bound to the session old; its form stays open.
async function boundRun (
  options: BuildOptions = {}, stage: Stage = asking
): Promise<Bound> {
  const built = await buildRun(options)
  built.ui.gate = new Promise(() => undefined)
  const dir = join(built.root, 'sessions')
  built.state.coordinator =
    { sessionId: 'old', sessionFile: await sessionFile(dir, 'old') }
  await sessionFile(dir, 'new')
  const controller = built.controller({ inspection: stage },
    { questions: coordinatorQuestions, finished: reportOutcome })
  controller.start()
  return {
    built,
    controller,
    command: async (argument) => await coordinatorCommand(controller, argument, dir)
  }
}
void test('a change withdraws the question, notes the former and asks the new one',
  async () => {
    const { built, controller, command } = await boundRun()
    try {
      await controller.begin({}, 'inspection')
      await logged(built, 'вопрос координатору old:')
      assert.equal(await command('new'),
        `mega-slam: координатор прогона ${built.state.runRel} – new`)
      await logged(built, 'вопрос координатору new:')
      await logged(built, 'запись об отвязке координатору old поставлена в очередь')
      const [first, second] = callsOf(built, 'peerAsk')
      assert.deepEqual(callsOf(built, 'peerCancel').map((call) => call.id), [first.runId])
      const [note] = callsOf(built, 'peerNote')
      assert.equal(note.id, 'old')
      assert.ok(note.text.includes(`Сессия отвязана от прогона ${built.state.runRel}`))
      assert.ok(note.text.includes('новый координатор new'))
      built.subagents.peerReply(answerOf(first))
      await logged(built,
        `ответ координатора ${first.runId ?? ''} не принят: old – не привязанный`)
      assert.equal(controller.snapshot.results.inspection, undefined)
      built.subagents.peerReply(answerOf(second))
      await until(() => controller.snapshot.results.inspection !== undefined)
      assert.equal(await command('new'),
        `mega-slam: сессия new уже привязана к прогону ${built.state.runRel}`)
      assert.equal(callsOf(built, 'peerNote').length, 1)
    } finally {
      controller.close()
    }
  })
void test('off leaves the question to the form alone', async () => {
  const { built, controller, command } = await boundRun()
  try {
    await controller.begin({}, 'inspection')
    await logged(built, 'вопрос координатору old:')
    await command('off')
    await logged(built, 'вопрос координатору отменён')
    await logged(built, 'запись об отвязке координатору old поставлена в очередь')
    await controller.idle()
    assert.equal(controller.snapshot.coordinator, undefined)
    assert.equal(controller.snapshot.prompts.length, 1)
    assert.equal(callsOf(built, 'peerAsk').length, 1)
    assert.ok(callsOf(built, 'peerNote')[0].text.includes('снят командой'))
  } finally {
    controller.close()
  }
})
void test('a question on its way at the change and back is asked anew once', async () => {
  const { built, controller, command } = await boundRun()
  const { subagents } = built
  const ask = subagents.peerAsk
  let release = (): void => undefined
  const gate = new Promise<void>((resolve) => { release = () => { resolve() } })
  subagents.peerAsk = async (...args) => {
    subagents.peerAsk = ask
    const requestId = await ask(...args)
    await gate
    return requestId
  }
  try {
    await controller.begin({}, 'inspection')
    await until(() => callsOf(built, 'peerAsk').length === 1)
    await command('off')
    await command('old')
    await until(() => callsOf(built, 'peerAsk').length === 2)
    const [stale, fresh] = callsOf(built, 'peerAsk')
    await until(() => controller.snapshot.prompts[0]?.peer?.requestId === fresh.runId)
    release()
    await until(() => callsOf(built, 'peerCancel').length === 1)
    assert.deepEqual(callsOf(built, 'peerCancel').map((call) => call.id), [stale.runId])
    assert.equal(controller.snapshot.prompts[0]?.peer?.requestId, fresh.runId)
    assert.equal(callsOf(built, 'peerAsk').length, 2)
  } finally {
    release()
    controller.close()
  }
})
void test('the new coordinator of a done run gets the outcome the former confirmed',
  async () => {
    const { built, controller, command } = await boundRun({ phase: 'done' })
    try {
      Object.assign(built.state.coordinator ?? {}, { reported: 'o-1', settled: true })
      await command('new')
      await logged(built, 'итог отправлен координатору new')
      assert.deepEqual(callsOf(built, 'peerAsk').map((call) => call.id), ['new'])
      assert.deepEqual(callsOf(built, 'peerCancel'), [])
    } finally {
      controller.close()
    }
  })
void test('a change the disk refuses is undone', async () => {
  const { built, controller, command } = await boundRun()
  try {
    await controller.begin({}, 'inspection')
    await logged(built, 'вопрос координатору old:')
    await controller.idle()
    const requestId = controller.snapshot.prompts[0]?.peer?.requestId
    await chmod(built.runDir, 0o555)
    try {
      await assert.rejects(command('new'), /состояние прогона не записано/)
    } finally {
      await chmod(built.runDir, 0o755)
    }
    assert.equal(controller.snapshot.coordinator?.sessionId, 'old')
    assert.equal(controller.snapshot.prompts[0]?.peer?.requestId, requestId)
    assert.equal(controller.snapshot.withdrawals, undefined)
    assert.deepEqual(callsOf(built, 'peerNote'), [])
    assert.deepEqual(callsOf(built, 'peerCancel'), [])
  } finally {
    controller.close()
  }
})
void test('a question waiting for its send goes on once a change is undone', async () => {
  const { built, controller, command } = await boundRun()
  built.state.withdrawals = ['stuck']
  let release = (): void => undefined
  const gate = new Promise<void>((resolve) => { release = () => { resolve() } })
  let cancels = 0
  built.subagents.peerCancel = async () => {
    cancels++
    await gate
    throw new Error('busy')
  }
  let slow: ReturnType<typeof holdFs> | undefined
  try {
    await controller.begin({}, 'inspection')
    await until(() => cancels === 1)
    await controller.idle()
    let written = ''
    slow = holdFs('rename', ([from, to]) => {
      if (!to.endsWith('state.json')) return false
      written = from
      return true
    })
    const refused = assert.rejects(command('new'), /состояние прогона не записано/)
    await until(slow.held)
    release()
    await logged(built, 'вопрос координатору stuck не отменён')
    // The send meets the binding that is not saved yet.
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.deepEqual(callsOf(built, 'peerAsk'), [])
    await rm(written)
    slow.open()
    await refused
    // The refused save paused the run, so the coordinator hears of the stall too.
    await until(() => callsOf(built, 'peerAsk').length === 2)
    await logged(built, 'вопрос координатору old:')
    const asks = callsOf(built, 'peerAsk')
    assert.deepEqual(asks.map((call) => call.id), ['old', 'old'])
    assert.equal(
      asks.filter((call) => call.text.startsWith('mega-slam: вопросы ')).length, 1)
    assert.equal(asks.filter((call) => call.text.includes(' стоит\n')).length, 1)
    assert.equal(await command('old'),
      `mega-slam: сессия old уже привязана к прогону ${built.state.runRel}`)
    await controller.idle()
    // One cancel before each of the two sends, none for the same coordinator.
    assert.equal(cancels, 2, 'no cancel but the one before each send')
  } finally {
    release()
    slow?.open()
    slow?.restore()
    controller.close()
  }
})
void test('a change that overlaps another leaves one send to the last binding',
  async () => {
    const { built, controller, command } = await boundRun()
    await sessionFile(join(built.root, 'sessions'), 'next')
    let entered = false
    gateCommands(controller, () => undefined, (at) => { entered ||= at === 2 })
    const saves: Array<ReturnType<typeof holdFs>> = []
    const holdSave = (): ReturnType<typeof holdFs> => {
      const hold = holdFs('rename', ([, to]) => to.endsWith('state.json'))
      saves.push(hold)
      return hold
    }
    const asksTo = (id: string): BuiltRun['subagents']['calls'] =>
      callsOf(built, 'peerAsk').filter((call) => call.id === id)
    try {
      await controller.begin({}, 'inspection')
      await logged(built, 'вопрос координатору old:')
      await controller.idle()
      const first = holdSave()
      const toNew = command('new')
      await until(first.held)
      const toNext = command('next')
      await until(() => entered)
      const second = holdSave()
      first.open()
      await toNew
      await until(second.held)
      await logged(built, 'вопрос координатору отменён')
      assert.deepEqual(asksTo('next'), [], 'nothing goes to a binding not saved yet')
      second.open()
      await toNext
      await logged(built, 'вопрос координатору next:')
      await controller.idle()
      assert.equal(controller.snapshot.coordinator?.sessionId, 'next')
      assert.equal(asksTo('next').length, 1)
      const passed = asksTo('new')
      assert.ok(passed.length <= 1)
      await until(() => passed.every((ask) =>
        callsOf(built, 'peerCancel').some((call) => call.id === ask.runId)))
    } finally {
      for (const save of saves.reverse()) {
        save.open()
        save.restore()
      }
      controller.close()
    }
  })
void test('a repeat that overlaps a change from a gone coordinator cancels nothing',
  async () => {
    const { built, controller, command } = await boundRun()
    const cancels: string[] = []
    built.subagents.peerCancel = async (requestId) => {
      cancels.push(requestId)
      if (requestId === 'stuck') throw new Error('busy')
    }
    const entered = latch()
    const dropped = latch()
    const cancelled = latch()
    let changes = 0
    try {
      await controller.begin({}, 'inspection')
      await logged(built, 'вопрос координатору old:')
      await controller.idle()
      const asked = callsOf(built, 'peerAsk')[0].runId ?? ''
      await rm(built.state.coordinator?.sessionFile ?? '')
      built.state.withdrawals = ['stuck']
      // Both commands find the coordinator gone; the second change waits for the
      // cancels of the first one.
      gateCommands(controller,
        async (at) => {
          if (at === 2) entered.open()
          await entered.wait
        },
        async (_at, work) => {
          if (work !== 2) return
          if (++changes === 1) return await dropped.wait
          dropped.open()
          await cancelled.wait
        })
      const answers = [command('new'), command('new')]
      await until(() => controller.snapshot.withdrawals?.join() === 'stuck' &&
        cancels.includes(asked))
      await controller.idle()
      cancelled.open()
      const run = built.state.runRel
      assert.deepEqual((await Promise.all(answers)).sort(), [
        `mega-slam: координатор прогона ${run} – new`,
        `mega-slam: сессия new уже привязана к прогону ${run}`
      ])
      assert.deepEqual(cancels.sort(), [asked, 'stuck'].sort())
    } finally {
      entered.open()
      dropped.open()
      cancelled.open()
      controller.close()
    }
  })
void test('a repeat that overlaps a change of a done run retries no cancel', async () => {
  const { built, controller, command } = await boundRun({ phase: 'done' })
  const cancels: string[] = []
  built.subagents.peerCancel = async (requestId) => {
    cancels.push(requestId)
    throw new Error('busy')
  }
  built.state.withdrawals = ['stuck']
  const entered = latch()
  const sent = latch()
  try {
    // Both commands start before the change; the second one runs after the outcome.
    gateCommands(controller,
      async (at) => {
        if (at === 2) entered.open()
        await entered.wait
      },
      async (at) => {
        if (at === 2) await sent.wait
      })
    const answers = [command('new'), command('new')]
    await logged(built, 'итог отправлен координатору new')
    await controller.idle()
    await controller.idle()
    const before = cancels.length
    sent.open()
    const run = built.state.runRel
    assert.deepEqual((await Promise.all(answers)).sort(), [
      `mega-slam: координатор прогона ${run} – new`,
      `mega-slam: сессия new уже привязана к прогону ${run}`
    ])
    await controller.idle()
    assert.equal(cancels.length, before)
    assert.deepEqual(callsOf(built, 'peerAsk').map((call) => call.id), ['new'])
  } finally {
    entered.open()
    sent.open()
    controller.close()
  }
})
void test('off of a gone coordinator fails while the state is not saved', async () => {
  const { built, controller, command } = await boundRun()
  try {
    await controller.begin({}, 'inspection')
    await logged(built, 'вопрос координатору old:')
    await controller.idle()
    const [first] = callsOf(built, 'peerAsk')
    await rm(built.state.coordinator?.sessionFile ?? '')
    await chmod(built.runDir, 0o555)
    try {
      await assert.rejects(command('off'), /состояние прогона не записано/)
      await controller.idle()
      assert.deepEqual(callsOf(built, 'peerCancel'), [])
    } finally {
      await chmod(built.runDir, 0o755)
    }
    await controller.resume()
    await command('new')
    await logged(built, 'вопрос координатору new:')
    await until(() =>
      callsOf(built, 'peerCancel').some((call) => call.id === first.runId))
    built.subagents.peerReply(answerOf(callsOf(built, 'peerAsk')[1]))
    await until(() => controller.snapshot.results.inspection !== undefined)
  } finally {
    controller.close()
  }
})
void test('a refused change cancels nothing beside a question closed meanwhile',
  async () => {
    const { built, controller, command } = await boundRun({}, askingTwo)
    const { subagents } = built
    const form = latch()
    const result = latch()
    built.ui.gate = form.wait
    built.ui.script.push('2. Путь Б')
    const ask = subagents.peerAsk
    subagents.peerAsk = async (to, text, interview) => {
      const requestId = await ask(to, text, interview)
      if (interview.title === 'Вопросы 1') await result.wait
      return requestId
    }
    let changing = false
    gateCommands(controller, () => undefined, () => { changing = true })
    const saves: Array<ReturnType<typeof holdFs>> = []
    let written = ''
    // Closed controllers of earlier tests may still save their runs: only a save of
    // this run that binds the session is held.
    const holdSave = (session: string): ReturnType<typeof holdFs> => {
      const hold = holdFs('rename', ([from, to]) => {
        if (to !== join(built.runDir, 'state.json')) return false
        const saved = JSON.parse(readFileSync(from, 'utf8')) as RunState
        if (saved.coordinator?.sessionId !== session) return false
        written = from
        return true
      })
      saves.push(hold)
      return hold
    }
    const askOf = (title: string): BuiltRun['subagents']['calls'][number] | undefined =>
      callsOf(built, 'peerAsk').find((call) => call.data?.title === title)
    const cancels = (): string[] => callsOf(built, 'peerCancel').map((call) => call.id)
    try {
      await controller.begin({}, 'inspection')
      await until(() => askOf('Вопросы 1') !== undefined &&
        controller.snapshot.prompts[1]?.peer?.requestId !== undefined)
      form.open()
      await until(() => controller.snapshot.prompts.length === 1)
      await controller.idle()
      const closed = askOf('Вопросы 1')?.runId ?? ''
      const open = askOf('Вопросы 2')
      assert.ok(open !== undefined)
      const applied = holdSave('old')
      result.open()
      await until(applied.held)
      const refused = assert.rejects(command('new'), /состояние прогона не записано/)
      await until(() => changing)
      const change = holdSave('new')
      applied.open()
      await until(change.held)
      assert.deepEqual(cancels(), [], 'nothing is cancelled before the save')
      await rm(written)
      change.open()
      await refused
      await until(() => cancels().includes(closed))
      await controller.idle()
      assert.deepEqual(cancels(), [closed])
      assert.equal(controller.snapshot.coordinator?.sessionId, 'old')
      assert.equal(controller.snapshot.prompts[0]?.peer?.requestId, open.runId)
      await controller.resume()
      subagents.peerReply(answerOf(open))
      await until(() => controller.snapshot.results.inspection !== undefined)
    } finally {
      form.open()
      result.open()
      for (const save of saves.reverse()) {
        save.open()
        save.restore()
      }
      controller.close()
    }
  })
void test('a session is found by its full id in every project or by its path',
  async () => {
    const root = await tempDir()
    await withEnv({ PI_CODING_AGENT_DIR: root }, async () => {
      const own = join(root, 'sessions', '--own--')
      const file = await sessionFile(join(root, 'sessions', '--other--'), 'abc')
      const found = { sessionId: 'abc', sessionFile: file }
      assert.deepEqual(await findSession('abc', own), found)
      assert.deepEqual(await findSession(file, own), found)
      await assert.rejects(findSession('bc', own), /не найдена/)
      const plain = join(root, 'plain.jsonl')
      await writeFile(plain, 'text\n')
      await assert.rejects(findSession(plain, own), /не файл сессии Pi/)
      await sessionFile(own, 'abc')
      await assert.rejects(findSession('abc', own), /несколько файлов/)
    })
  })
