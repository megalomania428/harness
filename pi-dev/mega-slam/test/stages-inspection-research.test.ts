import assert from 'node:assert/strict'
import { test } from 'node:test'
import { RESEARCH } from '../src/stages/inspection/research.ts'
import { inspectHandler, precedentsHandler } from '../src/stages/inspection/scouts.ts'
// Only the table is imported: the handlers come with it, not with the stage module.
void test('the research table holds the scouts of inspect and precedents', () => {
  assert.equal(RESEARCH.inspect, inspectHandler)
  assert.equal(RESEARCH.precedents, precedentsHandler)
})
