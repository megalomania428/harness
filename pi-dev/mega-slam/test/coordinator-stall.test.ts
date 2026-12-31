// cspell:ignore subagents
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { changeCoordinator } from '../src/coordinator/change.ts'
import { coordinatorQuestions } from '../src/coordinator/questions.ts'
import { RpcError, type PeerReply } from '../src/core/rpc.ts'
import { takeOwnership, type RunController } from '../src/core/run.ts'
import { loadState, peerItems, type RunState } from '../src/core/state.ts'
import type { Stage, StageRegistry } from '../src/core/stage.ts'
import { failFs } from './helpers.ts'
import { buildRun, type BuildOptions, type BuiltRun } from './run-builder.ts'
const DEPS = { questions: coordinatorQuestions }
const FAILURE = 'сбой этапа'
// The entry fails until the test mends it: a pause that continue may lift.
function failing (): { stages: StageRegistry, mend: () => void } {
  let broken = true
  const stage: Stage = {
    id: 'inspection',
    enter: async () => {
      if (broken) throw new Error(FAILURE)
      return { kind: 'continue', data: {} }
    },
    onAnswer: async (_ctx, data) => ({ kind: 'continue', data })
  }
  return { stages: { inspection: stage }, mend: () => { broken = false } }
}
// The stage opens one form and exits with its value.
function forming (id: string, tag: string, value: Promise<string>): Stage {
  return {
    id,
    enter: async (ctx) => {
      await ctx.prompt('Форма этапа', tag)
      return { kind: 'continue', data: {} }
    },
    onAnswer: async (_ctx, data) => ({ kind: 'continue', data }),
    form: async () => await value,
    onForm: async (_ctx, data) => ({ kind: 'continue', data })
  }
}
async function boundRun (options?: BuildOptions): Promise<BuiltRun> {
  const built = await buildRun(options)
  const sessionFile = join(built.root, 'coordinator.jsonl')
  await writeFile(sessionFile, '')
  built.state.coordinator = { sessionId: 'coordinator', sessionFile }
  return built
}
async function until (check: () => boolean | Promise<boolean>): Promise<void> {
  const end = Date.now() + 15_000
  while (!await check()) {
    assert.ok(Date.now() < end, 'the condition did not come true in time')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}
async function logged (built: BuiltRun, text: string): Promise<void> {
  await until(async () =>
    (await readFile(join(built.runDir, 'ledger.md'), 'utf8')).includes(text))
}
// Lets the work beside the queue end, so that a question too many would show.
async function quiet (controller: RunController): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 100))
  await controller.idle()
}
type Calls = BuiltRun['subagents']['calls']
const asksOf = (built: BuiltRun): Calls =>
  built.subagents.calls.filter((call) => call.method === 'peerAsk')
const cancelsOf = (built: BuiltRun): string[] =>
  built.subagents.calls.filter((call) => call.method === 'peerCancel')
    .map((call) => call.id)
async function reopen (built: BuiltRun, stages: StageRegistry): Promise<RunController> {
  await takeOwnership(built.runDir)
  const next = built.controller(stages, DEPS, await loadState(built.runDir))
  next.start()
  await next.reconcile()
  return next
}
void test('a pause asks once, also across a reopening, and continue withdraws it',
  async () => {
    const built = await boundRun()
    const { stages, mend } = failing()
    let controller = built.controller(stages, DEPS)
    controller.start()
    try {
      await controller.begin({}, 'inspection')
      await until(() => controller.snapshot.paused?.ask?.peer?.requestId !== undefined)
      const [ask] = asksOf(built)
      assert.equal(ask.id, 'coordinator')
      assert.equal(ask.data?.type, 'mega-slam.stall')
      assert.equal(ask.data?.stall, 'pause')
      assert.ok(ask.text.includes(FAILURE), ask.text)
      controller.close()
      controller = await reopen(built, stages)
      await quiet(controller)
      assert.equal(asksOf(built).length, 1)
      assert.deepEqual(cancelsOf(built), [])
      mend()
      await controller.resume()
      await until(() => cancelsOf(built).length > 0)
      await quiet(controller)
      assert.deepEqual(cancelsOf(built), [ask.runId])
      assert.equal(controller.snapshot.withdrawals, undefined)
      assert.equal(asksOf(built).length, 1)
    } finally {
      controller.close()
    }
  })
