import { join } from 'node:path'
import type { JsonSchema } from '../templates.ts'
import { appendText, pad2, writeFileAtomic } from './fs.ts'
import { checkValue } from './schema.ts'
// The question form of ask_user of pi-web: every question of the run takes this shape,
// whoever asks it and wherever the form shows.
export interface QuestionOption {
  value: string
  label: string
  detail?: string
}
export interface Question {
  id: string
  question: string
  detail?: string
  options?: QuestionOption[]
  multiple?: boolean
}
// The chosen option values and the text of the Custom choice; a question the human left
// unanswered has no entry.
export interface Answer {
  values: string[]
  custom?: string
}
export type Answers = Record<string, Answer>
function short (max: number): JsonSchema {
  return { type: 'string', minLength: 1, maxLength: max }
}
const option: JsonSchema = {
  type: 'object',
  properties: { value: short(128), label: short(1000), detail: short(1000) },
  required: ['value', 'label'],
  additionalProperties: false
}
export const QUESTIONS_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    questions: {
      type: 'array',
      minItems: 1,
      maxItems: 20,
      items: {
        type: 'object',
        properties: {
          id: short(128),
          question: short(1000),
          detail: short(1000),
          options: { type: 'array', maxItems: 12, items: option },
          multiple: { type: 'boolean' }
        },
        required: ['id', 'question'],
        additionalProperties: false
      }
    }
  },
  required: ['questions'],
  additionalProperties: false
}
export type QuestionsCheck =
  { ok: true, questions: Question[] } | { ok: false, problems: string[] }
export function checkQuestions (value: unknown): QuestionsCheck {
  const problems = checkValue(QUESTIONS_SCHEMA, value)
  if (problems.length > 0) return { ok: false, problems }
  const questions = (value as { questions: Question[] }).questions
  const ids = questions.map((question) => question.id)
  const repeated = ids.filter((id, index) => ids.indexOf(id) !== index)
  if (repeated.length > 0) {
    return { ok: false, problems: [`$.questions: repeated ids ${repeated.join(', ')}`] }
  }
  // The answers are plain objects by id: a name that every object inherits would read as
  // an answer nobody gave.
  const inherited = ids.filter((id) => id in {})
  if (inherited.length > 0) {
    return { ok: false, problems: [`$.questions: reserved ids ${inherited.join(', ')}`] }
  }
  return { ok: true, questions }
}
export function questionsPath (runDir: string, number: number): string {
  return join(runDir, `questions-${pad2(number)}.md`)
}
// The questions file holds the whole form, so the questions can be read and answered
// outside the session of the regulation.
export async function writeQuestions (
  path: string, title: string, questions: readonly Question[]
): Promise<void> {
  const body = JSON.stringify({ questions }, null, 2)
  const text = `# ${title}\n\n\`\`\`json\n${body}\n\`\`\`\n`
  await writeFileAtomic(path, text)
}
function labelOf (question: Question, value: string): string {
  return question.options?.find((item) => item.value === value)?.label ?? value
}
function chosen (question: Question, answer: Answer | undefined): string {
  if (answer === undefined) return 'без ответа'
  const labels = answer.values.map((value) => `«${labelOf(question, value)}»`)
  if (answer.custom !== undefined) labels.push('свой (custom)')
  return labels.join(', ')
}
export function answerText (answer: Answer | undefined): string {
  if (answer === undefined) return 'без ответа'
  const parts = answer.values.length > 0 ? [`selected ${answer.values.join(', ')}`] : []
  if (answer.custom !== undefined) parts.push(`custom: ${JSON.stringify(answer.custom)}`)
  return parts.join('; ')
}
// decisions.md keeps each question, the chosen option and the answer verbatim, without
// recommendations, like the decisions of the skill.
export async function appendDecisions (
  path: string, title: string, questions: readonly Question[], answers: Answers,
  by?: 'coordinator'
): Promise<void> {
  const who = by === 'coordinator' ? 'координатора' : 'пользователя'
  const lines = [`\n## ${title}\n`]
  questions.forEach((question, index) => {
    const answer = answers[question.id]
    lines.push(`${index + 1}. ${question.question}`)
    lines.push(`   - Выбранный вариант: ${chosen(question, answer)}`)
    lines.push(`   - Ответ ${who}: ${answerText(answer)}`)
  })
  await appendText(path, `${lines.join('\n')}\n`)
}
// The answers as the agent reads them: the question ids with the chosen values, the
// labels and the text of the Custom choice, unanswered questions named as such.
export function answersForAgent (
  questions: readonly Question[], answers: Answers
): string {
  const list = questions.map((question) => {
    const answer = answers[question.id]
    if (answer === undefined) return { id: question.id, answered: false }
    return {
      id: question.id,
      answered: true,
      values: answer.values,
      labels: answer.values.map((value) => labelOf(question, value)),
      ...(answer.custom === undefined ? {} : { custom: answer.custom })
    }
  })
  return JSON.stringify({ answers: list }, null, 2)
}
