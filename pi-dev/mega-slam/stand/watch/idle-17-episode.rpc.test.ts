// cspell:ignore тул
// The stand scenario idle 17 in the terminal RPC mode.
import assert from 'node:assert/strict'
import { observe, rpc, type Session } from '../lib/harness.ts'
import {
  IDLE, closeLines, episodeLines, openEpisode, settledEpisodes
} from './helpers.ts'
// A repeated line of an open episode would come with the next periods of the watchers
// of 30 s, so two of them and a margin suffice; the threshold of 180 s does not apply to
// an episode already open.
const EPISODE_WINDOW_MS = 70_000
// idle 17: a held turn without events opens one episode and the end of the turn closes
// it.
export async function episodeOnce (s: Session): Promise<void> {
  await openEpisode(s)
  const key = s.agentKey('architect')
  await settledEpisodes(s, [key])
  assert.ok(episodeLines(s)[0].includes('тул: нет'), episodeLines(s)[0])
  await observe(EPISODE_WINDOW_MS)
  assert.equal(episodeLines(s).length, 1, 'one line of the episode in the window')
  s.release('arch')
  await s.phase('waiting')
  await s.until('the episode is closed', () => closeLines(s).length > 0, 60_000)
  assert.equal(episodeLines(s).length, 1)
  assert.equal(closeLines(s).length, 1)
  await settledEpisodes(s, [])
}
rpc(import.meta.url, 'idle 17: an idle episode opens once and closes', episodeOnce, IDLE)
