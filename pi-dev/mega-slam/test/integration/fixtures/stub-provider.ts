// A deterministic provider for the integration tests: the moderator first answers out
// of schema, then, on the correction, with a valid setup; every call is appended to the
// JSONL file STUB_AUDIT names, with whether it came from an agent of the regulation.
import { appendFileSync } from 'node:fs'
import type { Context } from '@earendil-works/pi-ai'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { textTurn } from '../../../src/core/models.ts'
const choice = (id: string): { id: string, thinking: string } => ({ id, thinking: 'off' })
const PAIR = [choice('fixture/worker'), choice('fixture/lead')]
export const SETUP = {
  variant: '06',
  models: {
    architect: [choice('fixture/lead')],
    scout: [choice('fixture/worker')],
    reviewer: PAIR,
    expert: [choice('fixture/lead')],
    executor: PAIR,
    fixer_simple: PAIR,
    fixer_complex: PAIR
  },
  idle_minutes: 5,
  repo_syllable: 'work',
  task_syllable: 'demo',
  reason: 'fixture'
}
function textOf (message: Context['messages'][number]): string {
  const content = (message as { content?: unknown }).content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((part: { text?: string }) => part.text ?? '').join('\n')
}
function reply (lastUser: string): string {
  const fence = (value: unknown): string => `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``
  // pi-subagents wraps a resumed message into its own text, and the assignment itself
  // mentions answers out of schema: only the correction has this line.
  if (lastUser.includes('Ответ не по схеме задания:')) return fence(SETUP)
  if (lastUser.includes('Модератор: настройка прогона')) return fence({ variant: '06' })
  return 'nothing to do'
}
export default function (pi: ExtensionAPI): void {
  pi.registerProvider('fixture', {
    baseUrl: 'http://fixture.invalid', // DevSkim: ignore DS137138
    apiKey: 'fixture',
    api: 'openai-completions',
    models: ['lead', 'worker'].map((id) => ({
      id,
      name: id,
      reasoning: false,
      input: ['text' as const],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000,
      maxTokens: 4096
    })),
    streamSimple: (model, context) => {
      const users = context.messages.filter((message) => message.role === 'user')
        .map(textOf)
      const lastUser = users.at(-1) ?? ''
      const text = reply(lastUser)
      const audit = process.env.STUB_AUDIT
      if (audit !== undefined) {
        appendFileSync(audit, `${JSON.stringify({
          model: model.id,
          agent: (context.systemPrompt ?? '').includes('agent of a mega-slam run'),
          users: users.length,
          lastUser: lastUser.slice(0, 200)
        })}\n`)
      }
      return textTurn(model, text)
    }
  })
}
