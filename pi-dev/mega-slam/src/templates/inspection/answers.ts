import type { JsonSchema } from '../../templates.ts'
import { actions, anyOf, enumOf, file, object, text } from '../common/answers.ts'
const architect = anyOf(
  actions.inspect, actions.precedents, actions.ask, actions.consult, actions.spec
)
const scout = object({ status: enumOf('DONE', 'BLOCKED'), summary: text })
export const answers: Readonly<Record<string, JsonSchema>> = {
  'architect-start': architect,
  'architect-next': architect,
  'scout-facts': scout,
  'scout-precedents': scout,
  'reviewer-consult': file
}
