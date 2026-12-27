import type { Stage } from '../../core/stage.ts'
import {
  EXECUTOR_PURPOSE, finishExecutor, replaceExecutor, startExecutor, type ExecutionData
} from './executor.ts'
import {
  ARCHITECT, FIXER_PURPOSE, agentStopped, amendContext, amendSettled, amended,
  checkAnswer, checkForm, checkFormAnswer, checkHuman, released, replaceFixer,
  researchAnswer, researchFailure
} from './fix.ts'
import {
  REPORT_FORM, checkExecutorReport, reportForm, reportFormAnswer
} from './report.ts'
// Stage 3 of the skill: the approved spec goes to the executor from the snapshot T0, the
// architect checks each run and sends specs of fixes to the fixer until it accepts.
const amendedAction: NonNullable<Stage['onAmendAction']> = async (ctx, raw, action) =>
  await released(ctx, await amended(ctx, raw, action))
const amendedSettled: NonNullable<Stage['onAmendSettled']> = async (ctx, raw, action) =>
  await released(ctx, await amendSettled(ctx, raw, action))
export const executionStage: Stage = {
  id: 'execution',
  enter: startExecutor,
  onAnswer: async (ctx, raw, answer) => {
    const data = raw as ExecutionData
    if (answer.purpose === ARCHITECT) return await checkAnswer(ctx, data, answer)
    if (answer.purpose === EXECUTOR_PURPOSE || answer.purpose === FIXER_PURPOSE) {
      return await checkExecutorReport(ctx, await finishExecutor(ctx, data, answer))
    }
    return await researchAnswer(ctx, data, answer)
  },
  onHuman: async (ctx, raw, tag, answers) =>
    await checkHuman(ctx, raw as ExecutionData, tag, answers),
  form: async (ctx, raw, tag) => {
    const data = raw as ExecutionData
    if (tag === REPORT_FORM) return await reportForm(ctx, data)
    return await checkForm(ctx, data, tag)
  },
  onForm: async (ctx, raw, tag, value) => {
    const data = raw as ExecutionData
    if (tag === REPORT_FORM) return await reportFormAnswer(ctx, data, value)
    return await checkFormAnswer(ctx, data, tag, value)
  },
  onFailure: async (ctx, raw, failure) => {
    const data = raw as ExecutionData
    if (failure.purpose === EXECUTOR_PURPOSE) {
      return await replaceExecutor(ctx, data, failure)
    }
    if (failure.purpose === FIXER_PURPOSE) return await replaceFixer(ctx, data, failure)
    if (failure.purpose === ARCHITECT) return undefined
    return await researchFailure(ctx, data, failure)
  },
  amendContext,
  onAmendAction: amendedAction,
  onAmendSettled: amendedSettled,
  onAgentStopped: async (ctx, raw, agentKey, ended) =>
    await agentStopped(ctx, raw, agentKey, ended)
}
