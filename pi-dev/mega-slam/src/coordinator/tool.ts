// cspell:ignore subagent
import { StringEnum, Type } from '@earendil-works/pi-ai'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { COORDINATOR_TOOL } from '../core/agents.ts'
import type { Subagents } from '../core/rpc.ts'
import { answeredQuestions, type PendingPrompt, type RunState } from '../core/state.ts'
import {
  ACTION_KINDS, actionOfCall, checkReadCall, HIDDEN_QUESTIONS, listed, sendAction
} from './action.ts'
import { selectRun, unreadLines } from './runs.ts'

// Pi asks tools to keep their output within 50 KB; the rest is for the other lines.
const QUESTIONS_BYTES = 40_000
const ANSWERED_BYTES = 15_000
// A refusal may name every agent; the status needs its first line only.
const OUTCOME_CHARS = 300

const parameters = Type.Object({
  action: StringEnum(['status', 'questions', ...ACTION_KINDS] as const, {
    description: 'status: the phase, the stage, the pause, the agents, the answered ' +
      'questions and the outcomes of the actions; questions: the open questions in ' +
      'full; amend: a new answer to an answered question or, without question, a new ' +
      'edition of the task; note: a note to an agent; pause: interrupts the agents at ' +
      'work; continue: lifts any pause, that of the human too'
  }),
  agent: Type.Optional(Type.String({
    description: 'note only: the agent, as status lists it'
  })),
  question: Type.Optional(Type.String({
    description: 'amend only: the answered question, as status lists it'
  })),
  text: Type.Optional(Type.String({
    description: 'amend: the new answer or the new edition of the task; note: the note'
  })),
  run: Type.Optional(Type.String({
    description: 'The run: its path from the specs repository, as the questions of the ' +
      'run name it, or its absolute path. Without it, the only unfinished run this ' +
      'session coordinates'
  }))
// A dropped unknown parameter would change the action: amend with a misnamed question
// would be a new edition of the task.
}, { additionalProperties: false })

function statusText (state: Readonly<RunState>, described: string): string {
  const lines = [described, `каталог: ${state.runDir}`,
    `сессия регламента: ${state.sessionId}`]
  const agents = Object.keys(state.agents)
  if (agents.length > 0) {
    lines.push('агенты, agent для note:', listed(agents, ANSWERED_BYTES))
  }
  const answered = answeredQuestions(state)
  if (answered.length > 0) {
    lines.push('отвеченные вопросы, question для amend:',
      listed(answered, ANSWERED_BYTES, HIDDEN_QUESTIONS))
  }
  const actions = state.actions ?? []
  if (actions.length > 0) {
    lines.push('действия координатора:')
    for (const { requestId, kind, text, refused } of actions) {
      lines.push(`- ${requestId} ${kind}: ${refused === true ? 'отказ – ' : ''}` +
        [...text.split('\n')[0]].slice(0, OUTCOME_CHARS).join(''))
    }
  }
  return lines.join('\n')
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
// with the regulation session closed too, and leaves every change to that session; the
// session id comes from Pi, not from the model. describe is the text of /mega-slam
// status.
export function registerCoordinatorTool (
  pi: Pick<ExtensionAPI, 'registerTool'>, rpc: Subagents,
  describe: (state: Readonly<RunState>) => string
): void {
  pi.registerTool({
    name: COORDINATOR_TOOL,
    label: 'Mega-slam run',
    description: 'Read a mega-slam run this session coordinates – its state or open ' +
      'questions, as last saved by the regulation session – or act on it: amend an ' +
      'answer or the task, leave a note to an agent, pause, continue. An action waits ' +
      'for its outcome up to a minute. Any other session is refused.',
    parameters,
    execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
      const sessionId = ctx.sessionManager.getSessionId()
      const kind = ACTION_KINDS.find((item) => item === params.action)
      const action = kind === undefined ? undefined : actionOfCall(kind, params)
      if (kind === undefined) checkReadCall(params.action, params)
      const { state, unread } = await selectRun(params.run, sessionId)
      // An unread directory may hold another run of the session, the one it means.
      if (action !== undefined && unread.length > 0) {
        throw new Error(['действие не отправлено: найдены не все прогоны, укажи run; ' +
          `прочитан ${state.runRel}`, ...unreadLines(unread)].join('\n'))
      }
      let text: string
      if (action !== undefined) {
        text = await sendAction(rpc, state, sessionId, action, signal)
      } else if (params.action === 'status') {
        text = statusText(state, describe(state))
      } else {
        text = questionsText(state, sessionId)
      }
      return {
        content: [{ type: 'text', text: [text, ...unreadLines(unread)].join('\n') }],
        details: undefined
      }
    }
  })
}
