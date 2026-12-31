// The stand scenario coordinator 1 in pi-web.
import assert from 'node:assert/strict'
import { committed } from '../execution/helpers.ts'
import { type Web, web } from '../lib/harness.ts'
import { COORDINATOR, openPeer, toDone } from './helpers.ts'
// coordinator 1: the opener is the coordinator, the command shows it.
async function peerOpen (s: Web): Promise<void> {
  s.play(toDone)
  const top = { id: s.id, file: s.sessionPath }
  const peer = await openPeer(s)
  await s.confirmSetup()
  await committed(s)
  const state = s.now()
  assert.equal(state.coordinator?.sessionId, top.id)
  assert.equal(state.coordinator?.sessionFile, top.file)
  const first = s.ledger().split('\n').find((line) => line.includes('координатор: '))
  assert.ok(first?.includes(`координатор: ${top.id} (${top.file})`),
    `ledger line: ${String(first)}`)
  await s.command(peer, '/mega-slam coordinator')
  // The notice names the session and the file both in the feed and in the list.
  await s.seen(peer, `сессия: ${top.id}`)
  await s.seen(peer, `файл: ${top.file}`)
}
web(
  import.meta.url, 'coordinator 1: the opener is the coordinator', peerOpen, COORDINATOR
)
