import type { Stage } from '../../core/stage.ts'
import {
  EXECUTOR_PURPOSE, finishExecutor, replaceExecutor, startExecutor, type ExecutionData
} from './executor.ts'
import {
  REPORT_FORM, checkExecutorReport, reportForm, reportFormAnswer
} from './report.ts'
// Stage 3 of the skill: the approved spec goes to the executor from the snapshot T0.
export const executionStage: Stage = {
  id: 'execution',
  enter: startExecutor,
  onAnswer: async (ctx, data, answer) => {
    if (answer.purpose !== EXECUTOR_PURPOSE) return { kind: 'continue', data }
    const finished = await finishExecutor(ctx, data as ExecutionData, answer)
    return await checkExecutorReport(ctx, finished)
  },
  form: async (ctx, data, tag) => {
    if (tag !== REPORT_FORM) return undefined
    return await reportForm(ctx, data as ExecutionData)
  },
  onForm: async (ctx, data, tag, value) => {
    if (tag !== REPORT_FORM) return { kind: 'continue', data }
    return await reportFormAnswer(ctx, data as ExecutionData, value)
  },
  onFailure: async (ctx, data, failure) => {
    if (failure.purpose !== EXECUTOR_PURPOSE) return undefined
    return await replaceExecutor(ctx, data as ExecutionData, failure)
  }
}