void test('a new pause after continue asks anew', async () => {
  const built = await boundRun()
  const { stages } = failing()
  const controller = built.controller(stages, DEPS)
  controller.start()
  try {
    await controller.begin({}, 'inspection')
    await until(() => controller.snapshot.paused?.ask?.peer?.requestId !== undefined)
    await controller.resume()
    await until(() => asksOf(built).length === 2)
    await until(() => cancelsOf(built).length === 1)
    assert.deepEqual(cancelsOf(built), [asksOf(built)[0].runId])
  } finally {
    controller.close()
  }
})
void test('a confirmed pause is neither asked again nor withdrawn', async () => {
  const built = await boundRun()
  const { stages, mend } = failing()
  let controller = built.controller(stages, DEPS)
  controller.start()
  try {
    await controller.begin({}, 'inspection')
    await until(() => controller.snapshot.paused?.ask?.peer?.requestId !== undefined)
    const reply: PeerReply = {
      requestId: asksOf(built)[0].runId ?? '',
      to: 'coordinator',
      status: 'replied',
      message: '',
      structured: { ack: true }
    }
    built.subagents.peerReply(reply)
    await logged(built, `ответ координатора на «пауза: ошибка регламента: ${FAILURE}»`)
    controller.close()
    controller = await reopen(built, stages)
    await quiet(controller)
    mend()
    await controller.resume()
    await quiet(controller)
    assert.equal(asksOf(built).length, 1)
    assert.deepEqual(cancelsOf(built), [])
  } finally {
    controller.close()
  }
})
void test('a pause by a command asks nothing', async () => {
  const built = await boundRun()
  const { stages, mend } = failing()
  mend()
  const controller = built.controller(stages, DEPS)
  controller.start()
  try {
    await controller.begin({}, 'inspection')
    await controller.pause('пауза командой человека')
    await quiet(controller)
    assert.ok(controller.snapshot.paused !== undefined)
    assert.deepEqual(asksOf(built), [])
  } finally {
    controller.close()
  }
})
void test('a form of a stage asks once and its answer withdraws it', async () => {
  const built = await boundRun()
  let give: (value: string) => void = () => undefined
  const value = new Promise<string>((resolve) => { give = resolve })
  const controller = built.controller(
    { inspection: forming('inspection', 'broken', value) }, DEPS)
  controller.start()
  try {
    await controller.begin({}, 'inspection')
    await until(() => controller.snapshot.prompts[0]?.peer?.requestId !== undefined)
    const [ask] = asksOf(built)
    assert.equal(ask.data?.stall, 'form')
    assert.ok(ask.text.includes('«Форма этапа»'), ask.text)
    give('повторить')
    await until(() => cancelsOf(built).length > 0)
    await quiet(controller)
    assert.deepEqual(cancelsOf(built), [ask.runId])
    assert.equal(asksOf(built).length, 1)
  } finally {
    controller.close()
  }
})
void test('the form that confirms the setup asks nothing', async () => {
  const built = await boundRun()
  const controller = built.controller(
    { setup: forming('setup', 'confirm', new Promise(() => undefined)) }, DEPS)
  controller.start()
  try {
    await controller.begin({}, 'setup')
    await quiet(controller)
    assert.equal(controller.snapshot.prompts.length, 1)
    assert.deepEqual(asksOf(built), [])
  } finally {
    controller.close()
  }
})
// The disk refuses the lines that match, as many as times.
function refuseLine (
  controller: RunController, match: (line: string) => boolean, times = 1
): void {
  const ledger = controller.ledger as { event: (line: string) => Promise<void> }
  const event = ledger.event
  let left = times
  ledger.event = async (line) => {
    if (left === 0 || !match(line)) return await event.call(ledger, line)
    left--
    throw new Error('диск отказал')
  }
}
const never = new Promise<string>(() => undefined)
const asking: Stage = {
  id: 'inspection',
  enter: async (ctx) => {
    await ctx.ask('Вопросы этапа', [{ id: 'q1', question: 'Что учесть?' }], 'tag')
    return { kind: 'continue', data: {} }
  },
  onAnswer: async (_ctx, data) => ({ kind: 'continue', data }),
  onHuman: async (_ctx, data) => ({ kind: 'continue', data })
}
void test('a ledger that refuses the line of a prompt does not hide it', async (t) => {
  const cases = [
    { name: 'a form', stage: forming('inspection', 'broken', never) },
    { name: 'a question set', stage: asking }
  ]
  for (const { name, stage } of cases) {
    await t.test(name, async () => {
      const built = await boundRun()
      const controller = built.controller({ inspection: stage }, DEPS)
      const prompts = (): Calls =>
        asksOf(built).filter((call) => call.data?.stall !== 'pause')
      refuseLine(controller, (line) => line.startsWith('вопрос человеку'))
      controller.start()
      try {
        await controller.begin({}, 'inspection')
        await until(() => controller.snapshot.paused?.ask?.peer?.requestId !== undefined)
        await quiet(controller)
        assert.ok(controller.snapshot.paused?.reason.includes('диск отказал'))
        assert.equal(prompts().length, 1)
        assert.equal(asksOf(built).length, 2)
        await controller.resume()
        await until(() => cancelsOf(built).length > 0)
        await quiet(controller)
        assert.equal(controller.snapshot.paused, undefined)
        assert.equal(controller.snapshot.prompts.length, 1)
        assert.equal(prompts().length, 1)
        assert.equal(asksOf(built).length, 2)
      } finally {
        controller.close()
      }
    })
  }
})
// The disk refuses the saves of state.json that match, until the result is called.
function refuseState (match: (state: RunState) => boolean = () => true): () => void {
  return failFs('rename', ([from, to]) => to.endsWith('state.json') &&
    match(JSON.parse(readFileSync(from, 'utf8')) as RunState))
}
const save = async (controller: RunController): Promise<void> => {
  await controller.coordinate(async (host) => { await host.save() })
}
// The entry fails on a disk that refuses the save of the pause.
function failingBlind (): { stages: StageRegistry, restore: () => void } {
  let restore: (() => void) | undefined
  const stage: Stage = {
    id: 'inspection',
    enter: async () => {
      if (restore !== undefined) return { kind: 'continue', data: {} }
      restore = refuseState()
      throw new Error(FAILURE)
    },
    onAnswer: async (_ctx, data) => ({ kind: 'continue', data })
  }
  return { stages: { inspection: stage }, restore: () => { restore?.() } }
}
void test('a pause whose save failed is told by the first save that stores it',
  async () => {
    const built = await boundRun()
    const { stages, restore } = failingBlind()
    const controller = built.controller(stages, DEPS)
    controller.start()
    try {
      await controller.begin({}, 'inspection')
      await quiet(controller)
      assert.ok(controller.snapshot.paused !== undefined)
      assert.deepEqual(asksOf(built), [])
      restore()
      await save(controller)
      await until(() => controller.snapshot.paused?.ask?.peer?.requestId !== undefined)
      await save(controller)
      await quiet(controller)
      assert.equal(asksOf(built).length, 1)
    } finally {
      restore()
      controller.close()
    }
  })
