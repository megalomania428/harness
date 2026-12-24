import type { JsonSchema } from '../templates.ts'
import { checkQuestions, type Question } from './questions.ts'
import { checkValue, isRecord, lastJsonBlock } from './schema.ts'
export type AgentReply =
  | { kind: 'answer', value: unknown }
  | { kind: 'questions', questions: Question[] }
  | { kind: 'invalid', problems: string[] }
// An agent ends its turn with the answer of the assignment or, when it needs the human,
// with a questions object in the form of ask_user; no answer schema has a questions
// field, so an object with only that field is never a malformed answer.
export function readReply (text: string, schema: JsonSchema): AgentReply {
  const block = lastJsonBlock(text)
  if (!block.ok) return { kind: 'invalid', problems: [block.problem] }
  const value = block.value
  if (isRecord(value) && Object.hasOwn(value, 'questions')) {
    const check = checkQuestions(value)
    return check.ok
      ? { kind: 'questions', questions: check.questions }
      : { kind: 'invalid', problems: check.problems }
  }
  const problems = checkValue(schema, value)
  return problems.length === 0 ? { kind: 'answer', value } : { kind: 'invalid', problems }
}
