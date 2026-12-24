import type { JsonSchema } from '../../templates.ts'
import { anyOf, constant, object, path, sha256, text } from '../common/answers.ts'
// The setup answer is checked for its shape only: setupProblems checks the values, so a
// value the moderator keeps getting wrong reaches the form of the human.
const models: JsonSchema = { type: 'array', items: object({ id: text, thinking: text }) }
const syllable: JsonSchema = { type: 'string' }
export const answers: Readonly<Record<string, JsonSchema>> = {
  'moderator-setup': object({
    variant: text,
    models: object({
      architect: models,
      scout: models,
      reviewer: models,
      expert: models,
      executor: models,
      fixer_simple: models,
      fixer_complex: models
    }),
    idle_minutes: { type: 'number' },
    repo_syllable: syllable,
    task_syllable: syllable,
    reason: text
  }),
  'architect-amend': anyOf(
    object({ action: constant('none'), reason: text }),
    object({ action: constant('spec'), spec_path: path, sha256 }),
    object({ action: constant('fix'), fix_spec_path: path }),
    object({ action: constant('stop'), reason: text })
  )
}