void test('a pause lifted before a save stores it is not told', async () => {
  const built = await boundRun()
  const { stages, restore } = failingBlind()
  const controller = built.controller(stages, DEPS)
  controller.start()
  try {
    await controller.begin({}, 'inspection')
    restore()
    await controller.resume()
    await quiet(controller)
    assert.equal(controller.snapshot.paused, undefined)
    assert.deepEqual(asksOf(built), [])
  } finally {
    restore()
    controller.close()
  }
})
void test('a refused save of a pause by the coordinator tells nothing', async () => {
  const built = await boundRun()
  const { stages, mend } = failing()
  mend()
  const controller = built.controller(stages, DEPS)
  controller.start()
  let restore = (): void => undefined
  try {
    await controller.begin({}, 'inspection')
    restore = refuseState()
    await controller.coordinate(async (host) => {
      await host.act({
        requestId: 'action',
        sessionId: 'coordinator',
        action: { kind: 'pause' },
        admit: () => undefined
      })
    })
    restore()
    await save(controller)
    await quiet(controller)
    assert.equal(controller.snapshot.paused, undefined)
    assert.deepEqual(asksOf(built), [])
  } finally {
    restore()
    controller.close()
  }
})
const promptAsks = (built: BuiltRun): Calls =>
  asksOf(built).filter((call) => call.data?.stall !== 'pause')
