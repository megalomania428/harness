// The stand scenario coordinator 11 in pi-web.
import assert from 'node:assert/strict'
import { type Web, web } from '../lib/harness.ts'
import {
  COORDINATOR, askThenSpec, nextCoordinator, noteCard, openPeer
} from './helpers.ts'

// coordinator 11: a session that does not descend from the coordinator is refused.
async function foreign (s: Web): Promise<void> {
  s.play(askThenSpec.map((rule) =>
    rule.id === 'arch-ask' ? { ...rule, hold: 'arch' } : rule))
  const top = s.id
  await openPeer(s)
  await s.confirmSetup()
  await s.held('arch', 180_000)
  const other = await nextCoordinator(s)
  const { runRel } = s.now()
  await s.command(other.id, `/mega-slam attach ${runRel}`)
  await s.seen(other.id, `запрос привязки к прогону ${runRel} отправлен`)
  const refusal = `сессия не потомок координатора ${top}`
  await s.line(`не привязана командой attach: ${refusal}`, 60_000)
  const card = await noteCard(s, other.path, `Сессия не привязана к прогону ${runRel}`)
  assert.ok(card.includes(refusal), card)
  assert.equal(s.now().coordinator?.sessionId, top)
}

web(import.meta.url, 'coordinator 11: a foreign session is not bound', foreign,
  COORDINATOR)
