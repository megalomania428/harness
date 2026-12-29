import type { AgentAnswer, AgentFailure, StageContext } from '../../core/stage.ts'
import { consultHandler } from './consult.ts'
import { inspectHandler, precedentsHandler } from './scouts.ts'
// The answer of the architect of stage 1, one branch of inspection/answers.ts.
export interface ArchitectAction {
  action: 'inspect' | 'precedents' | 'ask' | 'consult' | 'spec'
  mode?: 'all' | 'main'
  keywords?: string[]
  // The request is about something else than the earlier ones: the scout sessions
  // compact before it.
  new_topic?: boolean
  inquiry_path?: string
  questions_path?: string
  question_path?: string
  spec_path?: string
  sha256?: string
}
export type ResearchAction = 'inspect' | 'precedents' | 'consult'
// The files of one architect turn, numbered by the turn.
export interface TurnPaths {
  stageNo: string
  turn: number
  spec: string
  inquiry: string
  questions: string
  consult: string
  facts: string
  // What a consultation is about besides the question and the contract files.
  subject?: readonly string[]
}
// The reports of a research that the next answer of the architect sums up in path.
export interface FactsSummary {
  path: string
  reports: string[]
}
// A handler goes on with its own data, is done with the event of the next turn of the
// architect, or is stalled: the human decides whether to repeat the action, and the
// reports on disk go to the architect if not.
export type ResearchStep =
  | { kind: 'working', data: unknown }
  | { kind: 'done', event: string, facts?: FactsSummary }
  | { kind: 'stalled', reason: string, facts?: FactsSummary }
// One research action of the architect. The requests of a handler carry a purpose of
// their own, so their answers and failures come back to it, not to the architect.
export interface ResearchHandler {
  readonly start: (
    ctx: StageContext, action: ArchitectAction, paths: TurnPaths
  ) => Promise<ResearchStep>
  readonly onAnswer: (
    ctx: StageContext, data: unknown, answer: AgentAnswer
  ) => Promise<ResearchStep>
  // Undefined pauses the run, as onFailure of a stage.
  readonly onFailure?: (
    ctx: StageContext, data: unknown, failure: AgentFailure
  ) => Promise<ResearchStep | undefined>
}
// The actions the stages hand over: the scouts take inspect and precedents, the
// reviewers consult. Without a handler the stage asks the human.
export const RESEARCH: Partial<Record<ResearchAction, ResearchHandler>> = {
  inspect: inspectHandler,
  precedents: precedentsHandler,
  consult: consultHandler
}
