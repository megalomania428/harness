// cspell:ignore ревьюерам спеки
// The stand scenario architect 3 in the terminal TUI.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ARCH_HEAD, type Call, CONSULT_HEAD, launch, type Session, tui
} from '../lib/harness.ts'
import { architect, assertExit, holdReviewers } from './helpers.ts'
// architect 3: consult of stage 1 goes to the reviewers of the setup, their arguments
// come back to the architect, and stage 2 goes on in the sessions of the reviewers.
export async function consultThenSpec (s: Session): Promise<void> {
  const consult = {
    role: 'reviewer', has: CONSULT_HEAD, dynamic: 'consult'
  } as const
  s.play([
    { id: 'arch-consult', role: 'architect', has: ARCH_HEAD, kind: 'consult' },
    { id: 'consult-go', phase: 'start', ...consult },
    { id: 'consult-done', phase: 'after', ...consult },
    { id: 'arch-spec', role: 'architect', has: 'Итог – консультация', kind: 'spec' },
    holdReviewers
  ])
  await launch(s)
  await assertExit(s)
  const dir = s.dir()
  const calls = architect(s)
  assert.equal(calls.length, 2)
  assert.ok(calls[1].users >= 2, 'the same session of the architect')
  const event = calls[1].lastUser
  assert.ok(event.includes('вопреки ревьюерам'), 'how to answer the arguments')
  assert.ok(!event.includes('в reason решения'), 'no decision on a remark on stage 1')
  for (const name of ['worker', 'lead']) {
    const path = join(dir, `consult-1-01-${name}.md`)
    assert.ok(readFileSync(path, 'utf8').includes(`Довод стенда ${name}`), path)
    assert.ok(event.includes(path), `the event names ${path}`)
  }
  const asked = s.calls().filter((call) => call.rule === 'consult-go')
  assert.equal(asked.length, 2, 'both reviewers of the setup')
  for (const call of asked) {
    assert.ok(call.lastUser.includes(join(dir, 'consult-01.md')), 'the question file')
    assert.ok(call.lastUser.includes(join(dir, 'task.md')), 'the contract')
  }
  const held = (): Call[] => s.holds().filter((hold) => hold.hold === 'reviewers')
  await s.until('both reviewers held on stage 2', () => held().length === 2)
  assert.ok(held().every((call) => call.users > 1), 'in their sessions of stage 1')
  const agents = Object.entries(s.now().agents)
    .filter(([key]) => key.startsWith('reviewer/'))
  assert.equal(agents.length, 2, 'no second session of a reviewer')
  for (const [key, agent] of agents) {
    assert.equal(agent.runIds.length, 2, `${key}: the consultation and the review`)
  }
}
tui(
  import.meta.url,
  'architect 3: the consultation of stage 1, its arguments, the spec',
  consultThenSpec
)