void test('a prompt whose save failed is shown and asked once', async (t) => {
  const cases = [
    { name: 'a form', stage: forming('inspection', 'broken', never) },
    { name: 'a question set', stage: asking }
  ]
  for (const { name, stage } of cases) {
    for (const reopened of [false, true]) {
      await t.test(`${name}, reopened: ${String(reopened)}`, async () => {
        const built = await boundRun()
        let controller = built.controller({ inspection: stage }, DEPS)
        let refused = false
        const restore = refuseState((state) => {
          if (refused || state.prompts.length === 0) return false
          refused = true
          return true
        })
        controller.start()
        try {
          await controller.begin({}, 'inspection')
          await until(
            () => controller.snapshot.paused?.ask?.peer?.requestId !== undefined)
          assert.deepEqual(controller.snapshot.prompts, [])
          if (reopened) {
            controller.close()
            controller = await reopen(built, { inspection: stage })
          }
          await controller.resume()
          await until(
            () => controller.snapshot.prompts[0]?.peer?.requestId !== undefined)
          await quiet(controller)
          assert.equal(controller.snapshot.prompts.length, 1)
          assert.equal(promptAsks(built).length, 1)
        } finally {
          restore()
          controller.close()
        }
      })
    }
  }
})
// The disk refuses every save from the moment peerAsk has given its id.
function refuseAfterAsk (built: BuiltRun): () => void {
  const { subagents } = built
  const ask = subagents.peerAsk
  let restore = (): void => undefined
  subagents.peerAsk = async (to, text, interview) => {
    subagents.peerAsk = ask
    const requestId = await ask(to, text, interview)
    restore = refuseState()
    return requestId
  }
  return () => { restore() }
}
void test('a reopening does not repeat a question whose id was not saved', async (t) => {
  let give: (value: string) => void = () => undefined
  const value = new Promise<string>((resolve) => { give = resolve })
  const { stages, mend } = failing()
  const cases = [
    {
      name: 'a form',
      stages: { inspection: forming('inspection', 'broken', value) },
      end: async () => { give('повторить') }
    },
    { name: 'a question set', stages: { inspection: asking }, end: undefined },
    {
      name: 'a pause',
      stages,
      end: async (controller: RunController) => {
        mend()
        await controller.resume()
      }
    }
  ]
  for (const item of cases) {
    await t.test(item.name, async () => {
      const built = await boundRun()
      let answer: () => void = () => undefined
      built.ui.gate = new Promise((resolve) => { answer = () => { resolve() } })
      let controller = built.controller(item.stages, DEPS)
      const restore = refuseAfterAsk(built)
      controller.start()
      try {
        await controller.begin({}, 'inspection')
        await logged(built, 'ошибка регламента: диск отказал')
        controller.close()
        await takeOwnership(built.runDir)
        restore()
        // The closed controller leaves its dialog to the gate: every one gets a text.
        built.ui.script.push('учесть всё', 'учесть всё')
        controller = await reopen(built, item.stages)
        await quiet(controller)
        assert.equal(asksOf(built).length, 1)
        if (item.end === undefined) answer()
        else await item.end(controller)
        await until(() => cancelsOf(built).length > 0)
        await quiet(controller)
        assert.deepEqual(cancelsOf(built), [asksOf(built)[0].runId])
        assert.equal(asksOf(built).length, 1)
      } finally {
        restore()
        controller.close()
      }
    })
  }
})
const replyTo = (
  requestId: string, structured: Record<string, unknown>
): PeerReply =>
  ({ requestId, to: 'coordinator', status: 'replied', message: '', structured })
