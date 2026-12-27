// The stand scenario idle 19 in the terminal RPC mode.
import assert from 'node:assert/strict'
import { RESUMED, observe, type Rpc, rpc } from '../lib/harness.ts'
import {
  IDLE, closeLines, episodeLines, lastUser, openEpisode, settledEpisodes
} from './helpers.ts'
// The pause restarts the idle time, so a new episode would need the whole threshold of
// 180 s and a period of the watchers of 30 s.
const PAUSE_WINDOW_MS = 240_000
// idle 19: a pause closes the episode at the start of the pause and opens none while
// paused.
async function pauseCloses (s: Rpc): Promise<void> {
  await openEpisode(s)
  await s.send('/mega-slam pause')
  const paused = await s.paused()
  await s.until('the episode is closed', () => closeLines(s).length > 0, 60_000)
  const close = closeLines(s)[0]
  console.log('CLOSE:', close)
  assert.ok(close.includes('причина: пауза прогона'), close)
  const since = paused.paused?.since ?? ''
  assert.ok(close.includes(`– ${since}`), 'the end is the start of the pause')
  await settledEpisodes(s, [])
  await observe(PAUSE_WINDOW_MS)
  assert.equal(episodeLines(s).length, 1, 'no new episode during the pause')
  await s.send('/mega-slam continue')
  await s.phase('waiting')
  assert.ok(lastUser(s, 'architect').includes(RESUMED))
}
rpc(
  import.meta.url, 'idle 19: a pause closes the episode at its start', pauseCloses, IDLE
)
