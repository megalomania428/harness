// The Pi extension of the coordinator scenarios: every peer event of a session – a
// message, a request and a reply – goes to the JSONL file STAND_PEER_LOG names, with the
// id of the session that took it.
import { appendFileSync } from 'node:fs'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
const CHANNELS = ['subagent:peer-message', 'subagent:peer-request', 'subagent:peer-reply']
export default function (pi: ExtensionAPI): void {
  let sessionId = ''
  pi.on('session_start', (_event, ctx) => {
    sessionId = ctx.sessionManager.getSessionId()
  })
  for (const channel of CHANNELS) {
    pi.events.on(channel, (data) => {
      const file = process.env.STAND_PEER_LOG
      if (file === undefined) return
      const line = JSON.stringify({ at: Date.now(), sessionId, channel, data })
      appendFileSync(file, `${line}\n`)
    })
  }
}
