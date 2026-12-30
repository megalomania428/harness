// The stand scenario coordinator 14 in pi-web.
import assert from 'node:assert/strict'
import { type Web, web } from '../lib/harness.ts'
import {
  COORDINATOR, askThenSpec, nextCoordinator, openPeer, toolResults
} from './helpers.ts'

const NAMED = 'прочитай названный прогон'
const OWN = 'прочитай свой прогон'

// coordinator 14: the tool refuses a session that is not bound and the former coordinator
// after a change; the new coordinator reads the run.
async function refused (s: Web): Promise<void> {
  s.play(askThenSpec.map((rule) =>
    rule.id === 'arch-ask' ? { ...rule, hold: 'arch' } : rule))
  const top = { id: s.id, file: s.sessionPath }
  const peer = await openPeer(s)
  await s.confirmSetup()
  await s.held('arch', 180_000)
  const { runRel } = s.now()
  s.script([
    ...s.rules(),
    {
      id: 'tool-named',
      has: NAMED,
      tool: { name: 'mega_slam', args: { action: 'status', run: runRel } }
    },
    { id: 'tool-own', has: OWN, tool: { name: 'mega_slam', args: { action: 'status' } } },
    { id: 'named-done', has: NAMED, phase: 'after', text: 'прочитано' },
    { id: 'own-done', has: OWN, phase: 'after', text: 'прочитано' }
  ])
  const ended = async (rule: string, count: number): Promise<void> => {
    await s.until(`the end of ${String(count)} turns by ${rule}`, () =>
      s.calls().filter((call) => call.rule === rule).length === count, 60_000)
  }
  const next = await nextCoordinator(s)
  await s.prompt(next.id, NAMED)
  const [foreign] = await toolResults(s, next.path, 1)
  assert.equal(foreign.isError, true, foreign.text)
  for (const part of [`сессия ${next.id} не координатор прогона ${runRel}`,
    `/mega-slam attach ${runRel}`, `/mega-slam coordinator ${next.id}`]) {
    assert.ok(foreign.text.includes(part), `${part} in ${foreign.text}`)
  }
  assert.ok(!foreign.text.includes(top.id), 'the coordinator is not told')
  await ended('named-done', 1)
  await s.prompt(next.id, OWN)
  const unbound = (await toolResults(s, next.path, 2))[1]
  assert.equal(unbound.isError, true, unbound.text)
  for (const part of [`сессия ${next.id} не координатор ни одного прогона`,
    '/mega-slam attach', `/mega-slam coordinator ${next.id}`]) {
    assert.ok(unbound.text.includes(part), `${part} in ${unbound.text}`)
  }
  await ended('own-done', 1)
  await s.command(peer, `/mega-slam coordinator ${next.id}`)
  await s.seen(peer, ` – ${next.id}`)
  await s.prompt(top.id, NAMED)
  const [former] = await toolResults(s, top.file, 1)
  assert.equal(former.isError, true, former.text)
  for (const part of [`сессия ${top.id} не координатор прогона ${runRel}`,
    `/mega-slam attach ${runRel}`, `/mega-slam coordinator ${top.id}`]) {
    assert.ok(former.text.includes(part), `${part} in ${former.text}`)
  }
  assert.ok(!former.text.includes(next.id), 'the new coordinator is not told')
  await ended('named-done', 2)
  await s.prompt(next.id, OWN)
  const bound = (await toolResults(s, next.path, 3))[2]
  assert.equal(bound.isError, false, bound.text)
  assert.ok(bound.text.includes(`mega-slam: ${runRel}`), bound.text)
  await ended('own-done', 2)
  s.ownTurns = 8
}

web(import.meta.url, 'coordinator 14: the tool refuses a session not bound', refused,
  COORDINATOR)
