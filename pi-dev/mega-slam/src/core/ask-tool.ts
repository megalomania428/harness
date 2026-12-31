import { Type } from '@earendil-works/pi-ai'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { askHuman } from './form.ts'
import { answersForAgent, checkQuestions } from './questions.ts'
const option = Type.Object({
  value: Type.String(),
  label: Type.String(),
  detail: Type.Optional(Type.String())
})
const parameters = Type.Object({
  questions: Type.Array(Type.Object({
    id: Type.String(),
    question: Type.String(),
    detail: Type.Optional(Type.String()),
    options: Type.Optional(Type.Array(option)),
    multiple: Type.Optional(Type.Boolean())
  }), { minItems: 1, maxItems: 20 })
})
interface ToolText {
  content: Array<{ type: 'text', text: string }>
  details: undefined
}
function result (text: string): ToolText {
  return { content: [{ type: 'text', text }], details: undefined }
}
// The ask_user of a session with UI that has none: the same question form, tabbed in
// the TUI and select and input dialogs elsewhere, with the answers in the same turn.
export function registerAskTool (pi: Pick<ExtensionAPI, 'registerTool'>): void {
  pi.registerTool({
    name: 'ask_user',
    label: 'Ask user',
    description: 'Ask the user a set of questions in a form. Every question has an id ' +
      'and a text, optional detail, optional options of value and label with optional ' +
      'detail, and multiple to allow several options; the form always offers a custom ' +
      'answer, and the user may leave any question unanswered.',
    parameters,
    execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
      const check = checkQuestions(params)
      if (!check.ok) return result(`Invalid questions: ${check.problems.join('; ')}`)
      if (!ctx.hasUI) return result('The form needs a UI of Pi.')
      const answers = await askHuman(ctx, check.questions, signal)
      if (answers === undefined) return result('The user put the form off unanswered.')
      return result(answersForAgent(check.questions, answers))
    }
  })
}
