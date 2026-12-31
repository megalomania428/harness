import { basename, join, resolve } from 'node:path'
import type { Role } from '../templates.ts'
import { readJson, writeFileAtomic } from './fs.ts'
import type { ModelChoice } from './models.ts'
import type { Answers, Question } from './questions.ts'
import { isRecord } from './schema.ts'
import type { AgentAnswer, StageEffect } from './stage.ts'
export const STATE_FILE = 'state.json'
// The model lists of the setup answer, keyed as in setup/answers.ts.
export const MODEL_ROLES = [
  'architect', 'scout', 'reviewer', 'expert', 'executor', 'fixer_simple', 'fixer_complex'
] as const
export type ModelRole = typeof MODEL_ROLES[number]
export interface SetupConfig {
  variant: string
  models: Record<ModelRole, ModelChoice[]>
  idle_minutes: number
  repo_syllable: string
  task_syllable: string
  reason: string
}
export interface WorktreeInfo {
  wtDir: string
  branch: string
  head: string
  // Changes of the main work tree the human left out of the run, for its outcome.
  dirty?: number
}
// The pi-web session that opened the regulation session; the questions and the outcome
// of the run go to it. reported: the request id of the outcome question; settled: its
// answer came, so nothing is left to withdraw.
export interface Coordinator {
  sessionId: string
  sessionFile: string
  reported?: string
  settled?: boolean
}
// A request the agent has not answered yet; it survives a restart of the regulation.
export interface PendingRequest {
  // Written before the RPC call, so a restart can tell a request that may have reached
  // pi-subagents from one that did not.
  operationId: string
  stage: string
  purpose: string
  // The assignment whose answer schema checks the reply.
  answer: { stage: string, name: string }
  assignmentPath: string
  sentAt: string
  // Known once pi-subagents accepted the launch; the completion carries the same id.
  runId?: string
  // The message being sent, written before the RPC call: a launch of unknown outcome
  // repeats it, not the assignment.
  message?: string
  corrections: number
  failures: number
  // Stopped by a pause of the run and continued by /mega-slam continue.
  interrupted?: boolean
  // The run the pause interrupted: only its paused completion is no Stop of the human.
  pauseFor?: string
  // The run the exit of its stage interrupted: only its interrupted completion is no Stop
  // of the human.
  dropFor?: string
  // The completion that arrived during a pause, handled after it.
  held?: { success: boolean, state: string, output: string, error?: string }
  // The agent asked the human and waits for the answers.
  asking?: boolean
  // pi-subagents refused a resume of a running child; the request goes out again later.
  deferred?: string
  // The deferred message is the text of a watcher: its later send tells its outcome.
  deferredWatch?: boolean
  // Waits for /mega-slam continue after a failure or a launch of unknown outcome.
  stale?: boolean
  // pi-subagents was not called for the message, or for the assignment without one:
  // continue sends it and asks nobody whether the launch happened.
  unsent?: boolean
  // pi-subagents may have started the launch: no new one without a check or the human.
  unknownLaunch?: boolean
  // When the message of the launch went out: the idle watch counts from it until the
  // first activity of the run.
  launchedAt?: string
  // The run a watcher interrupts: only its interrupted completion is no Stop of the
  // human. A new launch clears it.
  watchFor?: string
  // Since when a resume after an interrupt of a watcher finds no session file of the
  // child; a launch clears it.
  missingSince?: string
}
export interface AgentRecord {
  // The role and the model; one persistent session per key.
  key: string
  role: Role
  model: string
  sessionKey?: string
  // The session key is a run id: the terminal, where a new run follows each resume.
  sessionByRun?: boolean
  runIds: string[]
  pending?: PendingRequest
  // The regulation stops the agent: its completion retires it. A request dropped by the
  // exit of its stage: its completion is discarded, and the agent takes no new request
  // until it ends.
  intent?: 'retire' | 'drop'
  retired?: boolean
  // Notes of the human for the next request of the agent.
  notes: string[]
}
export type PromptTarget =
  | { kind: 'agent', agentKey: string }
  | { kind: 'supervisor', agentKey: string, runId: string, replyTo: string }
  | { kind: 'stage', stage: string, tag: string }
  | { kind: 'relaunch', agentKey: string }
// What the human gave to a prompt; a paused run keeps it until /mega-slam continue.
export type PromptReply =
  | { kind: 'answers', answers: Answers, by?: 'coordinator' }
  | { kind: 'form', value: unknown }
