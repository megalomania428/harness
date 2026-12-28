// cspell:ignore subagents
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { reportOutcome } from '../src/coordinator/index.ts'
import { ledgerOf } from '../src/core/ledger.ts'
import { buildRun } from './run-builder.ts'
// Writes the events to the ledger of a done run with a coordinator and gives the text
// of the outcome its coordinator got.
async function outcomeOf (events: string[]): Promise<string> {
  const built = await buildRun({ phase: 'done' })
  const sessionFile = join(built.root, 'coordinator.jsonl')
  await writeFile(sessionFile, '')
  built.state.coordinator = { sessionId: 'coordinator', sessionFile }
  const ledger = ledgerOf(join(built.runDir, 'ledger.md'))
  for (const event of events) await ledger.event(event)
  await reportOutcome({
    state: built.state,
    ledger,
    rpc: built.subagents,
    save: async () => undefined,
    open: () => true,
    queued: async (work) => { await work() }
  })
  const sent = built.subagents.calls.filter((call) => call.method === 'peerAsk')
  assert.equal(sent.length, 1)
  return sent[0].text
}
const NOTE = 'заметка человека: проверь повтор: этап execution: вход'
void test('a note that ends like a stage entry leaves the outcome its stage entry',
  async () => {
    const text = await outcomeOf([
      'этап spec-review: выход', 'этап execution: вход', 'исполнитель начал', NOTE,
      'этап execution: выход'
    ])
    assert.match(text, / этап execution: вход\n/)
    assert.ok(text.includes('исполнитель начал'))
    assert.ok(text.includes(NOTE))
    assert.ok(!text.includes('этап spec-review: выход'))
  })
void test('a note before the stage entry does not move the start of the outcome',
  async () => {
    const text = await outcomeOf([
      NOTE, 'этап spec-review: выход', 'этап execution: вход', 'этап execution: выход'
    ])
    assert.ok(!text.includes(NOTE))
    assert.ok(!text.includes('этап spec-review: выход'))
    assert.ok(text.includes('этап execution: выход'))
  })
void test('a ledger with a note and no stage entry goes to the outcome whole',
  async () => {
    const text = await outcomeOf(['прогон начат', NOTE, 'этап execution: выход'])
    assert.ok(text.includes('прогон начат'))
    assert.ok(text.includes(NOTE))
  })
