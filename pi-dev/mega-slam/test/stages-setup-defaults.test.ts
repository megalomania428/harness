// cspell:ignore astra fable haiku luna terra
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { modelArgument } from '../src/core/models.ts'
import { defaultModels } from '../src/stages/setup/defaults.ts'
void test('the defaults follow the roles of the skill and variant 04', () => {
  const architect = { id: 'x/y', thinking: 'high' }
  const defaults = (variant: string): Record<string, string[]> =>
    Object.fromEntries(Object.entries(defaultModels(variant, architect))
      .map(([role, models]) => [role, models.map(modelArgument)]))
  const shared = {
    architect: ['x/y:high'],
    scout: ['anthropic/claude-sonnet-5-5:medium', 'openai-codex/gpt-6.2-sol:medium',
      'openai-codex/gpt-6.1-terra:max'],
    reviewer: ['openai-codex/gpt-6-luna:max', 'openai-codex/gpt-6.1-terra:medium',
      'anthropic/claude-haiku-5-5:high', 'zai/glm-5.3-flash:low'],
    expert: ['anthropic/claude-fable-5-2:high', 'openai-codex/gpt-6.3-astra:high',
      'openai-codex/gpt-6-astra:high', 'openai-codex/gpt-6.2-astra:high'],
    executor: ['anthropic/claude-sonnet-5-5:medium', 'openai-codex/gpt-6.2-sol:medium'],
    fixer_simple: ['anthropic/claude-haiku-5-5:max', 'openai-codex/gpt-6-luna:max'],
    fixer_complex: ['anthropic/claude-sonnet-5-5:medium',
      'openai-codex/gpt-6.2-sol:medium']
  }
  for (const variant of ['03', '05', '06']) {
    assert.deepEqual(defaults(variant), shared, variant)
  }
  assert.deepEqual(defaults('04'), {
    ...shared,
    executor: ['anthropic/claude-sonnet-5-5:high', 'openai-codex/gpt-6.2-sol:high']
  })
})
