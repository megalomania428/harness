// cspell:ignore inquiry скаут
// The fixture of the end of the execution stage, which tasks 130–150 bring: the stage
// leaves at once; with STAND_FULL=1 it first puts a scout, an executor and a reviewer
// to work and leaves on the answer of the scout: it stops the executor and the exit
// drops the request of the reviewer. The coordinator scenarios run it after the real
// setup, inspection and spec-review stages; the stand copies it into a copy of the
// package.
import type { Stage, StageContext, StageStep } from '../../src/core/stage.ts'
type Role = 'scout' | 'executor' | 'reviewer'
function choice (ctx: StageContext, role: Role): string {
  const model = ctx.state.setup?.models[role][0]
  if (model === undefined) throw new Error('no setup')
  return `${model.id}:${model.thinking}`
}
// Each of the three gets the brief of a scout: the stage only needs them at work.
async function ask (ctx: StageContext, role: Role): Promise<void> {
  const files = {
    inquiry_path: `${ctx.state.runDir}/stand-inquiry.md`,
    facts_path: `${ctx.state.runDir}/stand-facts.md`
  }
  const brief = { stage: 'inspection', name: 'scout-facts' } as const
  await ctx.request({
    purpose: `stand:${role}`, role, model: choice(ctx, role), template: brief, data: files
  })
}
export const standExecution: Stage = {
  id: 'execution',
  async enter (ctx): Promise<StageStep> {
    await ctx.ledger.event('стенд: этап execution начат')
    if (process.env.STAND_FULL !== '1') return { kind: 'exit', result: {} }
    await ask(ctx, 'scout')
    await ask(ctx, 'executor')
    await ask(ctx, 'reviewer')
    return { kind: 'continue', data: {} }
  },
  async onAnswer (ctx, data, answer): Promise<StageStep> {
    if (answer.purpose !== 'stand:scout') return { kind: 'continue', data }
    await ctx.ledger.event('стенд: скаут ответил, этап выходит')
    await ctx.retire(`executor/${choice(ctx, 'executor')}`)
    return { kind: 'exit', result: {} }
  }
}
