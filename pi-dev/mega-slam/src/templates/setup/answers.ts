import type { JsonSchema } from '../../templates.ts'
import { anyOf, constant, object, path, sha256, text } from '../common/answers.ts'
function models (minItems: number, maxItems?: number): JsonSchema {
  return {
    type: 'array',
    minItems,
    ...(maxItems === undefined ? {} : { maxItems }),
    items: object({ id: text, thinking: text })
  }
}
export const answers: Readonly<Record<string, JsonSchema>> = {
  'moderator-setup': object({
    variant: text,
    models: object({
      architect: models(1, 1),
      scout: models(1),
      reviewer: models(2),
      expert: models(1),
      executor: models(2),
      fixer_simple: models(2),
      fixer_complex: models(2)
    }),
    idle_minutes: { type: 'integer', minimum: 3, maximum: 7 },
    reason: text
  }),
  'architect-amend': anyOf(
    object({ action: constant('none'), reason: text }),
    object({ action: constant('spec'), spec_path: path, sha256 }),
    object({ action: constant('fix'), fix_spec_path: path }),
    object({ action: constant('stop'), reason: text })
  )
}
