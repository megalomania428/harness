import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { registerCoordinatorTool } from '../src/coordinator/tool.ts'
import { saveState, type PendingPrompt } from '../src/core/state.ts'
import { write } from './helpers.ts'
import { buildRun, type BuildOptions, type BuiltRun } from './run-builder.ts'

type Tool = Parameters<ExtensionAPI['registerTool']>[0]

async function callTool (
  params: Record<string, string>, sessionId = 'top'
): Promise<string> {
  const tools: Tool[] = []
  registerCoordinatorTool({
    registerTool: (tool) => { tools.push(tool as unknown as Tool) }
  }, (state) => `mega-slam: ${state.runRel}`)
  const ctx = { sessionManager: { getSessionId: () => sessionId } }
  const { content } = await tools[0].execute('call', params, undefined, undefined,
    ctx as unknown as ExtensionContext)
  return content.map((part) => part.type === 'text' ? part.text : '').join('\n')
}

async function refusal (
  params: Record<string, string>, sessionId = 'top'
): Promise<string> {
  try {
    await callTool(params, sessionId)
  } catch (error) {
    return (error as Error).message
  }
  assert.fail('the tool did not refuse')
}

async function boundRun (options: BuildOptions = {}): Promise<BuiltRun> {
  const run = await buildRun({ phase: 'waiting', ...options })
  run.state.coordinator = { sessionId: 'top', sessionFile: '/nowhere/top.jsonl' }
  await saveState(run.state)
  return run
}

// SPECS_REPO and the working directory of the test, both restored after it.
function useSpecs (t: TestContext, specsRepo: string, cwd = process.cwd()): void {
  const former = { env: process.env.SPECS_REPO, cwd: process.cwd() }
  t.after(() => {
    process.chdir(former.cwd)
    if (former.env === undefined) delete process.env.SPECS_REPO
    else process.env.SPECS_REPO = former.env
  })
  process.chdir(cwd)
  process.env.SPECS_REPO = specsRepo
}

async function questionsFor (peer: PendingPrompt['peer']): Promise<string> {
  const { state } = await boundRun()
  state.prompts = [{
    id: 'q-01',
    title: 'Путь',
    questions: [{ id: 'way', question: 'Какой путь выбрать?' }],
    target: { kind: 'agent', agentKey: 'architect' },
    peer
  }]
  await saveState(state)
  return await callTool({ action: 'questions', run: state.runDir })
}

// The request reaches the coordinator before the run saves its id: the first one and the
// one after an answer out of shape.
void test('a question without a saved request id may wait for the session', async () => {
  for (const peer of [undefined, { to: 'top', corrections: 1 }]) {
    const text = await questionsFor(peer)
    assert.match(text, /номера открытого запроса нет: если запрос пришёл и ещё открыт/)
    assert.doesNotMatch(text, /не ждёт/)
  }
})

void test('a question sent to another session does not wait for this one', async () => {
  const text = await questionsFor({ requestId: 'r-1', to: 'former', corrections: 0 })
  assert.match(text, /запрос этой сессии не ждёт/)
})

void test('the unread are named up to five, the rest by their number', async (t) => {
  for (const count of [5, 6, 7]) {
    const { state } = await boundRun()
    useSpecs(t, state.specsRepo)
    const broken: string[] = []
    for (let i = 1; i <= count; i++) {
      const dir = join(state.specsRepo, `owner/repo/20990102-0${String(i)}-bad`)
      await write(join(dir, 'state.json'), '{}\n')
      broken.push(dir)
    }
    const texts = [
      await callTool({ action: 'status' }),
      await refusal({ action: 'status' }, 'other')
    ]
    for (const text of texts) {
      const line = text.split('\n').find((part) => part.startsWith('поиск не прочитал: '))
      assert.ok(line !== undefined, text)
      assert.equal(broken.filter((dir) => line.includes(dir)).length, 5, line)
      const rest = count > 5 ? ` и ещё ${String(count - 5)}` : ''
      assert.equal(/ и ещё \d+$/.exec(line)?.[0] ?? '', rest, line)
    }
  }
})

void test('a relative SPECS_REPO finds and reads the run as saved', async (t) => {
  const { state } = await boundRun()
  const root = dirname(state.specsRepo)
  useSpecs(t, 'specs', root)
  state.specsRepo = 'specs'
  state.runDir = join('specs', state.runRel)
  await saveState(state)
  const head = `mega-slam: ${state.runRel}\n`
  for (const specsRepo of ['specs', './specs/']) {
    process.env.SPECS_REPO = specsRepo
    for (const run of [undefined, state.runRel, `${state.runRel}/`]) {
      const params = { action: 'status', ...(run === undefined ? {} : { run }) }
      const text = await callTool(params)
      assert.ok(text.startsWith(head), text)
      assert.doesNotMatch(text, /поиск не прочитал/)
    }
  }
})

void test('a run with a space is not offered to attach', async () => {
  for (const runRel of [
    'My Team/repo/20990101-01-test', 'owner/repo/20990101-01-test'
  ]) {
    const { state } = await boundRun({ runRel })
    const text = await refusal({ action: 'status', run: state.runDir }, 'other')
    assert.ok(text.includes('/mega-slam coordinator other'), text)
    assert.equal(text.includes('/mega-slam attach'), !runRel.includes(' '), text)
  }
})

void test('a run of a repository right under the root is found', async (t) => {
  const { state } = await boundRun({ runRel: 'app/20990101-01-test' })
  useSpecs(t, state.specsRepo)
  const text = await callTool({ action: 'status' })
  assert.ok(text.startsWith(`mega-slam: ${state.runRel}\n`), text)
})