void test('a reopening does not repeat a question replied to on a refusing disk',
  async (t) => {
    let give: (value: string) => void = () => undefined
    const value = new Promise<string>((resolve) => { give = resolve })
    const { stages, mend } = failing()
    const answerSet = async (_: RunController, form: () => void): Promise<void> => {
      form()
    }
    const cases = [
      {
        name: 'a form',
        stages: { inspection: forming('inspection', 'broken', value) },
        reply: { ack: true },
        asks: 1,
        end: async () => { give('повторить') }
      },
      {
        name: 'a question set',
        stages: { inspection: asking },
        reply: { answers: { q1: { values: [], custom: 'учесть' } } },
        asks: 1,
        end: answerSet
      },
      {
        name: 'a question set replied out of shape',
        stages: { inspection: asking },
        reply: { answers: { q9: { values: [] } } },
        asks: 2,
        end: answerSet
      },
      {
        name: 'a pause',
        stages,
        reply: { ack: true },
        asks: 1,
        end: async (controller: RunController) => {
          mend()
          await controller.resume()
        }
      }
    ]
    for (const item of cases) {
      await t.test(item.name, async () => {
        const built = await boundRun()
        let answer: () => void = () => undefined
        built.ui.gate = new Promise((resolve) => { answer = () => { resolve() } })
        let controller = built.controller(item.stages, DEPS)
        const restore = refuseAfterAsk(built)
        controller.start()
        try {
          await controller.begin({}, 'inspection')
          await logged(built, 'ошибка регламента: диск отказал')
          built.subagents.peerReply(replyTo(asksOf(built)[0].runId ?? '', item.reply))
          await quiet(controller)
          // A later reply must neither give the replied id back nor withdraw it.
          built.subagents.peerReply(replyTo('other', { ack: true }))
          await quiet(controller)
          assert.equal(asksOf(built).length, item.asks)
          assert.deepEqual(cancelsOf(built), [])
          controller.close()
          await takeOwnership(built.runDir)
          restore()
          built.ui.script.push('учесть всё', 'учесть всё')
          controller = await reopen(built, item.stages)
          await quiet(controller)
          assert.equal(asksOf(built).length, item.asks)
          assert.deepEqual(cancelsOf(built), [])
          await item.end(controller, answer)
          // Only the repeat is open: a replied id is never withdrawn.
          const open = item.asks === 1 ? [] : [asksOf(built)[1].runId]
          await until(() => controller.snapshot.paused === undefined &&
            controller.snapshot.prompts.length === 0 &&
            cancelsOf(built).length === open.length)
          await quiet(controller)
          assert.deepEqual(cancelsOf(built), open)
          assert.equal(asksOf(built).length, item.asks)
        } finally {
          restore()
          controller.close()
        }
      })
    }
  })
