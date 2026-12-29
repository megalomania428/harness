import type { JsonSchema } from '../../templates.ts'
import {
  actions, anyOf, constant, enumOf, file, object, path, remarkDecisions, text, verdict,
  worker
} from '../common/answers.ts'
export const answers: Readonly<Record<string, JsonSchema>> = {
  'executor-spec': worker,
  'executor-fix': worker,
  'executor-check': worker,
  'fixer-fix': worker,
  'architect-check': anyOf(
    object({ result: constant('accept') }),
    object({
      result: constant('fix'),
      fix_spec_path: path,
      complexity: enumOf('simple', 'complex'),
      feedback: text,
      valve: text
    }, ['result', 'fix_spec_path', 'complexity', 'feedback']),
    object({ result: constant('return'), feedback: text }),
    actions.inspect,
    actions.precedents,
    actions.ask,
    actions.consult
  ),
  'architect-final': object({
    decisions: remarkDecisions,
    next: anyOf(
      actions.fix, actions.inspect, actions.precedents, actions.ask, actions.consult,
      actions.none
    )
  }),
  'reviewer-check-consult': file,
  'reviewer-final': verdict,
  'reviewer-final-repeat': verdict,
  'reviewer-final-recheck': file,
  'reviewer-final-consult': file,
  'expert-final': verdict,
  'expert-recheck': file,
  // Any string: the stage counts the bad messages and asks the human after them.
  'moderator-commit': object({ message: { type: 'string' } })
}