// What a request to the coordinator is about: a question set, a stage form or a pause.
export interface PeerItem {
  id: string
  title: string
  // The questions file; a stage form and a pause have none.
  file?: string
  questions?: Question[]
  // A pause has none.
  target?: PromptTarget
  reply?: PromptReply
  // The request to the coordinator: its id while it waits for an answer, the session it
  // went to and the answers out of shape it gave so far. over: the coordinator is done
  // with it, so a reopened run does not ask again.
  peer?: { requestId?: string, to: string, corrections: number, over?: boolean }
}
// A question set or a stage form the human has not answered; /mega-slam answer shows it
// again, a reopened regulation session shows it at once.
export interface PendingPrompt extends PeerItem {
  target: PromptTarget
  // The answers are in decisions.md; written after the reply itself, so a restart in
  // between writes them again rather than never.
  recorded?: boolean
}
// ask: what the coordinator hears of the pause; a pause by a command has none.
export interface Pause {
  since: string
  reason: string
  ask?: PeerItem
}
// An open idle episode of an agent; the closed ones live in the ledger only.
export interface IdleEpisode {
  runId: string
  // The last activity of the run, or its launch before the first activity.
  start: string
  detectedAt: string
  // The tool status showed open when the episode opened; empty without one.
  tool: string
}
// The escalation of an idle episode to the moderator, kept across restarts.
export interface Escalation {
  runId: string
  // The start of its episode: a new episode of the same run escalates anew.
  start: string
  // asked: the request to the moderator is queued or out; waiting: the moderator said
  // wait at the time at; prompting: the agent is interrupted for the prompt.
  status: 'asked' | 'waiting' | 'prompting'
  at: string
  // The turns of the last summary.
  turns: number
  reason?: string
  prompt?: string
  // The ledger has told that the moderator is stopped.
  stopped?: boolean
}
// What the coordinator asks of the run by its tool, each as the command of the name.
export type RunAction =
  | { kind: 'pause' | 'continue' }
  | { kind: 'note', agent: string, text: string }
  // Without a question the text is a new edition of the task.
  | { kind: 'amend', question?: string, text: string }
// How an action ended: saved together with its change, so a repeat of the request is
// known, and read by the tool of the coordinator. The tool makes the request id itself:
// it knows the id even when pi-subagents confirms no sending.
export interface ActionOutcome {
  requestId: string
  kind: RunAction['kind']
  text: string
  refused?: boolean
}
export type RunPhase = 'setup' | 'stage' | 'waiting' | 'done' | 'stopped'
// An amendment on its way to task.md or decisions.md; the offset is the size of the file
// before the first try, so a write a crash left unrecorded is not repeated.
export interface ContractWrite {
  path: string
  text: string
  offset?: number
}
// What a run is from its first moment: where it lives and what it was started with.
export interface RunIdentity {
  runRel: string
  runDir: string
  specsRepo: string
  mainDir: string
  // The regulation session that owns the run.
  sessionId: string
  task: { argument: string, planPath?: string }
  slug: string
  topic?: string
  // The model of the session when /mega-slam started: the moderator and the default
  // architect.
  sessionModel: string
}
export interface RunState extends RunIdentity {
  version: 1
  phase: RunPhase
  stage?: { id: string, data: unknown }
  // The stage a waiting run enters once its module is registered.
  next?: { id: string, input: unknown }
  results: Record<string, unknown>
  setup?: SetupConfig
  worktree?: WorktreeInfo
  coordinator?: Coordinator
  paused?: Pause
  // The open idle episodes of the watch by agent key.
  // pausedAt: when the watch last saw a pause, so a run its interrupt missed is not
  // idle for the time of the pause.
  // escalations: the escalations of the episodes to the moderator by agent key.
  watch?: {
    episodes: Record<string, IdleEpisode>
    pausedAt?: string
    escalations?: Record<string, Escalation>
  }
  committed: boolean
  agents: Record<string, AgentRecord>
  prompts: PendingPrompt[]
  // Questions to the coordinator that the run withdraws and pi-subagents has not
  // confirmed yet.
  withdrawals?: string[]
  // Answered question sets, for amendments of an answer.
  answered: Array<{ file: string, questions: Question[] }>
  // The outcomes of the latest actions of the coordinator.
  actions?: ActionOutcome[]
  // Amendments waiting for the architect.
  amends: string[]
  // The contract writes of saved amendments that may not have reached their files.
  contractWrites?: ContractWrite[]
  // An accepted answer until its stage handled it, so a restart cannot lose it.
  inbox?: { stage: string, answer: AgentAnswer }
  // The stops of agents until the stages that asked them handled them, as inbox.
  stops?: Array<{ stage: string, agentKey: string, ended: boolean }>
  // What a stage handler asked for, saved with its new data and done after it.
  outbox?: StageEffect[]
  counters: { questions: number, assignments: number, prompts: number }
}
// The state of a run that has just begun: the setup stage, no agents, no questions.
export function newRunState (identity: RunIdentity): RunState {
  return {
    version: 1,
    ...identity,
    phase: 'setup',
    results: {},
    committed: false,
    agents: {},
    prompts: [],
    answered: [],
    amends: [],
    counters: { questions: 0, assignments: 0, prompts: 0 }
  }
}
// The answered questions as an amendment names them.
export function answeredQuestions (state: Readonly<RunState>): string[] {
  return state.answered.flatMap((set) => set.questions
    .map((question) => `${basename(set.file)}: ${question.question}`))
}
// Everything a request to the coordinator may be about, with the saved objects.
export function peerItems (state: Readonly<RunState>): PeerItem[] {
  const ask = state.paused?.ask
  return ask === undefined ? [...state.prompts] : [...state.prompts, ask]
}
export function statePath (runDir: string): string {
  return join(runDir, STATE_FILE)
}
export async function saveState (state: RunState): Promise<void> {
  const text = `${JSON.stringify(state, null, 2)}\n`
  await writeFileAtomic(statePath(state.runDir), text)
}
export async function loadState (runDir: string): Promise<RunState> {
  const value = await readJson(statePath(runDir))
  // The start of a run by an older version saved a relative SPECS_REPO as it was.
  if (!isRecord(value) || value.version !== 1 || typeof value.runDir !== 'string' ||
    resolve(value.runDir) !== resolve(runDir)) {
    throw new Error(`${statePath(runDir)} is not a state of this run`)
  }
  return value as unknown as RunState
}