void test('a reply out of shape to an id not saved brings one repeat', async () => {
  const built = await boundRun()
  built.ui.gate = new Promise(() => undefined)
  const controller = built.controller({ inspection: asking }, DEPS)
  const restore = refuseAfterAsk(built)
  controller.start()
  try {
    await controller.begin({}, 'inspection')
    await logged(built, 'ошибка регламента: диск отказал')
    restore()
    const first = promptAsks(built)[0].runId ?? ''
    built.subagents.peerReply(replyTo(first, { answers: { q9: { values: [] } } }))
    await until(() => promptAsks(built).length === 2)
    built.subagents.peerReply(replyTo('other', { ack: true }))
    await quiet(controller)
    assert.equal(promptAsks(built).length, 2)
    assert.deepEqual(cancelsOf(built), [])
    assert.equal(
      controller.snapshot.prompts[0]?.peer?.requestId, promptAsks(built)[1].runId)
  } finally {
    restore()
    controller.close()
  }
})
const answers = { answers: { q1: { values: [], custom: 'учесть' } } }
const misshaped = { answers: { q9: { values: [] } } }
// The set is closed by the reply to the request, with nothing else asked or withdrawn.
async function acceptsReply (
  built: BuiltRun, controller: RunController, requestId: string
): Promise<void> {
  const asks = asksOf(built).length
  built.subagents.peerReply(replyTo(requestId, answers))
  await until(() => controller.snapshot.prompts.length === 0)
  await quiet(controller)
  assert.equal(asksOf(built).length, asks)
  assert.deepEqual(cancelsOf(built), [])
}
void test('a repeat of a question survives a reopening on a refusing disk', async (t) => {
  for (const repeat of ['on its way', 'sent', 'failed']) {
    await t.test(repeat, async () => {
      const built = await boundRun()
      built.ui.gate = new Promise(() => undefined)
      const stages = { inspection: asking }
      let controller = built.controller(stages, DEPS)
      let open: () => void = () => undefined
      const gate = new Promise<void>((resolve) => { open = () => { resolve() } })
      const restore = refuseAfterAsk(built)
      controller.start()
      try {
        await controller.begin({}, 'inspection')
        await logged(built, 'ошибка регламента: диск отказал')
        const ask = built.subagents.peerAsk
        let repeats = 0
        built.subagents.peerAsk = async (to, text, interview) => {
          if (interview.type !== 'mega-slam.questions' || repeats++ > 0) {
            return await ask(to, text, interview)
          }
          if (repeat === 'failed') throw new RpcError('timeout', 'нет ответа')
          if (repeat === 'on its way') await gate
          return await ask(to, text, interview)
        }
        built.subagents.peerReply(replyTo(asksOf(built)[0].runId ?? '', misshaped))
        await until(() => repeats === 1)
        await quiet(controller)
        controller.close()
        await takeOwnership(built.runDir)
        restore()
        built.ui.script.push('учесть всё', 'учесть всё')
        controller = await reopen(built, stages)
        open()
        await until(() => controller.snapshot.prompts[0]?.peer?.requestId !== undefined)
        await quiet(controller)
        assert.equal(asksOf(built).length, 2)
        assert.deepEqual(cancelsOf(built), [])
        const sent = asksOf(built)[1].runId ?? ''
        assert.equal(controller.snapshot.prompts[0]?.peer?.requestId, sent)
        await acceptsReply(built, controller, sent)
      } finally {
        open()
        restore()
        controller.close()
      }
    })
  }
})
// The first repeat of a question fails; gives the texts of the failed ones.
function failRepeat (built: BuiltRun): string[] {
  const ask = built.subagents.peerAsk
  const failed: string[] = []
  built.subagents.peerAsk = async (to, text, interview) => {
    if (failed.length > 0 || asksOf(built).length === 0) {
      return await ask(to, text, interview)
    }
    failed.push(text)
    throw new RpcError('timeout', 'нет ответа')
  }
  return failed
}
const PROBLEMS = /Прошлый ответ не прошёл проверку:\n- .*q9/
void test('a failed repeat names the same problems after a reopening', async (t) => {
  for (const disk of ['refusing', 'working', 'refusing a change']) {
    await t.test(disk, async () => {
      const built = await boundRun()
      built.ui.gate = new Promise(() => undefined)
      const stages = { inspection: asking }
      let controller = built.controller(stages, DEPS)
      const restore = disk === 'refusing' ? refuseAfterAsk(built) : () => undefined
      controller.start()
      try {
        await controller.begin({}, 'inspection')
        if (disk === 'refusing') await logged(built, 'ошибка регламента: диск отказал')
        else {
          await until(() => controller.snapshot.prompts[0]?.peer?.requestId !== undefined)
        }
        const failed = failRepeat(built)
        built.subagents.peerReply(replyTo(asksOf(built)[0].runId ?? '', misshaped))
        await logged(built, 'вопрос координатору не отправлен')
        if (disk === 'refusing a change') {
          const refused = refuseState()
          await controller.coordinate(async (host) => {
            const sessionFile = join(built.root, 'coordinator.jsonl')
            const next = { sessionId: 'second', sessionFile }
            assert.equal(await changeCoordinator(host, next, 'смена'), 'failed')
          })
          refused()
        }
        controller.close()
        await takeOwnership(built.runDir)
        restore()
        built.ui.script.push('учесть всё', 'учесть всё')
        controller = await reopen(built, stages)
        await until(() => controller.snapshot.prompts[0]?.peer?.requestId !== undefined)
        await quiet(controller)
        assert.deepEqual(
          promptAsks(built).map((call) => call.id), ['coordinator', 'coordinator'])
        assert.equal(asksOf(built).length, 2)
        assert.match(failed[0], PROBLEMS)
        assert.equal(asksOf(built)[1].text, failed[0])
      } finally {
        restore()
        controller.close()
      }
    })
  }
})
void test('a new coordinator gets no problems of the former one', async () => {
  const built = await boundRun()
  built.ui.gate = new Promise(() => undefined)
  const sessionFile = join(built.root, 'second.jsonl')
  await writeFile(sessionFile, '')
  const controller = built.controller({ inspection: asking }, DEPS)
  controller.start()
  try {
    await controller.begin({}, 'inspection')
    await until(() => controller.snapshot.prompts[0]?.peer?.requestId !== undefined)
    const failed = failRepeat(built)
    built.subagents.peerReply(replyTo(asksOf(built)[0].runId ?? '', misshaped))
    await logged(built, 'вопрос координатору не отправлен')
    await controller.coordinate(async (host) => {
      await changeCoordinator(host, { sessionId: 'second', sessionFile }, 'смена')
    })
    await until(() => controller.snapshot.prompts[0]?.peer?.to === 'second')
    await quiet(controller)
    assert.match(failed[0], PROBLEMS)
    assert.deepEqual(asksOf(built).map((call) => call.id), ['coordinator', 'second'])
    assert.doesNotMatch(asksOf(built)[1].text, PROBLEMS)
  } finally {
    controller.close()
  }
})
void test('a reply on a refusing disk is not asked again on a reopening', async (t) => {
  const cases = [
    { name: 'early', reply: { structured: answers }, early: true },
    { name: 'expired', reply: { status: 'expired' } },
    { name: 'closed', reply: { status: 'cancelled' } },
    { name: 'of another session', reply: { to: 'other', structured: answers } }
  ]
  for (const { name, reply, early } of cases) {
    await t.test(name, async () => {
      const built = await boundRun()
      built.ui.gate = new Promise(() => undefined)
      const stages = { inspection: asking }
      let controller = built.controller(stages, DEPS)
      let open: () => void = () => undefined
      const gate = new Promise<void>((resolve) => { open = () => { resolve() } })
      const ask = built.subagents.peerAsk
      let restore = (): void => undefined
      built.subagents.peerAsk = async (to, text, interview) => {
        built.subagents.peerAsk = ask
        const requestId = await ask(to, text, interview)
        restore = refuseState()
        if (early === true) await gate
        return requestId
      }
      controller.start()
      try {
        await controller.begin({}, 'inspection')
        if (early !== true) await logged(built, 'ошибка регламента: диск отказал')
        else await until(() => asksOf(built).length === 1)
        built.subagents.peerReply(
          { ...replyTo(asksOf(built)[0].runId ?? '', {}), ...reply })
        await logged(built, 'ошибка регламента: диск отказал')
        await quiet(controller)
        open()
        await quiet(controller)
        controller.close()
        await takeOwnership(built.runDir)
        restore()
        built.ui.script.push('учесть всё', 'учесть всё')
        controller = await reopen(built, stages)
        await quiet(controller)
        assert.equal(asksOf(built).length, 1)
        assert.deepEqual(cancelsOf(built), [])
        assert.equal(controller.snapshot.prompts[0]?.peer?.over, true)
      } finally {
        open()
        restore()
        controller.close()
      }
    })
  }
})
void test('a new coordinator after a refused save gets the question once', async () => {
  const built = await boundRun()
  built.ui.gate = new Promise(() => undefined)
  const sessionFile = join(built.root, 'second.jsonl')
  await writeFile(sessionFile, '')
  const stages = { inspection: asking }
  let controller = built.controller(stages, DEPS)
  const restore = refuseAfterAsk(built)
  controller.start()
  try {
    await controller.begin({}, 'inspection')
    await logged(built, 'ошибка регламента: диск отказал')
    controller.close()
    await takeOwnership(built.runDir)
    restore()
    built.ui.script.push('учесть всё', 'учесть всё')
    controller = await reopen(built, stages)
    await quiet(controller)
    await controller.coordinate(async (host) => {
      await changeCoordinator(host, { sessionId: 'second', sessionFile }, 'смена')
    })
    await until(() => controller.snapshot.prompts[0]?.peer?.to === 'second' &&
      cancelsOf(built).length > 0)
    await quiet(controller)
    controller.close()
    controller = await reopen(built, stages)
    await quiet(controller)
    assert.deepEqual(asksOf(built).map((call) => call.id), ['coordinator', 'second'])
    assert.deepEqual(cancelsOf(built), [asksOf(built)[0].runId])
  } finally {
    restore()
    controller.close()
  }
})
void test('a refusal of the size whose save failed stops the reopenings', async () => {
  const built = await boundRun()
  let attempts = 0
  built.subagents.peerAsk = async () => {
    attempts++
    throw new RpcError('invalid_params', 'the request is too large')
  }
  const stages = { inspection: asking }
  let controller = built.controller(stages, DEPS)
  const restore = refuseState(
    (state) => peerItems(state).some((item) => item.peer?.over === true))
  controller.start()
  try {
    await controller.begin({}, 'inspection')
    await logged(built, 'ошибка регламента: диск отказал')
    await quiet(controller)
    controller.close()
    await takeOwnership(built.runDir)
    restore()
    for (let n = 0; n < 2; n++) {
      controller.close()
      controller = await reopen(built, stages)
      await quiet(controller)
    }
    assert.equal(attempts, 2)
  } finally {
    restore()
    controller.close()
  }
})
void test('a ledger that fails a cancel of an old question does not hold the new one',
  async (t) => {
    const { stages } = failing()
    const cases = [
      { name: 'a form', stages: { inspection: forming('inspection', 'broken', never) } },
      { name: 'a question set', stages: { inspection: asking } },
      { name: 'a pause', stages }
    ]
    for (const item of cases) {
      await t.test(item.name, async () => {
        const built = await boundRun()
        built.state.withdrawals = ['old']
        const controller = built.controller(item.stages, DEPS)
        refuseLine(controller,
          (line) => line.includes('отмен') && line.includes('old'), 2)
        controller.start()
        try {
          await controller.begin({}, 'inspection')
          await until(() => asksOf(built).length > 0)
          await logged(built, 'ошибка регламента: диск отказал')
          await quiet(controller)
          const own = item.name === 'a pause' ? asksOf(built) : promptAsks(built)
          assert.equal(own.length, 1)
        } finally {
          controller.close()
        }
      })
    }
  })
