import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import type { Role } from '../templates.ts'
import type { Ledger } from './ledger.ts'
import type { ModelCatalog } from './models.ts'
import type { Answers, Question } from './questions.ts'
import type { RunState, SetupConfig, WorktreeInfo } from './state.ts'
export type UiContext = Pick<ExtensionContext, 'mode' | 'hasUI' | 'ui'>
// A request to an agent. The core builds the assignment from the template, adds
// wt_dir, run_dir and extra_dirs when the template asks for them, keeps the persistent
// session of the role and model and returns the checked answer to the stage.
export interface RequestSpec {
  role: Role
  model: string
  // The assignment template and its data besides wt_dir, run_dir and extra_dirs.
  template: { stage: string, name: string }
  data: Readonly<Record<string, string>>
  // An opaque tag of the stage that comes back with the answer.
  purpose: string
  // Another session of the same role and model, such as the second reviewer of a pair.
  slot?: string
  // A new session instead of the persistent one: on a decision of the architect or for
  // the next model of a role after the core gave up on the previous one.
  // An agent stopped by retire or by stop takes requests only with it or with revive.
  fresh?: boolean
  // The stopped agent goes on in its own session: only on a decision of the architect.
  revive?: boolean
  // What compact_context keeps before a request about something else.
  compact?: string
  // Text before the assignment, such as the problems of a previous answer.
  preface?: string
  // The stage number in the name of the assignment file, as in run-dir.md of the skill.
  stageNo?: string
}
// What a stage handler asks of the core. The core saves the effects together with the
// new stage data and the handled event, then does them, so a restart never sees half
// of a handler.
export type StageEffect =
  | { kind: 'request', stage: string, spec: RequestSpec }
  | { kind: 'ask', stage: string, title: string, questions: Question[], tag: string }
  | { kind: 'prompt', stage: string, title: string, tag: string }
  | { kind: 'retire', agentKey: string }
  // The core's own: what the leaving stage left open goes to the ledger, and the turn
  // of the agent, if given, is interrupted.
  | { kind: 'drop', note: string, agentKey?: string }
export interface AgentAnswer {
  agentKey: string
  role: Role
  model: string
  purpose: string
  value: unknown
  text: string
}
export interface AgentFailure {
  agentKey: string
  purpose: string
  reason: string
  // launch: the human declined the launch or pi-subagents failed, which is no failure of
  // the model and would meet every other model too.
  kind: 'model' | 'launch'
}
export interface AmendContext {
  architect: { model: string, slot?: string }
  state: string
  nextSpecPath: string
  fixSpecPath: string
}
export interface AmendAction {
  action: 'spec' | 'fix'
  spec_path?: string
  sha256?: string
  fix_spec_path?: string
}
// What a stage gets from the core; a stage touches agents, the human and the run files
// only through it.
export interface StageContext {
  readonly state: Readonly<RunState>
  readonly ledger: Ledger
  readonly catalog: () => ModelCatalog | undefined
  readonly ui: () => UiContext | undefined
  // The effects below take place after the handler returns; a request to an agent
  // with a request out waits until it is answered.
  readonly request: (spec: RequestSpec) => Promise<void>
  // Questions to the human; the answers come to onHuman with the tag.
  readonly ask: (title: string, questions: Question[], tag: string) => Promise<void>
  // A form the stage draws in form, kept until the human gives it a value.
  readonly prompt: (title: string, tag: string) => Promise<void>
  readonly retire: (agentKey: string) => Promise<void>
  // At once, not as effects: the status text of the agent's session, undefined before
  // its launch, and a message into its current turn, false when no turn takes it.
  readonly status: (agentKey: string) => Promise<string | undefined>
  readonly steer: (agentKey: string, text: string) => Promise<boolean>
  readonly update: (patch: { setup?: SetupConfig, worktree?: WorktreeInfo }) => void
  // The stage that makes the single commit of the project calls it; notes and
  // amendments are refused after it.
  readonly markCommitted: () => void
  // At once, not as an effect: a text for the human that waits for no answer.
  readonly notify: (text: string) => void
}
// What the form of a stage sees: it runs while the run goes on, so it only reads.
export interface FormContext {
  readonly state: Readonly<RunState>
  readonly catalog: () => ModelCatalog | undefined
  readonly ui: UiContext | undefined
}
export type StageStep =
  | { kind: 'continue', data: unknown }
  | { kind: 'exit', result: unknown }
// A handler of a stage: the stage data in, the next step out.
type Handler<A extends unknown[], R> =
  (ctx: StageContext, data: unknown, ...args: A) => Promise<R>
export interface Stage {
  readonly id: string
  readonly enter: (ctx: StageContext, input: unknown) => Promise<StageStep>
  readonly onAnswer: Handler<[answer: AgentAnswer], StageStep>
  readonly onHuman?: Handler<[tag: string, answers: Answers], StageStep>
  // Draws the form of a pending prompt outside the queue of the run, so commands and
  // completions go on while the human thinks; undefined leaves the prompt pending.
  readonly form?: (ctx: FormContext, data: unknown, tag: string) => Promise<unknown>
  // The value of the form, inside the queue; a paused run keeps it until continue.
  readonly onForm?: Handler<[tag: string, value: unknown], StageStep>
  // A failure the core gave up on; undefined pauses the run.
  readonly onFailure?: Handler<[failure: AgentFailure], StageStep | undefined>
  readonly amendContext?: (ctx: StageContext, data: unknown) => AmendContext | undefined
  readonly onAmendAction?: Handler<[action: AmendAction], StageStep>
  // none and stop of the architect on an amendment, which onAmendAction never sees.
  readonly onAmendSettled?: Handler<[action: 'none' | 'stop'], StageStep>
  // The stop of an agent the stage asked has ended; ended is false when its turn may
  // still go on, after a failed interrupt or a launch of unknown outcome.
  readonly onAgentStopped?: Handler<[agentKey: string, ended: boolean], StageStep>
}
// The stages in the order of the run; a stage exits with the input of the next one.
export const STAGE_ORDER = ['setup', 'inspection', 'spec-review', 'execution'] as const
export type StageRegistry = Readonly<Partial<Record<string, Stage>>>
