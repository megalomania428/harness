// The Pi extension of the coordinator scenarios: every subagent:peer-message event of a
// session goes to the JSONL file STAND_PEER_LOG names, with the id of the session that
// took it.
import { appendFileSync } from 'node:fs'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
export default function (pi: ExtensionAPI): void {
  let sessionId = ''
  pi.on('session_start', (_event, ctx) => {
    sessionId = ctx.sessionManager.getSessionId()
  })
  pi.events.on('subagent:peer-message', (data) => {
    const file = process.env.STAND_PEER_LOG
    if (file === undefined) return
    appendFileSync(file, `${JSON.stringify({
      at: Date.now(), sessionId, channel: 'subagent:peer-message', data
    })}\n`)
  })
}
