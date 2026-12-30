// cspell:ignore subagent
import { StringEnum, Type } from '@earendil-works/pi-ai'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { COORDINATOR_TOOL } from '../core/agents.ts'
import type { PendingPrompt, RunState } from '../core/state.ts'
import { selectRun, unreadLines } from './runs.ts'

// Pi asks tools to keep their output within 50 KB; the rest is for the other lines.
const QUESTIONS_BYTES = 40_000

const parameters = Type.Object({
  action: StringEnum(['status', 'questions'] as const, {
    description: 'status: the phase, the stage, the pause, the agents at work and the ' +
      'number of waiting questions; questions: the open questions in full'
  }),
  run: Type.Optional(Type.String({
    description: 'The run: its path from the specs repository, as the questions of the ' +
      'run name it, or its absolute path. Without it, the only unfinished run this ' +
      'session coordinates'
  }))
})

function statusText (state: Readonly<RunState>, described: string): string {
  return `${described}\nкаталог: ${state.runDir}\nсессия регламента: ${state.sessionId}`
}

function waiting (prompt: Readonly<PendingPrompt>, sessionId: string): string {
  if (prompt.reply !== undefined) return 'ответ получен, прогон его ещё не обработал'
  if (prompt.questions === undefined) {
    return 'форма этапа, ответ только в сессии регламента'
  }
  const peer = prompt.peer
  if (peer?.requestId !== undefined && peer.to === sessionId) {
    return `ждёт ответа этой сессии (запрос ${peer.requestId}): subagent_supervisor reply`
  }
  // The request arrives before the run saves its id, after a refused answer too.
  if (peer?.requestId === undefined) {
    return 'номера открытого запроса нет: если запрос пришёл и ещё открыт, ответ – ' +
      'subagent_supervisor reply, иначе – формой в сессии регламента'
  }
  return 'запрос этой сессии не ждёт, ответ – формой в сессии регламента'
}

function questionsText (state: Readonly<RunState>, sessionId: string): string {
  const head = `mega-slam: ${state.runRel}`
  if (state.prompts.length === 0) return `${head}\nоткрытых вопросов нет`
  let room = QUESTIONS_BYTES
  const parts = state.prompts.map((prompt) => {
    const lines = [`${prompt.id}: ${prompt.title}`, waiting(prompt, sessionId)]
    if (prompt.file !== undefined) lines.push(`файл: ${prompt.file}`)
    if (prompt.questions !== undefined && prompt.reply === undefined) {
      const body = JSON.stringify({ questions: prompt.questions }, null, 2)
      const size = Buffer.byteLength(body)
      if (size <= room) {
        room -= size
        lines.push(`\`\`\`json\n${body}\n\`\`\``)
      } else {
        lines.push('вопросы не поместились, целиком они в файле')
      }
    }
    return lines.join('\n')
  })
  return [head, ...parts].join('\n\n')
}

// The tool of the coordinator of a run. It reads the saved state itself, so it answers
// with the regulation session closed too; the session id comes from Pi, not from the
// model. describe is the text of /mega-slam status.
export function registerCoordinatorTool (
  pi: Pick<ExtensionAPI, 'registerTool'>, describe: (state: Readonly<RunState>) => string
): void {
  pi.registerTool({
    name: COORDINATOR_TOOL,
    label: 'Mega-slam run',
    description: 'Read a mega-slam run this session coordinates: its state or its open ' +
      'questions, as last saved by the regulation session. Any other session is refused.',
    parameters,
    execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
      const sessionId = ctx.sessionManager.getSessionId()
      const { state, unread } = await selectRun(params.run, sessionId)
      const text = params.action === 'status'
        ? statusText(state, describe(state))
        : questionsText(state, sessionId)
      return {
        content: [{ type: 'text', text: [text, ...unreadLines(unread)].join('\n') }],
        details: undefined
      }
    }
  })
}
