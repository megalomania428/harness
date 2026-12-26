import type { JsonSchema } from '../../templates.ts'
import {
  actions, anyOf, file, object, remarkDecisions, verdict
} from '../common/answers.ts'
export const answers: Readonly<Record<string, JsonSchema>> = {
  'reviewer-review': verdict,
  'reviewer-repeat': verdict,
  'reviewer-recheck': file,
  'reviewer-consult': file,
  'reviewer-run': file,
  'architect-remarks': object({
    decisions: remarkDecisions,
    next: anyOf(
      actions.spec, actions.run, actions.inspect, actions.precedents, actions.ask,
      actions.none
    )
  })
}
