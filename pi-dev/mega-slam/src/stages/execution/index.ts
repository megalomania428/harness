import type { Stage } from '../../core/stage.ts'
import {
  EXECUTOR_PURPOSE, finishExecutor, replaceExecutor, startExecutor, type ExecutionData
} from './executor.ts'
import {
  finalAmendContext, finalAmended, finalAnswer, finalFailed, finalForm, finalFormAnswer,
  finalHuman, finalSettled, inFinish
} from './final.ts'
import {
  BRANCH_FORM, CHECK_FORM, CHECK_PURPOSE, COMMIT_PURPOSE, MESSAGE_QUESTION, branchAnswer,
  checkDone, checkFailed, checkRefusedAnswer, checkRefusedForm, humanMessage,
  moderatorFailed, moderatorMessage
} from './finish.ts'
import {
  ARCHITECT, FIXER_PURPOSE, agentStopped, amendContext, amendSettled, amended,
  checkAnswer, checkForm, checkFormAnswer, checkHuman, released, replaceFixer,
  researchAnswer, researchFailure
} from './fix.ts'
import {
  REPORT_FORM, checkExecutorReport, reportForm, reportFormAnswer
} from './report.ts'
// Stage 3 of the skill: the approved spec goes to the executor from the snapshot T0,
// the architect checks each run and sends specs of fixes to the fixer until it accepts.
// Stage 4, the final review of final.ts and the commit of finish.ts, goes on in the
// same stage.
function inReview (data: ExecutionData): boolean {
  return data.step === 'final' || inFinish(data)
}
// The tags of the questions of the human in the final review.
const FINAL_QUESTION = /^(ask|limit)-4-/
const amendedAction: NonNullable<Stage['onAmendAction']> = async (ctx, raw, action) =>
  (raw as ExecutionData).final === undefined
    ? await released(ctx, await amended(ctx, raw, action))
    : await finalAmended(ctx, raw, action)
const amendedSettled: NonNullable<Stage['onAmendSettled']> = async (ctx, raw, action) =>
  (raw as ExecutionData).final === undefined
    ? await released(ctx, await amendSettled(ctx, raw, action))
    : await finalSettled(ctx, raw, action)
export const executionStage: Stage = {
  id: 'execution',
  enter: startExecutor,
  onAnswer: async (ctx, raw, answer) => {
    const data = raw as ExecutionData
    // By the purpose first: a late answer may come at any step after an amendment.
    const { purpose } = answer
    if (purpose.startsWith(CHECK_PURPOSE)) return await checkDone(ctx, data, answer)
    if (purpose.startsWith(COMMIT_PURPOSE)) {
      return await moderatorMessage(ctx, data, answer)
    }
    if (inReview(data)) return await finalAnswer(ctx, data, answer)
    if (answer.purpose === ARCHITECT) return await checkAnswer(ctx, data, answer)
    if (answer.purpose === EXECUTOR_PURPOSE || answer.purpose === FIXER_PURPOSE) {
      return await checkExecutorReport(ctx, await finishExecutor(ctx, data, answer))
    }
    return await researchAnswer(ctx, data, answer)
  },
  onHuman: async (ctx, raw, tag, answers) => {
    const data = raw as ExecutionData
    if (tag.startsWith(MESSAGE_QUESTION)) {
      return await humanMessage(ctx, data, tag, answers)
    }
    return FINAL_QUESTION.test(tag)
      ? await finalHuman(ctx, data, tag, answers)
      : await checkHuman(ctx, data, tag, answers)
  },
  form: async (ctx, raw, tag) => {
    const data = raw as ExecutionData
    if (tag === REPORT_FORM) return await reportForm(ctx, data)
    if (tag.startsWith('check:')) return await checkForm(ctx, data, tag)
    if (tag.startsWith(CHECK_FORM)) return await checkRefusedForm(ctx, data, tag)
    // Nothing to ask: the answer of this form only repeats a step of the regulation.
    if (tag.startsWith(BRANCH_FORM)) return tag
    return await finalForm(ctx, data, tag)
  },
  onForm: async (ctx, raw, tag, value) => {
    const data = raw as ExecutionData
    if (tag === REPORT_FORM) return await reportFormAnswer(ctx, data, value)
    if (tag.startsWith('check:')) return await checkFormAnswer(ctx, data, tag, value)
    if (tag.startsWith(CHECK_FORM)) {
      return await checkRefusedAnswer(ctx, data, tag, value)
    }
    if (tag.startsWith(BRANCH_FORM)) return await branchAnswer(ctx, data, tag)
    return await finalFormAnswer(ctx, data, tag, value)
  },
  onFailure: async (ctx, raw, failure) => {
    const data = raw as ExecutionData
    const { purpose } = failure
    if (purpose.startsWith(CHECK_PURPOSE)) return await checkFailed(ctx, data, failure)
    if (purpose.startsWith(COMMIT_PURPOSE)) {
      return await moderatorFailed(ctx, data, failure)
    }
    if (inReview(data)) return await finalFailed(ctx, data, failure)
    if (failure.purpose === EXECUTOR_PURPOSE) {
      return await replaceExecutor(ctx, data, failure)
    }
    if (failure.purpose === FIXER_PURPOSE) return await replaceFixer(ctx, data, failure)
    if (failure.purpose === ARCHITECT) return undefined
    return await researchFailure(ctx, data, failure)
  },
  amendContext: (ctx, raw) => (raw as ExecutionData).final === undefined
    ? amendContext(ctx, raw)
    : finalAmendContext(ctx, raw),
  onAmendAction: amendedAction,
  onAmendSettled: amendedSettled,
  onAgentStopped: async (ctx, raw, agentKey, ended) =>
    await agentStopped(ctx, raw, agentKey, ended)
}
