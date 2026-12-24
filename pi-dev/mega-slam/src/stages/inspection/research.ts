import type { AgentAnswer, AgentFailure, StageContext } from '../../core/stage.ts'
// The answer of the architect of stage 1, one branch of inspection/answers.ts.
export interface ArchitectAction {
  action: 'inspect' | 'precedents' | 'ask' | 'consult' | 'spec'
  mode?: 'all' | 'main'
  keywords?: string[]
  inquiry_path?: string
  questions_path?: string
  question_path?: string
  spec_path?: string
  sha256?: string
}
export type ResearchAction = 'inspect' | 'precedents' | 'consult'
// The files of one architect turn, numbered by the turn.
export interface TurnPaths {
  turn: number
  spec: string
  inquiry: string
  questions: string
  consult: string
  facts: string
}
// A handler goes on with its own data, or is done with the event of the next turn of
// the architect.
export type ResearchStep =
  | { kind: 'working', data: unknown }
  | { kind: 'done', event: string }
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
// The actions stage 1 hands over: task 050 adds inspect and precedents, the end-to-end
// task the consultation of task 090. Without a handler the stage asks the human.
export const RESEARCH: Partial<Record<ResearchAction, ResearchHandler>> = {}
