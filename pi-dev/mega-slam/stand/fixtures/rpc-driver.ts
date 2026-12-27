// cspell:ignore subagents
// The Pi extension of the coordinator scenarios: `/rpc <method> <json params>` sends one
// request of the event-bus RPC of pi-subagents without a model turn and appends the
// reply to the JSONL file STAND_RPC_LOG names.
import { randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
export default function (pi: ExtensionAPI): void {
  const log = (record: Record<string, unknown>): void => {
    const file = process.env.STAND_RPC_LOG
    if (file !== undefined) {
      appendFileSync(file, `${JSON.stringify({ at: Date.now(), ...record })}\n`)
    }
  }
  pi.registerCommand('rpc', {
    description: 'Stand: one pi-subagents RPC request without a model turn',
    handler: async (args, ctx) => {
      const text = args.trim()
      const space = text.indexOf(' ')
      const method = space < 0 ? text : text.slice(0, space)
      const params: unknown = space < 0 ? undefined : JSON.parse(text.slice(space + 1))
      const requestId = randomUUID()
      const reply = await new Promise<unknown>((resolve) => {
        const timer = setTimeout(() => { // DevSkim: ignore DS172411
          const error = { code: 'stand_timeout', message: 'no reply' }
          resolve({ success: false, error })
        }, 60_000)
        const off = pi.events.on(`subagents:rpc:v1:reply:${requestId}`, (value) => {
          clearTimeout(timer)
          off()
          resolve(value)
        })
        pi.events.emit('subagents:rpc:v1:request', {
          version: 1, requestId, method, ...(params === undefined ? {} : { params })
        })
      })
      log({ sessionId: ctx.sessionManager.getSessionId(), method, params, reply })
    }
  })
}
