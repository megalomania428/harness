import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkValue, lastJsonBlock } from '../src/core/schema.ts'
import { listAssignments } from '../src/templates.ts'
const schemaOf = (key: string): Record<string, unknown> => {
  const found = listAssignments().find((item) => `${item.stage}/${item.name}` === key)
  if (found === undefined) throw new Error(key)
  return found.answer
}
void test('the checker reports what an answer misses, adds or gets wrong', () => {
  const schema = schemaOf('watch/moderator-idle')
  assert.deepEqual(checkValue(schema, { decision: 'wait', reason: 'ok' }), [])
  assert.ok(checkValue(schema, { decision: 'wait' }).some((p) => p.includes('reason')))
  assert.ok(checkValue(schema, { decision: 'wait', reason: '  ' })
    .some((p) => p.includes('blank')))
  assert.ok(checkValue(schema, { decision: 'wait', reason: 'ok', more: 1 })
    .some((p) => p.includes('not allowed')))
  assert.ok(checkValue(schema, { decision: 'prompt', reason: 'ok' })
    .some((p) => p.includes('prompt')))
  assert.deepEqual(checkValue({ type: 'integer', minimum: 3 }, 2), ['$: less than 3'])
  assert.deepEqual(checkValue({ type: 'array', items: { type: 'string' } }, ['a', 1]),
    ['$[1]: must be string'])
  assert.deepEqual(checkValue({ format: 'email' }, 'x'),
    ['$: the schema uses unsupported format'])
})
void test('every answer schema of the templates keeps to the subset', () => {
  for (const { stage, name, answer } of listAssignments()) {
    const problems = checkValue(answer, null)
    assert.ok(!problems.some((p) => p.includes('unsupported')), `${stage}/${name}`)
  }
})
void test('the last closed json block of a reply is the answer', () => {
  const text = 'draft\n```json\n{"a": 1}\n```\ntext\n````json\n{"b": "```"}\n````\n'
  assert.deepEqual(lastJsonBlock(text), { ok: true, value: { b: '```' } })
  assert.equal(lastJsonBlock('```json\n{"a": 1}\n').ok, false)
  assert.equal(lastJsonBlock('```json\n{"a": 1}\n```\n```json\n{"a": 2\n').ok, false)
  assert.equal(lastJsonBlock('```json\n{a: 1}\n```').ok, false)
  assert.deepEqual(lastJsonBlock('```JSON\r\n[1]\r\n```\r\n'), { ok: true, value: [1] })
})
