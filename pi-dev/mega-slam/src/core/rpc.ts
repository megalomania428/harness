// cspell:ignore subagents
import { randomUUID } from 'node:crypto'
import type { EventBus } from '@earendil-works/pi-coding-agent'
import { isRecord } from './schema.ts'
export const RPC_REQUEST = 'subagents:rpc:v1:request'
export const RPC_REPLY = 'subagents:rpc:v1:reply:'
export const COMPLETE_EVENT = 'subagent:async-complete'
export const SUPERVISOR_EVENT = 'subagent:supervisor-request'
export const PEER_REPLY_EVENT = 'subagent:peer-reply'
export const PEER_MESSAGE_EVENT = 'subagent:peer-message'
export class RpcError extends Error {
  readonly code: string
  constructor (code: string, message: string) {
    super(message)
    this.name = 'RpcError'
    this.code = code
  }
}
// The end of a run that the regulation launched with callerOwned.
export interface Completion {
  runId: string
  success: boolean
  // complete, failed, paused, stopped or unknown, as pi-subagents reports them.
  state: string
  interrupted: boolean
  output: string
  error?: string
}
export interface SupervisorRequest {
  runId: string
  replyTo: string
  agent: string
  reason: string
  message: string
}
export interface Launch {
  runId: string
  // The id interrupt, steer, status and the next resume take: the child session in
  // pi-web, the latest run in the terminal, which refuses the earlier ones.
  sessionKey: string
}
// The activity of a run, details.activity of status in pi-subagents 0.69.0-p007; a
// missing text field is empty.
export interface RunActivity {
  // The state of the run: running, paused, complete and so on.
  state: string
  // pi-web only: running, compacting, idle or closed.
  session: string
  lastActivityAt: string
  currentTool: string
  openTools: number
}
// A tool call of a turn in the turns view of status; a missing text field is empty.
export interface TurnTool {
  name: string
  args: string
  // An upper bound when approximate: the tools of a parallel batch end together.
  durationMs?: number
  approximate: boolean
  // ok, error, running or pending.
  outcome: string
}
// A turn of the agent: one assistant message with its tools.
export interface Turn {
  number: number
  startedAt: string
  endedAt: string
  stopReason: string
  text: string
  // input is the uncached part of the input of a provider with a prompt cache.
  tokens: { input: number, output: number, cacheRead: number, cacheWrite: number }
  tools: TurnTool[]
  toolsTruncated: boolean
}
// The last turns of a run, details.turns of status with view "turns" in pi-subagents
// 0.69.0-p007.
export interface RunTurns {
  total: number
  items: Turn[]
}
// The session that opened this one by peer.open, peerOpener of pi-subagents
// 0.69.0-p010.
export interface PeerOpener {
  sessionId: string
  sessionFile: string
}
// The answer of another session to a question of this one, subagent:peer-reply of
// pi-subagents 0.69.0-p010. status: replied, refused or expired; structured: the JSON
// of a replied interview, parseError: why it is no JSON.
export interface PeerReply {
  requestId: string
  to: string
  status: string
  message: string
  structured?: unknown
  parseError?: string
}
// A message of another session to the code of this one, subagent:peer-message of
// pi-subagents 0.69.0-p010. The sender is read from the headers of its session files;
// parents: the ids of its ancestors, the nearest first, chainBreak: why the chain ends
// before its root.
export interface PeerMessage {
  requestId: string
  message: string
  data: Record<string, unknown>
  sender: {
    sessionId: string
    sessionFile: string
    parents: string[]
    chainBreak?: string
  }
}
export interface Subagents {
  readonly ping: () => Promise<Record<string, unknown>>
  readonly spawn: (agent: string, task: string, model: string) => Promise<Launch>
  readonly resume: (id: string, message: string) => Promise<Launch>
  readonly steer: (id: string, message: string) => Promise<void>
  readonly interrupt: (id: string) => Promise<void>
  readonly status: (id: string) => Promise<string>
  readonly activity: (id: string) => Promise<RunActivity>
  readonly turns: (id: string, count: number) => Promise<RunTurns>
  readonly reply: (runId: string, replyTo: string, message: string) => Promise<void>
  readonly peerOpener: () => Promise<PeerOpener | undefined>
  // Queues a message to the code of another session and gives its request id; the
  // queue says nothing of the delivery.
  readonly peerMessage: (
    to: string, message: string, data: Record<string, unknown>
  ) => Promise<string>
  // Queues a card to another session, without a turn of its model and out of its context.
  readonly peerNote: (to: string, text: string, details: string) => Promise<void>
  // Asks the model of another session for a structured answer and gives the request id;
  // the answer comes as a PeerReply, the question waking a closed session only later.
  readonly peerAsk: (
    to: string, message: string, interview: Record<string, unknown>
  ) => Promise<string>
  // Withdraws an open question; an answer already given still comes as a PeerReply.
  readonly peerCancel: (requestId: string) => Promise<void>
  readonly onPeerReply: (handler: (reply: PeerReply) => void) => () => void
  readonly onPeerMessage: (handler: (message: PeerMessage) => void) => () => void
  readonly onComplete: (handler: (completion: Completion) => void) => () => void
  readonly onSupervisor: (handler: (request: SupervisorRequest) => void) => () => void
}
function text (value: unknown): string {
  return typeof value === 'string' ? value : ''
}
function either (value: string, fallback: string): string {
  return value !== '' ? value : fallback
}
// The run id of the reply of spawn or resume: details.runId in both hosts, asyncId as
// the older name in the terminal.
function runIdOf (data: Record<string, unknown>): string {
  const details = isRecord(data.details) ? data.details : {}
  return either(text(details.runId), text(details.asyncId))
}
function contentText (data: Record<string, unknown>): string {
  if (typeof data.text === 'string') return data.text
  const content = Array.isArray(data.content) ? data.content : []
  return content.map((part) => isRecord(part) ? text(part.text) : '').join('\n')
}
export function parseCompletion (data: unknown): Completion | undefined {
  if (!isRecord(data)) return undefined
  const runId = either(text(data.runId), text(data.id))
  if (runId === '') return undefined
  const results = Array.isArray(data.results) ? data.results : []
  const first = isRecord(results[0]) ? results[0] : {}
  const state = either(text(data.state), text(first.state))
  const output = either(text(first.output), text(data.summary))
  const error = text(first.error) !== '' ? text(first.error) : undefined
  return {
    runId,
    success: data.success === true,
    state,
    interrupted: data.interrupted === true || state === 'paused',
    output,
    ...(error === undefined ? {} : { error })
  }
}
export function parseSupervisor (data: unknown): SupervisorRequest | undefined {
  if (!isRecord(data) || text(data.runId) === '' || text(data.replyTo) === '') {
    return undefined
  }
  return {
    runId: text(data.runId),
    replyTo: text(data.replyTo),
    agent: text(data.agent),
    reason: text(data.reason),
    message: text(data.message)
  }
}
export function parsePeerReply (data: unknown): PeerReply | undefined {
  if (!isRecord(data) || text(data.requestId) === '' || text(data.to) === '' ||
    text(data.status) === '') return undefined
  return {
    requestId: text(data.requestId),
    to: text(data.to),
    status: text(data.status),
    message: text(data.message),
    ...(Object.hasOwn(data, 'structuredReply')
      ? { structured: data.structuredReply }
      : {}),
    ...(typeof data.structuredReplyParseError === 'string'
      ? { parseError: data.structuredReplyParseError }
      : {})
  }
}
// undefined for a card, for a message without data and for one without a sender.
export function parsePeerMessage (raw: unknown): PeerMessage | undefined {
  if (!isRecord(raw) || raw.kind !== 'message' || !isRecord(raw.data) ||
    !isRecord(raw.sender)) return undefined
  const { data, sender } = raw
  const sessionId = text(sender.sessionId)
  const sessionFile = text(sender.sessionFile)
  if (sessionId === '' || sessionFile === '') return undefined
  const parents = Array.isArray(sender.parents) ? sender.parents : []
  return {
    requestId: text(raw.requestId),
    message: text(raw.message),
    data,
    sender: {
      sessionId,
      sessionFile,
      parents: parents.map((parent) => isRecord(parent) ? text(parent.sessionId) : ''),
      ...(typeof sender.chainBreak === 'string' ? { chainBreak: sender.chainBreak } : {})
    }
  }
}
function parseActivity (data: Record<string, unknown>): RunActivity {
  const details = isRecord(data.details) ? data.details : {}
  const activity = isRecord(details.activity) ? details.activity : {}
  if (text(activity.state) === '' || typeof activity.openTools !== 'number') {
    throw new RpcError('bad_reply', 'status reply without activity')
  }
  return {
    state: text(activity.state),
    session: text(activity.session),
    lastActivityAt: text(activity.lastActivityAt),
    currentTool: text(activity.currentTool),
    openTools: activity.openTools
  }
}
function numberOf (value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}
function parseTool (value: unknown): TurnTool {
  const tool = isRecord(value) ? value : {}
  return {
    name: text(tool.name),
    args: text(tool.args),
    ...(typeof tool.durationMs === 'number' ? { durationMs: tool.durationMs } : {}),
    approximate: tool.approximate === true,
    outcome: text(tool.outcome)
  }
}
function parseTurn (value: unknown): Turn {
  const turn = isRecord(value) ? value : {}
  const tokens = isRecord(turn.tokens) ? turn.tokens : {}
  return {
    number: numberOf(turn.number),
    startedAt: text(turn.startedAt),
    endedAt: text(turn.endedAt),
    stopReason: text(turn.stopReason),
    text: text(turn.text),
    tokens: {
      input: numberOf(tokens.input),
      output: numberOf(tokens.output),
      cacheRead: numberOf(tokens.cacheRead),
      cacheWrite: numberOf(tokens.cacheWrite)
    },
    tools: Array.isArray(turn.tools) ? turn.tools.map(parseTool) : [],
    toolsTruncated: turn.toolsTruncated === true
  }
}
function parseTurns (data: Record<string, unknown>): RunTurns {
  const details = isRecord(data.details) ? data.details : {}
  const turns = isRecord(details.turns) ? details.turns : {}
  if (!Array.isArray(turns.items)) {
    throw new RpcError('bad_reply', 'status reply without turns')
  }
  return { total: numberOf(turns.total), items: turns.items.map(parseTurn) }
}
// The RPC of pi-subagents on the event bus of this Pi process: the reply listener goes
// up before the request, every run is caller-owned, so no completion wakes the model of
// the regulation session.
export function subagentsClient (events: EventBus, timeoutMs = 60_000): Subagents {
  const request = async (
    method: string, params?: Record<string, unknown>
  ): Promise<Record<string, unknown>> => await new Promise((resolve, reject) => {
    const requestId = randomUUID()
    const timer = setTimeout(() => { // DevSkim: ignore DS172411
      off()
      reject(new RpcError('timeout', `pi-subagents did not answer ${method}`))
    }, timeoutMs)
    const off = events.on(`${RPC_REPLY}${requestId}`, (raw) => {
      clearTimeout(timer)
      off()
      const reply = isRecord(raw) ? raw : {}
      if (reply.success !== true) {
        const error = isRecord(reply.error) ? reply.error : {}
        const code = either(text(error.code), 'failed')
        reject(new RpcError(code, either(text(error.message), method)))
        return
      }
      const data = isRecord(reply.data) ? reply.data : {}
      if (data.isError === true) {
        reject(new RpcError('tool_error', either(contentText(data), method)))
        return
      }
      resolve(data)
    })
    events.emit(RPC_REQUEST, {
      version: 1, requestId, method, ...(params === undefined ? {} : { params })
    })
  })
  const launched = (method: string, data: Record<string, unknown>): Launch => {
    const runId = runIdOf(data)
    if (runId === '') throw new RpcError('bad_reply', `${method} reply without a run id`)
    const details = isRecord(data.details) ? data.details : {}
    const web = isRecord(details.webAsync) ? text(details.webAsync.sessionId) : ''
    return { runId, sessionKey: either(web, runId) }
  }
  return {
    ping: async () => await request('ping'),
    spawn: async (agent, task, model) => {
      // Without acceptance: false pi-web judges the turn by the acceptance of the agent
      // name and wants a report of its own beside the answer of the regulation.
      return launched('spawn', await request('spawn',
        { agent, task, model, callerOwned: true, acceptance: false }))
    },
    resume: async (id, message) =>
      launched('resume', await request('resume', { id, message, callerOwned: true })),
    steer: async (id, message) => { await request('steer', { id, message }) },
    interrupt: async (id) => { await request('interrupt', { id }) },
    status: async (id) => contentText(await request('status', { id })),
    activity: async (id) => parseActivity(await request('status', { id })),
    turns: async (id, count) =>
      parseTurns(await request('status', { id, view: 'turns', turns: count })),
    reply: async (runId, replyTo, message) => {
      await request('reply', { runId, replyTo, message })
    },
    // A session nobody opened by peer.open gets null, which request reads as {}.
    peerOpener: async () => {
      const data = await request('peerOpener')
      const sessionId = text(data.sessionId)
      if (sessionId === '') return undefined
      return { sessionId, sessionFile: text(data.sessionFile) }
    },
    peerMessage: async (to, message, data) => {
      const reply = await request('peerMessage', { to, message, data })
      const requestId = text(reply.requestId)
      if (requestId === '') {
        throw new RpcError('bad_reply', 'peerMessage reply without a request id')
      }
      return requestId
    },
    peerNote: async (to, text, details) => {
      await request('peerNote', { to, text, level: 'info', details })
    },
    peerAsk: async (to, message, interview) => {
      const reply = await request('peerAsk',
        { to, reason: 'interview_request', message, interview })
      const requestId = text(reply.requestId)
      if (requestId === '') {
        throw new RpcError('bad_reply', 'peerAsk reply without a request id')
      }
      return requestId
    },
    peerCancel: async (requestId) => { await request('peerCancel', { requestId }) },
    onPeerReply: (handler) => events.on(PEER_REPLY_EVENT, (data) => {
      const reply = parsePeerReply(data)
      if (reply !== undefined) handler(reply)
    }),
    onPeerMessage: (handler) => events.on(PEER_MESSAGE_EVENT, (data) => {
      const message = parsePeerMessage(data)
      if (message !== undefined) handler(message)
    }),
    onComplete: (handler) => events.on(COMPLETE_EVENT, (data) => {
      const completion = parseCompletion(data)
      if (completion !== undefined) handler(completion)
    }),
    onSupervisor: (handler) => events.on(SUPERVISOR_EVENT, (data) => {
      const parsed = parseSupervisor(data)
      if (parsed !== undefined) handler(parsed)
    })
  }
}
// What a status text says of the agent: pi-web prints "session running|compacting|idle"
// and "task aborted" after a stopped turn, the terminal prints the state of the async
// run, paused after an interrupt; anything else stays unknown and is asked again later.
export function statusActivity (
  status: string
): 'running' | 'idle' | 'interrupted' | 'unknown' {
  if (/\bsession (running|compacting)\b/.test(status)) return 'running'
  if (/\b(task|last turn) aborted\b/.test(status)) return 'interrupted'
  if (/\bsession idle\b/.test(status)) return 'idle'
  if (/\b(state|status):?\s*(running|queued|starting)\b/i.test(status)) return 'running'
  if (/\b(state|status):?\s*(paused|stopped)\b/i.test(status)) return 'interrupted'
  if (/\b(state|status):?\s*(complete|completed|failed)\b/i.test(status)) return 'idle'
  return 'unknown'
}
