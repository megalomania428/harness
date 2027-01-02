import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'
import { mock, test } from 'node:test'
import { SessionManager, type ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { ATTACH_TYPE } from '../src/coordinator/attach.ts'
import { REGISTER_EVENT } from '../src/core/agents.ts'
import { NULL_MODEL, NULL_PROVIDER } from '../src/core/models.ts'
import {
  PEER_MESSAGE_EVENT, RPC_REPLY, RPC_REQUEST, SUPERVISOR_EVENT
} from '../src/core/rpc.ts'
import megaSlam, {
  bindSession, boundRunDir, parseCommand, restoreNullModel, RUN_ENTRY, taskText, tell
} from '../src/extension.ts'
import { failFs, holdFs, tempDir, withEnv } from './helpers.ts'
import { loadState, saveState } from '../src/core/state.ts'
import { buildRun, fakeBus, type BuiltRun } from './run-builder.ts'
void test('task.md keeps the argument and an intact copy of the plan', async () => {
  const dir = await tempDir()
  const plan = join(dir, 'plan.md')
  const content = '# План\n\n````md\nx\n````\n'
  await writeFile(plan, content)
  const text = await taskText(plan, plan)
  assert.ok(text.startsWith(`# Задание\n\n${plan}\n`))
  assert.ok(text.includes(createHash('sha256').update(content).digest('hex')))
  assert.ok(text.includes(`\`\`\`\`\`markdown\n${content}\`\`\`\`\`\n`))
  assert.equal(await taskText('просто текст'), '# Задание\n\nпросто текст\n')
})
void test('the last run entry of the session binds it to its run', () => {
  const entries = [
    { type: 'custom', customType: RUN_ENTRY, data: { runDir: '/a' } },
    { type: 'message' },
    { type: 'custom', customType: 'other', data: { runDir: '/x' } },
    { type: 'custom', customType: RUN_ENTRY, data: { runDir: '/b' } }
  ]
  type Context = Parameters<typeof boundRunDir>[0]
  const ctx = { sessionManager: { getEntries: () => entries } }
  assert.equal(boundRunDir(ctx as unknown as Context), '/b')
  const none = { sessionManager: { getEntries: () => [] } }
  assert.equal(boundRunDir(none as unknown as Context), undefined)
})
void test('a task that begins with a subcommand starts a run in a session without one',
  () => {
    const task = 'continue the refinement of the parser'
    assert.deepEqual(parseCommand(task, false), { kind: 'start', task })
    assert.deepEqual(parseCommand(task, true), { kind: 'sub', word: 'continue' })
    assert.deepEqual(parseCommand('status', false), { kind: 'sub', word: 'status' })
    assert.deepEqual(parseCommand('', true), { kind: 'sub', word: 'status' })
    const plan = '/p/plan.md'
    assert.deepEqual(parseCommand(plan, false), { kind: 'start', task: plan })
    const attach = { kind: 'sub', word: 'attach' }
    assert.deepEqual(parseCommand('attach', false), attach)
    assert.deepEqual(parseCommand('attach  owner/repo/run', false), attach)
    assert.deepEqual(parseCommand('attach logs to the report', true), attach)
    const long = 'attach logs to the report'
    assert.deepEqual(parseCommand(long, false), { kind: 'start', task: long })
  })
type SessionModel = Parameters<ExtensionAPI['setModel']>[0]
const NULL = {
  api: 'openai-completions', provider: NULL_PROVIDER, id: NULL_MODEL
} as unknown as SessionModel
void test('a session is bound to its run only once the null model is on', async () => {
  const entries: string[] = []
  const pi = (on: boolean): Pick<ExtensionAPI, 'setModel' | 'appendEntry'> => ({
    setModel: async () => on,
    appendEntry: (customType: string) => { entries.push(customType) }
  })
  const manager = {
    appendMessage: (message: { role: string }) => { entries.push(message.role) }
  }
  await assert.rejects(bindSession(pi(false), manager, NULL, '/r'), /не включилась/)
  assert.deepEqual(entries, [])
  await assert.rejects(bindSession(pi(true), {}, NULL, '/r'), /привязку/)
  assert.deepEqual(entries, [])
  await bindSession(pi(true), manager, NULL, '/r')
  assert.deepEqual(entries, [RUN_ENTRY, 'assistant'])
})
void test('a bound session is saved and reopens bound on the null model', async () => {
  const dir = await tempDir()
  const manager = SessionManager.create(dir, dir)
  const pi: Pick<ExtensionAPI, 'setModel' | 'appendEntry'> = {
    setModel: async (model) => {
      manager.appendModelChange(model.provider, model.id)
      return true
    },
    appendEntry: (customType, data) => { manager.appendCustomEntry(customType, data) }
  }
  await bindSession(pi, manager, NULL, '/runs/r')
  const file = manager.getSessionFile()
  assert.ok(file !== undefined && existsSync(file))
  const reopened = SessionManager.open(file, dir)
  assert.equal(boundRunDir({ sessionManager: reopened }), '/runs/r')
  const context = reopened.buildSessionContext()
  assert.equal(context.messages.length, 1)
  assert.deepEqual(context.model, { provider: NULL_PROVIDER, modelId: NULL_MODEL })
})
void test('without a UI the text of the regulation goes to stderr', () => {
  const written: string[] = []
  const shown: string[] = []
  const write = (line: string): void => { written.push(line) }
  const ui = { notify: (text: string) => { shown.push(text) } }
  type Context = Parameters<typeof tell>[0]
  tell({ hasUI: false, ui } as unknown as Context, 'вопрос', 'info', write)
  tell(undefined, 'ещё', 'warning', write)
  tell({ hasUI: true, ui } as unknown as Context, 'форма', 'info', write)
  assert.deepEqual(written, ['вопрос\n', 'ещё\n'])
  assert.deepEqual(shown, ['форма'])
})
void test('a reopened bound session goes back to the null model', async () => {
  const set: string[] = []
  const pi: Pick<ExtensionAPI, 'setModel'> = {
    setModel: async (model) => {
      set.push(model.provider)
      return true
    }
  }
  type Context = Parameters<typeof restoreNullModel>[1]
  const ctx = (provider: string, known = true): Context => ({
    model: { provider, id: 'm' },
    modelRegistry: { find: () => known ? NULL : undefined }
  }) as unknown as Context
  assert.equal(await restoreNullModel(pi, ctx('real')), true)
  assert.equal(await restoreNullModel(pi, ctx(NULL_PROVIDER)), true)
  assert.equal(await restoreNullModel(pi, ctx('real', false)), false)
  assert.deepEqual(set, [NULL_PROVIDER])
})
void test('a bound session whose run fails to open stays on the null model', async () => {
  type Handler = (event: unknown, ctx: unknown) => unknown
  const handlers = new Map<string, Handler>()
  const set: string[] = []
  const pi = {
    events: { on: () => () => undefined, emit: () => undefined },
    registerProvider: () => undefined,
    registerCommand: () => undefined,
    registerTool: () => undefined,
    getAllTools: () => [{ name: 'ask_user' }],
    on: (name: string, handler: Handler) => { handlers.set(name, handler) },
    setModel: async (model: { provider: string }) => {
      set.push(model.provider)
      return true
    }
  } as unknown as ExtensionAPI
  megaSlam(pi)
  const runDir = join(await tempDir(), 'missing-run')
  const told: string[] = []
  let aborted = 0
  const ctx = {
    hasUI: true,
    ui: { notify: (text: string) => { told.push(text) } },
    model: { provider: 'real', id: 'm' },
    modelRegistry: { find: () => NULL },
    sessionManager: {
      getEntries: () => [{ type: 'custom', customType: RUN_ENTRY, data: { runDir } }],
      getSessionId: () => 's'
    },
    abort: () => { aborted++ }
  }
  await handlers.get('session_start')?.({ reason: 'startup' }, ctx)
  assert.deepEqual(set, [NULL_PROVIDER])
  assert.ok(told.some((text) => text.includes('не открыт')))
  await handlers.get('agent_start')?.({}, ctx)
  assert.equal(aborted, 1)
  assert.deepEqual(await handlers.get('input')?.({}, ctx), { action: 'handled' })
})
// A reopened regulation session with a question to the coordinator, driven by the
// events of Pi alone.
async function reopenedSession (): Promise<{
  built: BuiltRun
  start: () => Promise<void>
  stop: () => void
  reply: () => void
  attach: () => void
  request: (replyTo?: string) => void
  turn: () => void
  select: () => Promise<void>
  foreign: () => Promise<void>
  sibling: () => Promise<void>
  unbound: () => Promise<void>
  told: string[]
}> {
  type Handler = (event: unknown, ctx: unknown) => unknown
  const built = await buildRun({ phase: 'waiting' })
  const sessionFile = join(built.root, 'coordinator.jsonl')
  const header = (id: string, parentSession?: string): string =>
    `${JSON.stringify({ type: 'session', id, parentSession })}\n`
  await writeFile(sessionFile, header('coordinator'))
  const forkFile = join(built.root, 'fork.jsonl')
  await writeFile(forkFile, header('fork', sessionFile))
  built.state.coordinator = { sessionId: 'coordinator', sessionFile }
  built.state.prompts = [{
    id: 'p01',
    title: 'Запрос агента',
    file: join(built.runDir, 'questions-01.md'),
    questions: [{ id: 'reply', question: 'что выбрать?' }],
    target: { kind: 'supervisor', agentKey: 'x', runId: 'r', replyTo: 't' },
    peer: { requestId: 'ask-1', to: 'coordinator', corrections: 0 }
  }]
  await saveState(built.state)
  const handlers = new Map<string, Handler>()
  const events = fakeBus()
  // pi-subagents answers a registration of agents in the event itself.
  events.on(REGISTER_EVENT, (request) => {
    const registration = { dispose: () => undefined }
    ;(request as { result?: unknown }).result = { ok: true, registration }
  })
  const pi = {
    events,
    registerProvider: () => undefined,
    registerCommand: () => undefined,
    registerTool: () => undefined,
    getAllTools: () => [{ name: 'ask_user' }],
    on: (name: string, handler: Handler) => { handlers.set(name, handler) },
    setModel: async () => true,
    appendEntry: () => undefined
  } as unknown as ExtensionAPI
  megaSlam(pi)
  const never = async (): Promise<undefined> => await new Promise(() => undefined)
  const told: string[] = []
  const notify = (text: string): void => { told.push(text) }
  const ctx = {
    hasUI: true,
    ui: { notify, select: never, input: never },
    model: { provider: NULL_PROVIDER, id: NULL_MODEL },
    modelRegistry: { find: () => NULL },
    sessionManager: {
      getEntries: () => [
        { type: 'custom', customType: RUN_ENTRY, data: { runDir: built.runDir } }
      ],
      getSessionId: () => 'session-test'
    }
  }
  return {
    built,
    told,
    start: async () => {
      await handlers.get('session_start')?.({ reason: 'startup' }, ctx)
    },
    stop: () => { void handlers.get('session_shutdown')?.({}, ctx) },
    reply: () => {
      events.emit('subagent:peer-reply', {
        requestId: 'ask-1',
        to: 'coordinator',
        status: 'replied',
        message: '',
        structuredReply: { answers: { reply: { values: [], custom: 'путь Б' } } }
      })
    },
    // A fork of the coordinator asks to bind it; pi-subagents answers every call since.
    attach: () => {
      events.on(RPC_REQUEST, (raw) => {
        const { requestId } = raw as { requestId: string }
        events.emit(`${RPC_REPLY}${requestId}`,
          { success: true, data: { requestId: 'sent' } })
      })
      events.emit(PEER_MESSAGE_EVENT, {
        requestId: 'attach-1',
        kind: 'message',
        message: '',
        data: { type: ATTACH_TYPE, version: 1, runDir: built.runDir },
        sender: {
          sessionId: 'fork',
          sessionFile: forkFile,
          parents: [{ sessionId: 'coordinator' }]
        }
      })
    },
    // The model of the regulation session starts a turn.
    turn: () => { handlers.get('agent_start')?.({}, { ...ctx, abort: () => undefined }) },
    // The human picks a real model in the regulation session.
    select: async () => {
      await handlers.get('model_select')?.({ model: { provider: 'real', id: 'm' } }, ctx)
    },
    request: (replyTo = 't2') => {
      events.emit(SUPERVISOR_EVENT, {
        runId: 'r2',
        replyTo,
        agent: 'scout',
        reason: 'need_decision',
        message: 'какой путь?'
      })
    },
    // A fork of the regulation session opens: it has the run entry and a runtime of its
    // own.
    foreign: async () => {
      const own = new Map<string, Handler>()
      const on = (name: string, handler: Handler): void => { own.set(name, handler) }
      megaSlam({ ...pi, on } as unknown as ExtensionAPI)
      const sessionManager = { ...ctx.sessionManager, getSessionId: () => 'other' }
      await own.get('session_start')?.({ reason: 'fork' }, { ...ctx, sessionManager })
      assert.ok(told.some((text) => text.includes('ведёт другая сессия')))
    },
    // The same runtime opens another session with the run entry, then one without a run.
    sibling: async () => {
      const sessionManager = { ...ctx.sessionManager, getSessionId: () => 'other' }
      await handlers.get('session_start')?.({ reason: 'new' }, { ...ctx, sessionManager })
    },
    unbound: async () => {
      const sessionManager = { ...ctx.sessionManager, getEntries: () => [] }
      await handlers.get('session_start')?.({ reason: 'new' }, { ...ctx, sessionManager })
    }
  }
}
async function taken (built: BuiltRun): Promise<void> {
  const end = Date.now() + 15_000
  while ((await loadState(built.runDir)).prompts.length > 0) {
    assert.ok(Date.now() < end, 'the reply was not taken')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}
void test('a reply before the controller starts is taken once it starts', async () => {
  const session = await reopenedSession()
  try {
    const started = session.start()
    session.reply()
    await started
    await taken(session.built)
  } finally {
    session.stop()
  }
})
void test('a reply a closed session left in its queue goes to the reopened one',
  async () => {
    const session = await reopenedSession()
    try {
      await session.start()
      session.reply()
      session.stop()
      await session.start()
      await taken(session.built)
    } finally {
      session.stop()
    }
  })

void test('a reply between a shutdown and the next start goes to the reopened run',
  async () => {
    const session = await reopenedSession()
    try {
      await session.start()
      session.stop()
      session.reply()
      await session.start()
      await taken(session.built)
    } finally {
      session.stop()
    }
  })
interface Rig {
  specsRepo: string
  // The registered tools and the texts told to the human.
  tools: string[]
  told: string[]
  // The directory of the run the session is bound to, empty without a run.
  runDir: () => string
  // Removes a capability of pi-subagents.
  lack: (capability: string) => void
  start: (task: string) => Promise<void>
  fire: (event: string, content?: object) => Promise<unknown>
}
// A session without a run, driven by the command and the events of Pi; SPECS_REPO is
// relative to the process.
async function startRig (otherTools: string[] = ['ask_user']): Promise<Rig> {
  type Handler = (event: unknown, ctx: unknown) => unknown
  type Run = (args: string, ctx: unknown) => Promise<void>
  const built = await buildRun()
  const { specsRepo } = built.state
  const handlers = new Map<string, Handler>()
  const commands = new Map<string, Run>()
  const tools: string[] = []
  const told: string[] = []
  let runDir = ''
  const events = fakeBus()
  events.on(REGISTER_EVENT, (request) => {
    const registration = { dispose: () => undefined }
    ;(request as { result?: unknown }).result = { ok: true, registration }
  })
  const reply = await built.subagents.ping() as { capabilities: Record<string, unknown> }
  let capabilities = reply.capabilities
  events.on(RPC_REQUEST, (raw) => {
    const { requestId } = raw as { requestId: string }
    events.emit(`${RPC_REPLY}${requestId}`, { success: true, data: { capabilities } })
  })
  megaSlam({
    events,
    registerProvider: () => undefined,
    registerCommand: (name: string, options: { handler: Run }) => {
      commands.set(name, options.handler)
    },
    registerTool: (tool: { name: string }) => { tools.push(tool.name) },
    getAllTools: () => otherTools.map((name) => ({ name })),
    getThinkingLevel: () => 'low',
    on: (name: string, handler: Handler) => { handlers.set(name, handler) },
    setModel: async () => true,
    appendEntry: (_type: string, data: { runDir: string }) => { runDir = data.runDir }
  } as unknown as ExtensionAPI)
  const names = ['relative', '']
  const never = async (): Promise<undefined> => await new Promise(() => undefined)
  const ctx = {
    cwd: built.mainDir,
    hasUI: true,
    ui: {
      notify: (text: string) => { told.push(text) },
      select: never,
      input: async () => names.shift() ?? await never()
    },
    model: { provider: 'fake', id: 'worker' },
    modelRegistry: { find: () => NULL, hasConfiguredAuth: () => true },
    sessionManager: {
      getEntries: () => [],
      getSessionId: () => 'session-start',
      appendMessage: () => undefined
    }
  }
  return {
    specsRepo,
    tools,
    told,
    runDir: () => runDir,
    lack: (capability) => {
      capabilities = { ...reply.capabilities, [capability]: undefined }
    },
    start: async (task) => {
      await withEnv({ SPECS_REPO: relative(process.cwd(), specsRepo) }, async () => {
        await commands.get('mega-slam')?.(task, ctx)
      })
    },
    fire: async (event, content = { reason: 'startup' }) =>
      handlers.get(event)?.(content, ctx)
  }
}
void test('a run started under a relative SPECS_REPO is bound by its full path',
  async () => {
    const rig = await startRig()
    try {
      await rig.start('задача без плана')
      assert.ok(isAbsolute(rig.runDir()), rig.told.join('; '))
      assert.equal((await loadState(rig.runDir())).specsRepo, rig.specsRepo)
    } finally {
      await rig.fire('session_shutdown')
    }
  })
void test('a start writes task.md and ledger.md', async () => {
  const rig = await startRig()
  try {
    await rig.start('задача без плана')
    const task = await readFile(join(rig.runDir(), 'task.md'), 'utf8')
    assert.ok(task.includes('задача без плана'))
    const ledger = await readFile(join(rig.runDir(), 'ledger.md'), 'utf8')
    assert.ok(ledger.startsWith('# mega-slam – задача без плана\n\n- '))
  } finally {
    await rig.fire('session_shutdown')
  }
})
void test('a start is refused without a capability of pi-subagents', async () => {
  const rig = await startRig()
  for (const capability of ['callerOwnedRuns', 'supervisorReply', 'statusActivity',
    'statusTurns', 'peerOpen', 'peerMessages', 'peerAsks', 'peerLifecycle']) {
    rig.lack(capability)
    await rig.start('задача без плана')
    assert.equal(rig.runDir(), '', capability)
    assert.ok(rig.told.pop()?.includes('нужен pi-subagents'), capability)
  }
  await rig.fire('session_shutdown')
})
void test('typed text and an opened session start no run', async () => {
  const rig = await startRig()
  await rig.fire('session_start')
  const typed = { text: 'задача без плана', source: 'interactive' }
  assert.deepEqual(await rig.fire('input', typed), { action: 'continue' })
  assert.equal(rig.runDir(), '')
  assert.deepEqual(rig.told, [])
  await rig.fire('session_shutdown')
})
void test('the own ask_user tool is registered only without another', async () => {
  for (const [others, own] of [[['ask_user'], []], [[], ['ask_user']]]) {
    const rig = await startRig(others)
    await rig.fire('session_start')
    assert.deepEqual(rig.tools.filter((name) => name === 'ask_user'), own)
    await rig.fire('session_shutdown')
  }
})
void test('a refused ledger line of a stray turn is told to the human', async () => {
  const session = await reopenedSession()
  try {
    await session.start()
    const restore = failFs('appendFile', (args) => args[1].includes('ход модели'))
    try {
      // An unhandled rejection fails the test as well.
      session.turn()
      const end = Date.now() + 15_000
      while (!session.told.some((text) => text.includes('строка журнала не записана'))) {
        assert.ok(Date.now() < end, 'the refusal was not told')
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    } finally {
      restore()
    }
  } finally {
    session.stop()
  }
})
void test('a refused ledger line of a picked model does not hide the warning',
  async () => {
    const session = await reopenedSession()
    try {
      await session.start()
      const restore = failFs('appendFile', (args) => args[1].includes('модель сессии'))
      try {
        await session.select()
      } finally {
        restore()
      }
      assert.ok(session.told.some((text) => text.includes('строка журнала не записана')))
      assert.ok(session.told.some((text) => text.includes('только на mega-slam/none')))
    } finally {
      session.stop()
    }
  })
void test('a supervisor request around a close is asked by the reopened run',
  async () => {
    // Before the close it waits in the queue, after it no controller listens.
    for (const queued of [true, false]) {
      const session = await reopenedSession()
      try {
        await session.start()
        if (queued) session.request()
        session.stop()
        if (!queued) session.request()
        await session.start()
        const end = Date.now() + 15_000
        const asked = async (): Promise<number> =>
          (await loadState(session.built.runDir)).prompts.filter(({ target }) =>
            target.kind === 'supervisor' && target.replyTo === 't2').length
        while (await asked() === 0) {
          assert.ok(Date.now() < end, 'the request was not asked')
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
        assert.equal(await asked(), 1)
      } finally {
        session.stop()
      }
    }
  })
// pi-subagents emits an unanswered request again to the instance that reopens the run;
// the closed one may have saved its question or only left the request.
void test('a supervisor request emitted again after a reopening is asked once',
  async () => {
    for (const saved of [true, false]) {
      const session = await reopenedSession()
      const asked = async (): Promise<string[]> =>
        (await loadState(session.built.runDir)).prompts.flatMap(({ target }) =>
          target.kind === 'supervisor' && target.replyTo !== 't' ? [target.replyTo] : [])
      const wait = async (replyTo: string): Promise<void> => {
        const end = Date.now() + 15_000
        while (!(await asked()).includes(replyTo)) {
          assert.ok(Date.now() < end, 'the request was not asked')
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
      }
      try {
        await session.start()
        session.request()
        if (saved) await wait('t2')
        session.stop()
        await session.start()
        session.request()
        // Asked after the repeat, so the queue has passed it once this one is saved.
        session.request('marker')
        await wait('marker')
        assert.deepEqual(await asked(), ['t2', 'marker'])
      } finally {
        session.stop()
      }
    }
  })

void test('a refused ledger line does not keep the opened run unreconciled', async () => {
  const session = await reopenedSession()
  const { built } = session
  // Only the reconciliation tells an unanswered request of an older process.
  built.state.agents['scout/x'] = {
    key: 'scout/x',
    role: 'scout',
    model: 'x',
    runIds: [],
    notes: [],
    pending: {
      operationId: 'op',
      stage: 'inspection',
      purpose: 'stub',
      answer: { stage: 'watch', name: 'moderator-idle' },
      assignmentPath: join(built.runDir, 'assignment.md'),
      sentAt: new Date().toISOString(),
      corrections: 0,
      failures: 0
    }
  }
  await saveState(built.state)
  const restore = failFs('appendFile', (args) =>
    args[1].includes('сессия регламента открыта'))
  try {
    await session.start()
    assert.ok(session.told.some((text) => text.includes('строка журнала не записана')))
    const end = Date.now() + 15_000
    while ((await loadState(built.runDir)).paused === undefined) {
      assert.ok(Date.now() < end, 'the run was not reconciled')
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  } finally {
    restore()
    session.stop()
  }
})
async function forkBound (built: BuiltRun): Promise<void> {
  const end = Date.now() + 15_000
  while ((await loadState(built.runDir)).coordinator?.sessionId !== 'fork') {
    assert.ok(Date.now() < end, 'the fork was not bound')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

void test('an attach request before the controller starts is taken once it starts',
  async () => {
    const session = await reopenedSession()
    try {
      const started = session.start()
      session.attach()
      await started
      await forkBound(session.built)
    } finally {
      session.stop()
    }
  })

void test('an attach request a close cut short goes to the next opening', async () => {
  const session = await reopenedSession()
  try {
    await session.start()
    session.attach()
    session.stop()
    await session.foreign()
    await session.start()
    await forkBound(session.built)
  } finally {
    session.stop()
  }
})

void test('an attach request after a close outlives other sessions', async () => {
  for (const late of [false, true]) {
    const session = await reopenedSession()
    try {
      await session.start()
      session.stop()
      if (!late) session.attach()
      await session.sibling()
      await session.unbound()
      if (late) session.attach()
      session.stop()
      await session.start()
      await forkBound(session.built)
    } finally {
      session.stop()
    }
  }
})

void test('an opening over a hung storage is refused within the handover limit',
  { timeout: 30_000 }, async () => {
    const session = await reopenedSession()
    const disks: Array<ReturnType<typeof holdFs>> = []
    const hold = (part: string): ReturnType<typeof holdFs> => {
      const disk = holdFs('appendFile', (args) => args[1].includes(part))
      disks.push(disk)
      return disk
    }
    let opening: Promise<void> | undefined
    try {
      await session.start()
      const work = hold('ответ координатора:')
      session.reply()
      const end = Date.now() + 15_000
      while (!work.held()) {
        assert.ok(Date.now() < end, 'the reply was not taken')
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      session.stop()
      const refusal = hold('не закончил работу')
      mock.timers.enable({ apis: ['setTimeout'] })
      let opened = false
      opening = session.start().then(() => { opened = true })
      let passed = 0
      for (let step = 0; step < 180; step++) {
        // Real turns of the event loop let the opening reach its next timer.
        await new Promise((resolve) => setImmediate(resolve))
        if (opened) break
        mock.timers.tick(500)
        passed += 500
      }
      assert.ok(opened, 'the opening still hangs')
      assert.ok(refusal.held())
      assert.ok(passed >= 65_000, `refused too early, after ${String(passed)} ms`)
      assert.ok(session.told.some((text) =>
        text.includes('не открыт') && text.includes('не закончил работу')))
    } finally {
      mock.timers.reset()
      for (const disk of disks.reverse()) {
        disk.open()
        disk.restore()
      }
      await opening
      session.stop()
    }
  })