void test('a question closed before its id is withdrawn although the ledger refuses',
  async () => {
    const built = await boundRun()
    let give: (value: string) => void = () => undefined
    const value = new Promise<string>((resolve) => { give = resolve })
    let open: () => void = () => undefined
    const gate = new Promise<void>((resolve) => { open = () => { resolve() } })
    const ask = built.subagents.peerAsk
    built.subagents.peerAsk = async (to, text, interview) => {
      const requestId = await ask(to, text, interview)
      await gate
      return requestId
    }
    const controller = built.controller(
      { inspection: forming('inspection', 'broken', value) }, DEPS)
    refuseLine(controller, (line) => line.includes('закрыт до отправки'))
    controller.start()
    try {
      await controller.begin({}, 'inspection')
      await until(() => asksOf(built).length === 1)
      // A pause by a command: neither it nor the failure asks, so no later send cancels.
      await controller.pause('пауза командой человека')
      give('повторить')
      await until(() => controller.snapshot.prompts[0]?.reply !== undefined)
      open()
      await until(() => cancelsOf(built).length > 0)
      assert.deepEqual(cancelsOf(built), [asksOf(built)[0].runId])
    } finally {
      open()
      controller.close()
    }
  })
void test('a question closed before its id is withdrawn while an interrupt is held',
  async () => {
    // A working agent: the pause of the failure interrupts it, and that is held.
    const agent = {
      role: 'scout' as const,
      model: 'm',
      running: { purpose: 'work', template: { stage: 'inspection', name: 'scout' } }
    }
    const built = await boundRun({ agents: [agent] })
    let give: (value: string) => void = () => undefined
    const value = new Promise<string>((resolve) => { give = resolve })
    let open: () => void = () => undefined
    const asked = new Promise<void>((resolve) => { open = () => { resolve() } })
    let release: () => void = () => undefined
    const held = new Promise<void>((resolve) => { release = () => { resolve() } })
    let interrupting = false
    let interrupted = false
    const ask = built.subagents.peerAsk
    built.subagents.peerAsk = async (to, text, interview) => {
      const requestId = await ask(to, text, interview)
      if (interview.stall === 'form') await asked
      return requestId
    }
    built.subagents.interrupt = async () => {
      interrupting = true
      await held
      interrupted = true
    }
    const controller = built.controller(
      { inspection: forming('inspection', 'broken', value) }, DEPS)
    refuseLine(controller, (line) => line.includes('закрыт до отправки'))
    controller.start()
    try {
      await controller.begin({}, 'inspection')
      await until(() => asksOf(built).length === 1)
      give('повторить')
      await until(() => controller.snapshot.prompts[0]?.reply !== undefined ||
        controller.snapshot.prompts.length === 0)
      open()
      await until(() => interrupting && cancelsOf(built).length > 0)
      assert.equal(interrupted, false)
      release()
      await until(() => asksOf(built).length === 2)
      await quiet(controller)
      assert.deepEqual(cancelsOf(built), [asksOf(built)[0].runId])
    } finally {
      open()
      release()
      controller.close()
    }
  })
void test('a reopening sends again only what a refusal of the size does not stop',
  async (t) => {
    const cases = [
      { name: 'too large', code: 'invalid_params', first: 2, last: 2 },
      { name: 'a failure for a while', code: 'timeout', first: 1, last: 3 }
    ]
    for (const item of cases) {
      await t.test(item.name, async () => {
        const built = await boundRun()
        let attempts = 0
        built.subagents.peerAsk = async () => {
          attempts++
          throw new RpcError(item.code, 'the request is too large')
        }
        const stages = { inspection: asking }
        let controller = built.controller(stages, DEPS)
        controller.start()
        try {
          await controller.begin({}, 'inspection')
          await logged(built, 'вопрос координатору не отправлен')
          await quiet(controller)
          assert.equal(attempts, item.first)
          for (let n = 0; n < 2; n++) {
            controller.close()
            controller = await reopen(built, stages)
            await quiet(controller)
          }
          assert.equal(attempts, item.last)
        } finally {
          controller.close()
        }
      })
    }
  })
