// The stand scenario idle 18 in the terminal RPC mode.
import assert from 'node:assert/strict'
import { ARCH_HEAD, rpc, type Session } from '../lib/harness.ts'
import { IDLE, SPEC, episodeLines, idleWait, settledEpisodes } from './helpers.ts'
// idle 18: a tool of 240 s opens no episode.
export async function longTool (s: Session): Promise<void> {
  s.play([
    {
      id: 'arch-tool',
      role: 'architect',
      has: ARCH_HEAD,
      phase: 'start',
      max: 1,
      tool: { name: 'bash', args: { command: 'for i in $(seq 16); do sleep 15; done' } }
    },
    {
      id: 'arch-after-tool', role: 'architect', has: ARCH_HEAD, phase: 'after', json: SPEC
    },
    idleWait
  ])
  await s.startRun()
  await s.until('the tool call', () =>
    s.calls().some((call) => call.rule === 'arch-tool'))
  const startedAt = Date.now()
  await s.until('the stage waits', () => s.state()?.phase === 'waiting', 400_000)
  const took = Math.round((Date.now() - startedAt) / 1000)
  console.log(`TOOL took ${String(took)} s`)
  assert.ok(took >= 200, `the tool really lasted: ${String(took)} s`)
  assert.equal(episodeLines(s).length, 0, 'no episode during the tool')
  await settledEpisodes(s, [])
}
rpc(import.meta.url, 'idle 18: a tool of 240 s opens no episode', longTool, IDLE)
