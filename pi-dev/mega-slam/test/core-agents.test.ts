// cspell:ignore subagents
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { REGISTER_EVENT, registerAgents } from '../src/core/agents.ts'
import { isRecord } from '../src/core/schema.ts'
import { fakeBus as bus } from './run-builder.ts'
void test('agents register under their names and go away together on a refusal', () => {
  const events = bus()
  const disposed: string[] = []
  events.on(REGISTER_EVENT, (raw) => {
    if (!isRecord(raw)) return
    raw.result = raw.name === 'mega-slam-expert'
      ? { ok: false, error: new Error('collision') }
      : { ok: true, registration: { dispose: () => disposed.push(String(raw.name)) } }
  })
  assert.throws(() => registerAgents(events), /collision/)
  assert.ok(disposed.includes('mega-slam-moderator'))
  assert.ok(disposed.includes('mega-slam-fixer'))
  assert.throws(() => registerAgents(bus()), /not installed/)
})
