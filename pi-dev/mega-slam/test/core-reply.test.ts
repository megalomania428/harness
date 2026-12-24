import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readReply } from '../src/core/reply.ts'
import { listAssignments } from '../src/templates.ts'
const schemaOf = (key: string): Record<string, unknown> => {
  const found = listAssignments().find((item) => `${item.stage}/${item.name}` === key)
  if (found === undefined) throw new Error(key)
  return found.answer
}
void test('a reply is an answer, questions for the human or invalid', () => {
  const schema = schemaOf('watch/moderator-idle')
  const block = (value: unknown): string => `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``
  assert.deepEqual(readReply(block({ decision: 'wait', reason: 'ok' }), schema),
    { kind: 'answer', value: { decision: 'wait', reason: 'ok' } })
  const questions = [{ id: 'q', question: 'Да?' }]
  assert.deepEqual(readReply(block({ questions }), schema),
    { kind: 'questions', questions })
  const repeated = readReply(block({ questions: [...questions, ...questions] }), schema)
  assert.equal(repeated.kind, 'invalid')
  assert.equal(readReply(block({ questions: [] }), schema).kind, 'invalid')
  assert.equal(readReply('no block', schema).kind, 'invalid')
})
