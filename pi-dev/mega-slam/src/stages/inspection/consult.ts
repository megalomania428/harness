// cspell:ignore ревьюерам
import { basename } from 'node:path'
import type { StageContext } from '../../core/stage.ts'
import { reviewInputs, reviewers } from '../spec-review/assignments.ts'
import {
  consultAnswer, consultFailure, startConsult, type ConsultConfig, type Consultation,
  type Consulted
} from '../spec-review/consult.ts'
import type { ResearchHandler, ResearchStep } from './research.ts'
// The answers of stages 1 and 3 hold no decisions on remarks, so the replies to the
// arguments go to the file of the decisions made without the human.
const REPLIES = 'ответ на каждый довод – в autonomous-decisions.md вместе с решением, ' +
  'решение против большинства доводов – там же с пометкой «вопреки ревьюерам».'
const CONFIGS: Readonly<Partial<Record<string, ConsultConfig>>> = {
  1: {
    stageNo: '1',
    role: 'reviewer',
    prefix: 'inspection',
    template: { stage: 'inspection', name: 'reviewer-consult' },
    replies: REPLIES
  },
  3: {
    stageNo: '3',
    role: 'reviewer',
    prefix: 'execution',
    template: { stage: 'execution', name: 'reviewer-check-consult' },
    replies: REPLIES
  }
}
interface ConsultData { stageNo: string, consultation: Consultation }
function configOf (stageNo: string): ConsultConfig {
  const config = CONFIGS[stageNo]
  if (config === undefined) throw new Error(`no consultation for stage ${stageNo}`)
  return config
}
function researched (stageNo: string, step: Consulted): ResearchStep {
  if (step.kind === 'over') return { kind: 'done', event: step.event }
  const data: ConsultData = { stageNo, consultation: step.consultation }
  return { kind: 'working', data }
}
async function inputs (
  ctx: StageContext, question: string, subject: readonly string[]
): Promise<string> {
  const { runDir, task } = ctx.state
  return await reviewInputs(runDir, task.planPath, [question, ...subject])
}
// Every reviewer of the setup argues: stage 1 has had no round yet, and a reviewer that
// left a round of stage 2 left only that round.
export const consultHandler: ResearchHandler = {
  start: async (ctx, action, paths) => {
    const question = action.question_path ?? ''
    const step = await startConsult(ctx, {
      n: paths.turn,
      key: basename(question),
      question: `Вопрос архитектора – в файле \`${question}\`.`,
      inputs: await inputs(ctx, question, paths.subject ?? []),
      reviewers: reviewers(ctx.state.setup?.models.reviewer ?? [])
    }, configOf(paths.stageNo))
    return researched(paths.stageNo, step)
  },
  onAnswer: async (ctx, raw, answer) => {
    const { stageNo, consultation } = raw as ConsultData
    return researched(stageNo,
      await consultAnswer(ctx, consultation, answer, configOf(stageNo)))
  },
  onFailure: async (ctx, raw, failure) => {
    const { stageNo, consultation } = raw as ConsultData
    const step = await consultFailure(ctx, consultation, failure)
    return step === undefined ? undefined : researched(stageNo, step)
  }
}
