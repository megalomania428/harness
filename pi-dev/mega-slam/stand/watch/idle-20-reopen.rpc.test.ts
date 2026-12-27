// The stand scenario idle 20 in the terminal RPC mode.
import assert from 'node:assert/strict'
import { observe, rpc, type Rpc } from '../lib/harness.ts'
import {
  IDLE, closeLines, episodeLines, openEpisode, settledEpisodes
} from './helpers.ts'
// The reopen may restart the idle time, so a second line would need the whole threshold
// of 180 s and a period of the watchers of 30 s.
const REOPEN_WINDOW_MS = 240_000
// idle 20: reopening the session with an open episode writes no second line.
async function reopenKeeps (s: Rpc): Promise<void> {
  await openEpisode(s)
  // A reload while the moderator turn of the escalation runs pauses the run.
  const key = s.agentKey('architect')
  await s.line(`эскалация: ${key}: модератор – wait`, 120_000)
  await settledEpisodes(s, [key])
  const before = s.now().watch?.episodes
  const opens = s.opens()
  await s.reload()
  await s.reopened(opens)
  assert.deepEqual(s.now().watch?.episodes, before, 'the episode survives the reopen')
  await observe(REOPEN_WINDOW_MS)
  assert.equal(episodeLines(s).length, 1, 'no second line for the same run')
  assert.deepEqual(s.now().watch?.episodes, before)
  s.release('arch')
  await s.phase('waiting')
  await s.until('the episode is closed', () => closeLines(s).length > 0, 60_000)
  assert.equal(closeLines(s).length, 1)
  await settledEpisodes(s, [])
}
rpc(import.meta.url, 'idle 20: a reopen keeps one episode', reopenKeeps, IDLE)
