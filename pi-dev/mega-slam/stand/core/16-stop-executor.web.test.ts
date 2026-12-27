// cspell:ignore inquiry
// The stand scenario core 16 in pi-web.
import assert from 'node:assert/strict'
import { ARCH_HEAD, RESUMED, SCOUT_HEAD, cut, type Web, web } from '../lib/harness.ts'
import { CORE } from './helpers.ts'
// 16: Stop in pi-web in the middle of the executor turn pauses the run, continue goes on.
async function stopExecutor (s: Web): Promise<void> {
  s.play([
    {
      id: 'arch-exec',
      role: 'architect',
      has: ARCH_HEAD,
      json: { action: 'inspect', mode: 'main', inquiry_path: '/tmp/executor.md' }
    },
    {
      id: 'exec-hold',
      role: 'executor',
      has: SCOUT_HEAD,
      hold: 'exec',
      max: 1,
      json: { status: 'DONE', summary: 'исполнено' }
    },
    {
      id: 'exec-resumed',
      role: 'executor',
      has: RESUMED,
      json: { status: 'DONE', summary: 'исполнено после паузы' }
    }
  ])
  await s.startRun()
  await s.held('exec')
  await s.abort()
  const paused = await s.paused()
  const key = s.agentKey('executor')
  const sessionBefore = paused.agents[key].sessionKey
  await s.send('/mega-slam continue')
  await s.line('стенд: исполнитель ответил', 60_000)
  const closed = await s.settled('the closed request', (now) =>
    now.agents[key].pending === undefined ? now : undefined)
  assert.equal(closed.agents[key].sessionKey, sessionBefore, 'the same session')
  const executor = s.calls().filter((call) => call.role === 'executor')
  assert.ok(executor.at(-1)?.lastUser.includes(RESUMED), cut(executor.at(-1)?.lastUser))
}
web(
  import.meta.url,
  'core 16: Stop of the executor, continue takes the answer',
  stopExecutor,
  CORE
)
