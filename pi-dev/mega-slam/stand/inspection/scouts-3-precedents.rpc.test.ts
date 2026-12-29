// cspell:ignore PREC стендовое
// The stand scenario scouts 3 in the terminal RPC mode.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ARCH_HEAD, SCOUT_PREC_HEAD, git, type Rpc, rpc } from '../lib/harness.ts'
import {
  SCOUTS, architect, assertExit, assertOneSpawn, holdReviewers, scoutCalls
} from './helpers.ts'
// scouts 3: precedents, one scout held while the regulation session reloads.
async function precedentsReload (s: Rpc): Promise<void> {
  const old = join(s.fx.specs, 'stand', 'demo', '20260101-01-old-run')
  mkdirSync(old, { recursive: true })
  writeFileSync(join(old, 'task.md'), '# Старый прогон\n')
  writeFileSync(join(old, 'decisions.md'),
    '# Решения\n\n- Вопрос: стендовое-слово нужно? Ответ: да.\n')
  git(s.fx.specs, 'add', '-A')
  git(s.fx.specs, 'commit', '-q', '-m', 'old run')
  s.play([
    {
      id: 'arch-first',
      role: 'architect',
      has: ARCH_HEAD,
      kind: 'precedents',
      keywords: ['стендовое-слово'],
      max: 1
    },
    {
      id: 'arch-spec',
      role: 'architect',
      has: 'Итог – прецеденты',
      summary: 'all',
      kind: 'spec'
    },
    {
      id: 'scout-hold',
      role: 'scout',
      model: 'worker',
      hold: 'w',
      max: 1,
      kind: 'scout'
    },
    holdReviewers
  ])
  await s.startRun()
  await s.held('w')
  const scouts = (): string => JSON.stringify(Object.entries(s.now().agents)
    .filter(([key]) => key.startsWith('scout'))
    .map(([key, agent]) => [key, agent.sessionKey]))
  const asked = (): number => Object.keys(s.state()?.agents ?? {})
    .filter((key) => key.startsWith('scout')).length
  await s.until('both scouts asked', () => asked() === 2)
  // A reload before the lead scout answers loses its turn and repeats it.
  await s.line('ответ принят (scouts:facts-01-lead.md)', 60_000)
  // The provider holds a turn before the core gets the answer to its launch.
  await s.settled('the saved sessions of both scouts', (state) =>
    Object.entries(state.agents).filter(([key]) => key.startsWith('scout'))
      .every(([, agent]) => agent.sessionKey !== undefined))
  const before = scouts()
  const opens = s.opens()
  await s.reload()
  await s.reopened(opens)
  assert.equal(scouts(), before, 'the same sessionKey after the reload')
  s.release('w')
  await assertExit(s)
  const dir = s.dir()
  const candidates = readFileSync(join(dir, 'precedents-01.md'), 'utf8')
  console.log(`CANDIDATES:\n${candidates}`)
  assert.ok(candidates.includes('stand/demo/20260101-01-old-run'))
  assert.ok(candidates.includes('стендовое-слово'))
  for (const model of ['worker', 'lead']) {
    const first = scoutCalls(s, model)[0]
    assert.ok(first.lastUser.includes(SCOUT_PREC_HEAD), `${model}: scout-precedents`)
    assert.ok(first.lastUser.includes('precedents-01.md'), `${model}: the candidates`)
    assertOneSpawn(s, model, 1)
    assert.ok(existsSync(join(dir, `facts-01-${model}.md`)), `report of ${model}`)
  }
  const arch = architect(s)
  assert.equal(arch.length, 2)
  assert.ok(arch[1].lastUser.includes('facts-01-worker.md') &&
    arch[1].lastUser.includes('facts-01-lead.md'))
}
rpc(
  import.meta.url,
  'scouts 3: precedents, a held scout across a reload',
  precedentsReload,
  SCOUTS
)
