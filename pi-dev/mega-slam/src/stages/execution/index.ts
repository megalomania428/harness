import type { Stage, StageContext, StageStep } from '../../core/stage.ts'
import {
  EXECUTOR_PURPOSE, finishExecutor, replaceExecutor, startExecutor, type ExecutionData
} from './executor.ts'
// The report check of task 120 takes the answer of the executor from here, after its
// snapshot, bundles and the check of the attachments.
async function reportPending (
  ctx: StageContext, data: ExecutionData
): Promise<StageStep> {
  await ctx.ledger.event(`ответ исполнителя ${data.run.n} ждёт проверки отчёта`)
  return { kind: 'continue', data }
}
// Stage 3 of the skill: the approved spec goes to the executor from the snapshot T0.
export const executionStage: Stage = {
  id: 'execution',
  enter: startExecutor,
  onAnswer: async (ctx, data, answer) => {
    if (answer.purpose !== EXECUTOR_PURPOSE) return { kind: 'continue', data }
    const finished = await finishExecutor(ctx, data as ExecutionData, answer)
    return await reportPending(ctx, finished)
  },
  onFailure: async (ctx, data, failure) => {
    if (failure.purpose !== EXECUTOR_PURPOSE) return undefined
    return await replaceExecutor(ctx, data as ExecutionData, failure)
  }
}
