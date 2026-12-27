// cspell:ignore спеки
// The shared parts of the scenarios of stage 1, from the stands of
// 20261224-01-inspection-architect (architect 1–3) and 20261224-05-inspection-scouts
// (scouts 1–3), on the real stages: the run leaves inspection with its spec and the
// reviewers of stage 2 are held. The scenario files hold the scenario bodies.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  SCOUT_PAIR, type Call, type Options, type Session, standSetup
} from '../lib/harness.ts'
import type { Rule } from '../lib/provider.ts'
export const SCOUTS: Options = {
  setup: standSetup({ scouts: SCOUT_PAIR }), env: { STAND_REASONING: '1' }
}
export const holdReviewers: Rule = { id: 'rev-hold', role: 'reviewer', hold: 'reviewers' }
const sha256Of = (file: string): string =>
  createHash('sha256').update(readFileSync(file)).digest('hex')
interface InspectionResult {
  spec: { path: string, sha256: string }
  presence: { threshold: number }
}
// The exit of stage 1: the spec file, its SHA256 in the result and in the ledger.
export async function assertExit (s: Session): Promise<InspectionResult> {
  await s.until('the exit of inspection', () =>
    s.state()?.results.inspection !== undefined, 180_000)
  const result = s.now().results.inspection as InspectionResult
  const dir = s.dir()
  assert.equal(result.spec.path, join(dir, 'spec-v01.md'))
  const sha = sha256Of(result.spec.path)
  assert.equal(result.spec.sha256, sha, 'the SHA256 of the spec file')
  assert.equal(result.presence.threshold, 3)
  assert.ok(s.ledger().includes(`версия спеки: ${result.spec.path} ${sha}`),
    'the ledger line of the spec')
  return result
}
export const architect = (s: Session): Call[] =>
  s.calls().filter((call) => call.role === 'architect')
export const scoutCalls = (s: Session, model: string): Call[] =>
  s.calls().filter((call) => call.role === 'scout' && call.model === model)
// One spawn per scout: only its first call sees a single user message; the later
// requests are resumes of the same session and see the earlier ones.
export function assertOneSpawn (s: Session, model: string, total: number): void {
  const calls = scoutCalls(s, model)
  assert.equal(calls.length, total, `${model}: ${String(calls.length)} calls`)
  assert.equal(calls.filter((call) => call.users === 1).length, 1, `${model}: one spawn`)
  for (const call of calls.slice(1)) assert.ok(call.users >= 2, `${model}: resume`)
}
