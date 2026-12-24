import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { SessionManager, type ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { NULL_MODEL, NULL_PROVIDER } from '../src/core/models.ts'
import megaSlam, {
  bindSession, boundRunDir, parseCommand, restoreNullModel, RUN_ENTRY, taskText, tell
} from '../src/extension.ts'
import { tempDir } from './helpers.ts'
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
