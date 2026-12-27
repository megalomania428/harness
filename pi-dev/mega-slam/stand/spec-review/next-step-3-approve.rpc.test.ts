// cspell:ignore ревью
// The stand scenario next-step 3 in the terminal RPC mode.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { assertSetUp, rpc, type Session } from '../lib/harness.ts'
import { cycleRules, remarkTurns, sha256Of, toExit } from './helpers.ts'
// next-step 3: both reviewers approve, no turn of the architect on the remarks.
async function bothApprove (s: Session): Promise<void> {
  s.play(cycleRules('approve'))
  const out = await toExit(s)
  const dir = s.dir()
  const spec = join(dir, 'spec-v01.md')
  assert.equal(out.path, spec)
  assert.equal(out.sha256, sha256Of(spec))
  assert.equal(remarkTurns(s).length, 0, 'no turn of the architect on the remarks')
  assert.ok(s.ledger().includes('цикл ревью пройден'), 'the cycle is passed')
  assert.ok(!existsSync(join(dir, 'remarks-2-01.md')), 'no remarks file')
  assertSetUp(s)
}
rpc(import.meta.url, 'next-step 3: both approve, no turn of the architect', bothApprove)
