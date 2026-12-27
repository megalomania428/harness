// The stand scenario core 10 in pi-web.
import assert from 'node:assert/strict'
import { RESUMED, web, type Web } from '../lib/harness.ts'
import { CORE, architect, architectHold, lastArchitect, moderators } from './helpers.ts'
// 10: Stop in pi-web in the middle of an agent turn pauses the run.
async function stopWeb (s: Web): Promise<void> {
  s.play(architectHold)
  await s.startRun()
  await s.held('arch')
  const before = moderators(s)
  await s.abort()
  const paused = await s.paused()
  console.log('PAUSED:', JSON.stringify(paused.paused))
  const key = s.agentKey('architect')
  const sessionBefore = paused.agents[key].sessionKey
  await s.send('/mega-slam continue')
  await s.phase('waiting')
  assert.equal(s.now().agents[key].sessionKey, sessionBefore, 'the same session')
  assert.ok(lastArchitect(s).includes(RESUMED))
  assert.ok((architect(s).at(-1)?.users ?? 0) >= 2)
  // The log keeps every moderator, so a Stop that raised one fails here without a window.
  assert.equal(moderators(s), before, 'no moderator is raised')
}
web(
  import.meta.url,
  'core 10: Stop pauses the run, continue resumes the agent',
  stopWeb,
  CORE
)
