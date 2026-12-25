// Building blocks of the answer schemas; each answer is a JSON Schema object that the
// run core checks and shows to the agent, whatever transport it chooses.
import type { JsonSchema } from '../../templates.ts'
export function object (
  properties: Record<string, JsonSchema>,
  required: readonly string[] = Object.keys(properties)
): JsonSchema {
  return { type: 'object', properties, required, additionalProperties: false }
}
export function enumOf (...values: string[]): JsonSchema {
  return { type: 'string', enum: values }
}
export function constant (value: string): JsonSchema {
  return { const: value }
}
export function anyOf (...schemas: JsonSchema[]): JsonSchema {
  return { anyOf: schemas }
}
export const text: JsonSchema = { type: 'string', minLength: 1 }
export const flag: JsonSchema = { type: 'boolean' }
export const path: JsonSchema = { type: 'string', pattern: '^/' }
export const sha256: JsonSchema = { type: 'string', pattern: '^[0-9a-f]{64}$' }
export const verdict = object({ verdict: enumOf('APPROVED', 'REVISE', 'BLOCKED'), path })
export const file = object({ path })
export const worker = object({
  status: enumOf('DONE', 'DONE_WITH_CONCERNS', 'NEEDS_CONTEXT', 'BLOCKED'),
  summary: text,
  report_path: path
})
const remark = {
  id: text,
  severity: enumOf('CRIT', 'WARN', 'INFO'),
  property: text,
  scope: text,
  reason: text,
  rewritten: flag,
  disputable: flag
}
// An accepted remark brings the property and scope the run core writes to criteria.md.
export const remarkDecisions: JsonSchema = {
  type: 'array',
  items: anyOf(
    object({ ...remark, decision: constant('accept') },
      ['id', 'decision', 'property', 'scope', 'reason']),
    object({ ...remark, decision: enumOf('reject', 'done') },
      ['id', 'decision', 'reason'])
  )
}
// Actions of the architect shared by several stages.
export const actions = {
  inspect: object({
    action: constant('inspect'),
    mode: enumOf('all', 'main'),
    new_topic: flag,
    inquiry_path: path,
    questions_path: path
  }, ['action', 'mode', 'inquiry_path']),
  precedents: object({
    action: constant('precedents'),
    keywords: { type: 'array', items: text, minItems: 1 },
    new_topic: flag,
    inquiry_path: path,
    questions_path: path
  }, ['action', 'keywords', 'inquiry_path']),
  ask: object({ action: constant('ask'), questions_path: path }),
  consult: object({ action: constant('consult'), question_path: path }),
  spec: object({ action: constant('spec'), spec_path: path, sha256 }),
  run: object({ action: constant('run'), request_path: path }),
  fix: object({ action: constant('fix'), fix_spec_path: path, valve: text },
    ['action', 'fix_spec_path']),
  none: object({ action: constant('none') })
}
