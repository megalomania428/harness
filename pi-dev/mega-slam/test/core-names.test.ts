// cspell:ignore reglament
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { namesFromPlan } from '../src/core/names.ts'
void test('a plan path names the run and its topic', () => {
  assert.deepEqual(namesFromPlan('/x/mega-slam/_plans/20261219-30-reglament-core.md'),
    { slug: 'reglament-core', topic: 'mega-slam' })
  assert.deepEqual(namesFromPlan('/x/Plan Of Work.md'), { slug: 'plan-of-work' })
  assert.equal(namesFromPlan('/x/_plans/20261219-30-.md'), undefined)
})
