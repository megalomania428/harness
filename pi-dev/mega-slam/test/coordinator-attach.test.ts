import assert from 'node:assert/strict'
import { appendFile, chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { ATTACH_TYPE, attachRequested } from '../src/coordinator/attach.ts'
import type { PeerMessage } from '../src/core/rpc.ts'
import { leaveMessages, takeMessages, type ChannelHost } from '../src/core/run.ts'
import { buildRun, type BuiltRun } from './run-builder.ts'

function requestOf (built: BuiltRun, id: string, parents: string[]): PeerMessage {
  const { runRel, runDir } = built.state
  return {
    requestId: `request-${id}`,
    message: '',
    data: { type: ATTACH_TYPE, version: 1, runRel, runDir },
    sender: { sessionId: id, sessionFile: join(built.root, `${id}.jsonl`), parents }
  }
}

// A session file of the run root with its header; parent: the id of the forked one.
async function session (built: BuiltRun, id: string, parent?: string): Promise<void> {
  const parentSession =
    parent === undefined ? undefined : join(built.root, `${parent}.jsonl`)
  await writeFile(join(built.root, `${id}.jsonl`),
    `${JSON.stringify({ type: 'session', id, parentSession })}\n`)
}

// A run of the coordinator old with a controller that counts the handled requests.
async function attachRun (): Promise<{
  built: BuiltRun
  controller: ReturnType<BuiltRun['controller']>
  ask: (request: PeerMessage) => Promise<string>
  // The works the handling of requests has put into the queue.
  queuedWorks: () => number
}> {
  const built = await buildRun({ phase: 'waiting' })
  await session(built, 'old')
  built.state.coordinator =
    { sessionId: 'old', sessionFile: join(built.root, 'old.jsonl') }
  let handled = 0
  let queued = 0
  const controller = built.controller({}, {
    messages: async (host, item) => {
      const counted: ChannelHost = {
        ...host,
        queued: async (work) => {
          const done = host.queued(work)
          queued++
          await done
        }
      }
      try {
        await attachRequested(counted, item)
      } finally {
        handled++
      }
    }
  })
  // The card of the request, once its handling and what it queued have ended.
  const ask = async (request: PeerMessage): Promise<string> => {
    const before = handled
    built.subagents.deliver(request)
    await until(() => handled > before)
    await controller.idle()
    const cards = built.subagents.calls.filter((call) =>
      call.method === 'peerNote' && call.id === request.sender.sessionId)
    return cards.at(-1)?.text ?? ''
  }
  controller.start()
  await controller.idle()
  return { built, controller, ask, queuedWorks: () => queued }
}

async function until (check: () => boolean): Promise<void> {
  const end = Date.now() + 15_000
  while (!check()) {
    assert.ok(Date.now() < end, 'the condition did not come true in time')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

void test('of two forks that ask at once one is bound and the other is refused',
  async () => {
    const built = await buildRun({ phase: 'waiting' })
    const { subagents } = built
    await session(built, 'old')
    await session(built, 'one', 'old')
    await session(built, 'middle', 'old')
    await session(built, 'two', 'middle')
    built.state.coordinator =
      { sessionId: 'old', sessionFile: join(built.root, 'old.jsonl') }
    const controller = built.controller({}, { messages: attachRequested })
    const notesTo = (id: string): string[] => subagents.calls
      .filter((call) => call.method === 'peerNote' && call.id === id)
      .map((call) => call.text)
    controller.start()
    try {
      subagents.deliver(requestOf(built, 'one', ['old']))
      subagents.deliver(requestOf(built, 'two', ['middle', 'old']))
      await until(() => ['old', 'one', 'two'].every((id) => notesTo(id).length === 1))
      const winner = controller.snapshot.coordinator?.sessionId ?? ''
      assert.ok(['one', 'two'].includes(winner), winner)
      const loser = winner === 'one' ? 'two' : 'one'
      assert.ok(notesTo('old')[0].startsWith('Сессия отвязана от прогона'))
      assert.ok(notesTo(winner)[0].startsWith('Сессия привязана к прогону'))
      assert.ok(notesTo(loser)[0].startsWith('Сессия не привязана к прогону'))
      const refusal = `сессия не потомок координатора ${winner}`
      assert.ok(notesTo(loser)[0].includes(refusal), notesTo(loser)[0])
      const ledger = await readFile(join(built.runDir, 'ledger.md'), 'utf8')
      assert.ok(ledger.includes(`не привязана командой attach: ${refusal}`), ledger)
      subagents.deliver(requestOf(built, winner, ['old']))
      await until(() => notesTo(winner).length === 2)
      assert.ok(notesTo(winner)[1].startsWith('Сессия уже привязана к прогону'))
      assert.equal(notesTo('old').length, 1)
      const cut = requestOf(built, 'three', ['middle'])
      cut.sender.chainBreak = 'limit'
      subagents.deliver(cut)
      await until(() => notesTo('three').length === 1)
      const unproven = `родство с координатором ${winner} не проверено`
      assert.ok(notesTo('three')[0].includes(unproven), notesTo('three')[0])
      assert.equal(controller.snapshot.coordinator?.sessionId, winner)
    } finally {
      controller.close()
    }
  })

void test('a handled request leaves no copy for the next controller', async () => {
  const built = await buildRun({ phase: 'waiting' })
  const request = requestOf(built, 'one', ['old'])
  const handled: string[] = []
  const controller = built.controller({}, {
    messages: async (_host, item) => { handled.push(item.requestId) }
  })
  const copies = (): void => {
    for (let i = 0; i < 2; i++) leaveMessages(built.runDir, [{ ...request }])
  }
  controller.start()
  try {
    copies()
    built.subagents.deliver(request)
    await until(() => handled.length === 1)
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(takeMessages(built.runDir), [])
    copies()
    assert.equal(takeMessages(built.runDir).length, 1)
  } finally {
    controller.close()
  }
})

void test('a fork gets its answer while the disk refuses the run files', async () => {
  const built = await buildRun({ phase: 'waiting' })
  const { subagents } = built
  const sessions = join(built.root, 'locked')
  const ledger = join(built.runDir, 'ledger.md')
  await mkdir(sessions)
  await writeFile(join(sessions, 'old.jsonl'), '')
  await appendFile(ledger, '')
  built.state.coordinator =
    { sessionId: 'old', sessionFile: join(sessions, 'old.jsonl') }
  const controller = built.controller({}, { messages: attachRequested })
  const refused = async (id: string, reason: string): Promise<void> => {
    subagents.deliver(requestOf(built, id, ['old']))
    const card = (): string | undefined => subagents.calls
      .find((call) => call.method === 'peerNote' && call.id === id)?.text
    await until(() => card() !== undefined)
    assert.ok(card()?.startsWith('Сессия не привязана к прогону'), card())
    assert.ok(card()?.includes(reason), card())
    assert.equal(controller.snapshot.coordinator?.sessionId, 'old')
  }
  controller.start()
  await controller.idle()
  try {
    await chmod(ledger, 0o444)
    await chmod(built.runDir, 0o555)
    await refused('one', 'состояние прогона не записано')
    // The file of the coordinator cannot be checked either.
    await chmod(sessions, 0o000)
    await refused('two', 'запрос не обработан')
  } finally {
    await chmod(sessions, 0o755)
    await chmod(built.runDir, 0o755)
    await chmod(ledger, 0o644)
    controller.close()
  }
})

void test('a session detached while its request waits is refused', async () => {
  const { built, controller, ask } = await attachRun()
  const refused = async (
    id: string, parents: string[], reason: string
  ): Promise<void> => {
    const card = await ask(requestOf(built, id, parents))
    assert.ok(card.startsWith('Сессия не привязана к прогону'), card)
    assert.ok(card.includes(reason), card)
    assert.equal(controller.snapshot.coordinator?.sessionId, 'old')
    assert.equal(controller.snapshot.paused, undefined)
  }
  try {
    const stranger = 'сессия не потомок координатора old'
    await session(built, 'one')
    await refused('one', ['old'], stranger)
    await session(built, 'middle')
    await session(built, 'two', 'middle')
    await refused('two', ['middle', 'old'], stranger)
    await session(built, 'gone', 'old')
    await session(built, 'three', 'gone')
    await rm(join(built.root, 'gone.jsonl'))
    await refused('three', ['gone', 'old'],
      'родство с координатором old не проверено, цепочка родителей оборвана: ' +
      'файла предка нет')
    await writeFile(join(built.root, 'four.jsonl'), '')
    await refused('four', ['old'], 'запрос не обработан')
  } finally {
    controller.close()
  }
})

void test('a session detached while the queue is busy is refused', async () => {
  const { built, controller, ask, queuedWorks } = await attachRun()
  // The card of a request that waits in the queue while change runs.
  const askBusy = async (id: string, change: () => Promise<void>): Promise<string> => {
    let release = (): void => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    const busy = controller.coordinate(
      async (host) => { await host.queued(async () => { await gate }) })
    const before = queuedWorks()
    const card = ask(requestOf(built, id, ['old']))
    try {
      await until(() => queuedWorks() > before)
      await change()
    } finally {
      release()
    }
    await busy
    return await card
  }
  try {
    await session(built, 'one', 'old')
    const refused = await askBusy('one', async () => { await session(built, 'one') })
    assert.ok(refused.startsWith('Сессия не привязана к прогону'), refused)
    assert.ok(refused.includes('сессия не потомок координатора old'), refused)
    assert.equal(controller.snapshot.coordinator?.sessionId, 'old')
    assert.equal(controller.snapshot.paused, undefined)
    await session(built, 'two', 'old')
    const bound = await askBusy('two', async () => {})
    assert.ok(bound.startsWith('Сессия привязана к прогону'), bound)
    assert.equal(controller.snapshot.coordinator?.sessionId, 'two')
  } finally {
    controller.close()
  }
})

void test('a session still forked from the coordinator is bound', async () => {
  const { built, controller, ask } = await attachRun()
  const bound = async (id: string, parents: string[]): Promise<void> => {
    const card = await ask(requestOf(built, id, parents))
    assert.ok(card.startsWith('Сессия привязана к прогону'), card)
    assert.equal(controller.snapshot.coordinator?.sessionId, id)
  }
  try {
    await session(built, 'middle', 'old')
    await session(built, 'one', 'middle')
    await bound('one', ['middle', 'old'])
    // A new session has no file yet: the chain of the delivery judges it.
    await bound('two', ['one'])
  } finally {
    controller.close()
  }
})

void test('a ledger the disk refuses does not pause a run over an attach', async () => {
  const { built, controller, ask } = await attachRun()
  const ledger = join(built.runDir, 'ledger.md')
  await appendFile(ledger, '')
  const answered = async (
    id: string, parents: string[], title: string, coordinator: string
  ): Promise<void> => {
    const card = await ask(requestOf(built, id, parents))
    assert.ok(card.startsWith(title), card)
    assert.equal(controller.snapshot.coordinator?.sessionId, coordinator)
  }
  try {
    await chmod(ledger, 0o444)
    await answered('stranger', [], 'Сессия не привязана к прогону', 'old')
    assert.equal(controller.snapshot.paused, undefined)
    await answered('old', [], 'Сессия уже привязана к прогону', 'old')
    assert.equal(controller.snapshot.paused, undefined)
    // A change still reports the refused ledger as the core does.
    await answered('one', ['old'], 'Сессия привязана к прогону', 'one')
  } finally {
    await chmod(ledger, 0o644)
    controller.close()
  }
})
