// cspell:ignore inquiry инспекция коммит скаут
// The fixture stage of the core and watch scenarios, under the id of the inspection
// stage, as the fakes of test/run-builder.ts stand in for Pi: the architect answers by
// the scripted action, inspect puts the scout to work or, for an inquiry path with
// executor, the executor, consult makes the single commit of the run and leaves, spec
// leaves. The stand copies it into a copy of the package with its own stage registry.
import type { Stage, StageContext, StageStep } from '../../src/core/stage.ts'
const ARCHITECT = 'stand:architect'
const SCOUT = 'stand:scout'
const EXECUTOR = 'stand:executor'
function choice (ctx: StageContext, role: 'architect' | 'scout' | 'executor'): string {
  const setup = ctx.state.setup
  if (setup === undefined) throw new Error('no setup')
  const model = setup.models[role][0]
  return `${model.id}:${model.thinking}`
}
async function askArchitect (ctx: StageContext): Promise<void> {
  const run = ctx.state.runDir
  await ctx.request({
    role: 'architect',
    model: choice(ctx, 'architect'),
    template: { stage: 'inspection', name: 'architect-start' },
    data: {
      consult_path: `${run}/consult.md`,
      inquiry_path: `${run}/inquiry.md`,
      questions_path: `${run}/questions.md`,
      spec_path: `${run}/spec.md`,
      user_presence: 'на связи'
    },
    purpose: ARCHITECT
  })
}
async function askScout (ctx: StageContext, role: 'scout' | 'executor'): Promise<void> {
  const run = ctx.state.runDir
  await ctx.request({
    role,
    model: choice(ctx, role),
    template: { stage: 'inspection', name: 'scout-facts' },
    data: { inquiry_path: `${run}/inquiry.md`, facts_path: `${run}/facts.md` },
    purpose: role === 'executor' ? EXECUTOR : SCOUT
  })
}
export const standStage: Stage = {
  id: 'inspection',
  async enter (ctx): Promise<StageStep> {
    await ctx.ledger.event('стенд: этап inspection начат')
    await askArchitect(ctx)
    return { kind: 'continue', data: { scouts: 0 } }
  },
  async onAnswer (ctx, data, answer): Promise<StageStep> {
    if (answer.purpose === EXECUTOR) {
      await ctx.ledger.event(`стенд: исполнитель ответил ${JSON.stringify(answer.value)}`)
      return { kind: 'continue', data }
    }
    if (answer.purpose === SCOUT) {
      await ctx.ledger.event(`стенд: скаут ответил ${JSON.stringify(answer.value)}`)
      return { kind: 'continue', data }
    }
    const value = answer.value as { action?: string, inquiry_path?: string }
    await ctx.ledger.event(`стенд: архитектор ответил ${value.action ?? '?'}`)
    if (value.action === 'inspect') {
      const inquiry = value.inquiry_path ?? ''
      await askScout(ctx, inquiry.includes('executor') ? 'executor' : 'scout')
      return { kind: 'continue', data }
    }
    if (value.action === 'consult') {
      ctx.markCommitted()
      await ctx.ledger.event('стенд: коммит прогона')
      return { kind: 'exit', result: {} }
    }
    if (value.action === 'spec') return { kind: 'exit', result: {} }
    return { kind: 'continue', data }
  },
  amendContext (ctx) {
    return {
      architect: { model: choice(ctx, 'architect') },
      state: 'стенд: идёт инспекция',
      nextSpecPath: `${ctx.state.runDir}/spec-next.md`,
      fixSpecPath: `${ctx.state.runDir}/fix-spec.md`
    }
  },
  async onAmendAction (ctx, data, action): Promise<StageStep> {
    await ctx.ledger.event(`стенд: действие по поправке ${JSON.stringify(action)}`)
    return { kind: 'continue', data }
  }
}
