// cspell:ignore спека спеки спеку спекой ревью ревьюер ревьюеры доработчика
// cspell:ignore перепроверки
// The final review of stage 4: the accepted work goes to the reviewers, then once to
// the experts, and every fix goes to the executor by a spec of fixes. The rounds, the
// turns of the architect and the next steps are the code of spec-review; here are its
// configuration for a tree, the academy, the hand over to stage 3 and the amendments.
import { rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { pad2 } from '../../core/fs.ts'
import type { Answers } from '../../core/questions.ts'
import type {
  AgentAnswer, AgentFailure, AmendAction, AmendContext, FormContext, StageContext,
  StageStep
} from '../../core/stage.ts'
import { pathExists } from '../../paths.ts'
import { writeReviewBundle } from '../../review-bundle.ts'
import { consultProblems, fixSpecProblems } from '../architect-checks.ts'
import type { ResearchStep } from '../inspection/research.ts'
import {
  architectModel, architectState, remarksPath, requestArchitect, turnPaths,
  type RemarksAction, type ReviewPaths
} from '../spec-review/architect.ts'
import { reviewInputs } from '../spec-review/assignments.ts'
import {
  consultAnswer, consultFailure, startConsult, type ConsultConfig, type Consultation,
  type Consulted
} from '../spec-review/consult.ts'
import {
  cycleState, type CycleConfig, type From
} from '../spec-review/cycle.ts'
import {
  advance, amendSettled, answered, consultants, decisionFile, failed, form,
  formAnswer, held, human, roundReviewers, sendRound, told,
  type ReviewConfig, type ReviewData, type RoundKind, type RoundReviewer
} from '../spec-review/index.ts'
import { exitHold, overLimit } from '../spec-review/limits.ts'
import type { RemarkDb } from '../spec-review/remarks.ts'
import { stemSet, writeBundles, type ExecutionData } from './executor.ts'
import { finish, finishState } from './finish.ts'
import {
  amended, amendSettled as checkSettled, fixPath, released as checkReleased, runText,
  startExecutorFix, told as checkTold, withCheck
} from './fix.ts'
const FINAL_ARCHITECT = 'execution:architect-final'
const STAGE_NO = '4'
// The quorum of review-cycle.md needs this many working reviewers.
const MIN_REVIEWERS = 2
const CYCLE: CycleConfig = {
  stageNo: STAGE_NO,
  role: 'reviewer',
  prefix: 'execution',
  recheck: { stage: 'execution', name: 'reviewer-final-recheck' },
  recheckData: ['reports'],
  expert: { stage: 'execution', name: 'expert-recheck' }
}
const CONSULT: ConsultConfig = {
  stageNo: STAGE_NO,
  role: 'reviewer',
  prefix: 'execution',
  template: { stage: 'execution', name: 'reviewer-final-consult' }
}
export interface FinalOrder {
  path: string
  feedback: string
  // Where the cycle goes on after the accept.
  from: From
  // A spec of fixes of an amendment: the contract changed, so a full round follows.
  amend?: true
}
export interface FinalVersion {
  diff: string
  snapshot: string
  // The runs made by then; later numbers are the runs after this version.
  executorRuns: number
  fixerRuns: number
}
export interface FinalData extends ReviewData {
  academy?: 'working' | 'done'
  experts?: RoundReviewer[]
  // The reviewers of the latest full round while the academy sits in their place.
  bench?: RoundReviewer[]
  versions: FinalVersion[]
  order?: FinalOrder
  queued: string[]
}
// The steps after the review passed: final.step stays 'approved' under them.
export function inFinish (data: ExecutionData): boolean {
  return data.step === 'full-check' || data.step === 'check-refused' ||
    data.step === 'committing'
}
// The forms of the architect by the step each belongs to.
const ARCHITECT_FORMS: Record<string, FinalData['step']> = {
  'architect:rejected': 'rejected',
  'architect:missing': 'missing',
  'architect:stalled': 'stalled'
}
// The execution data the configuration reads; take changes it before the step leaves.
interface Box { data: ExecutionData }
function finalOf (data: ExecutionData): FinalData {
  if (data.final === undefined) throw new Error('the run has no final review')
  return data.final
}
function fixesOf (data: ExecutionData): number {
  return data.check?.fixes ?? 0
}
function quoted (paths: readonly string[]): string {
  return paths.map((path) => `\`${path}\``).join(', ')
}
// The reports and logs directories of the runs after the given numbers that exist.
async function runFiles (
  runDir: string, data: ExecutionData, executor: number, fixer: number
): Promise<string[]> {
  const roles = [
    { role: 'executor', from: executor, to: data.executorRuns },
    { role: 'fixer', from: fixer, to: data.check?.fixerRuns ?? 0 }
  ]
  const found: string[] = []
  for (const { role, from, to } of roles) {
    for (let n = from + 1; n <= to; n++) {
      for (const name of [`report-${role}-${pad2(n)}.md`, `logs-${role}-${pad2(n)}`]) {
        const path = join(runDir, name)
        if (await pathExists(path)) found.push(path)
      }
    }
  }
  return found
}
// The files under review besides the diff: the approved spec, every spec of fixes taken
// and the reports and logs of every run.
async function finalInputs (ctx: StageContext, data: ExecutionData): Promise<string> {
  const runDir = ctx.state.runDir
  const stems = [data.spec.path.replace(/\.md$/, '')]
  for (let n = 1; n <= fixesOf(data); n++) {
    stems.push(fixPath(ctx, n).replace(/\.md$/, ''))
  }
  const sets: string[] = []
  for (const stem of stems) {
    const set = await stemSet(stem)
    if (set !== '') sets.push(...set.split(', '))
  }
  const runs = await runFiles(runDir, data, 0, 0)
  return await reviewInputs(runDir, ctx.state.task.planPath, [...sets, ...runs])
}
function bundleNumber (path: string): string {
  return /diff-([0-9]+)\.patch$/.exec(basename(path))?.[1] ?? ''
}
// The change since a version: a bundle of the two trees, or the decisions when the tree
// has not moved.
async function since (
  ctx: StageContext, execution: ExecutionData, data: FinalData, version: string
): Promise<{ changes: string, base: FinalData['base'] }> {
  const seen = data.versions.find((item) => item.diff === version)
  if (seen === undefined) throw new Error(`no version ${version} of the final review`)
  let changes: string
  if (data.spec.sha256 === seen.snapshot) {
    changes = await decisionFile(ctx, data, STAGE_NO)
  } else {
    const wtDir = ctx.state.worktree?.wtDir
    if (wtDir === undefined) throw new Error('the run has no worktree')
    const name = `diff-${bundleNumber(data.spec.path)}-from-${bundleNumber(version)}`
    changes = join(ctx.state.runDir, `${name}.patch`)
    // A bundle left by a handler that failed after writing it is written again.
    await rm(changes, { force: true })
    await writeReviewBundle({
      workTree: wtDir, from: seen.snapshot, to: data.spec.sha256, out: changes
    })
  }
  const runs = await runFiles(
    ctx.state.runDir, execution, seen.executorRuns, seen.fixerRuns)
  return {
    changes,
    base: {
      inputs: await finalInputs(ctx, execution),
      reports: runs.length === 0 ? 'нет' : quoted(runs)
    }
  }
}
function finalRound (data: FinalData): RoundKind {
  const first = { diff_path: data.spec.path, inputs: data.base.inputs }
  if (data.academy === 'working') {
    return {
      role: 'expert',
      prefix: 'execution:final-expert',
      template: { stage: 'execution', name: 'expert-final' },
      data: first,
      plan: true,
      min: 1
    }
  }
  const repeat = data.round === 1 ? undefined : data.cycle.repeat
  const name = repeat === undefined ? 'reviewer-final' : 'reviewer-final-repeat'
  return {
    role: 'reviewer',
    prefix: 'execution:final',
    template: { stage: 'execution', name },
    data: repeat === undefined
      ? first
      : { ...first, reports: data.base.reports, ...repeat },
    plan: repeat === undefined,
    min: MIN_REVIEWERS
  }
}
function researched (step: Consulted): ResearchStep {
  return step.kind === 'working'
    ? { kind: 'working', data: step.consultation }
    : { kind: 'done', event: step.event }
}
// The consultation the architect asks for goes to the reviewers of the latest full
// round, with its question among the files.
async function startQuestion (
  ctx: StageContext, execution: ExecutionData, data: FinalData, action: RemarksAction
): Promise<{ data: FinalData, step: ResearchStep } | undefined> {
  if (action.action !== 'consult') return undefined
  const path = action.question_path ?? ''
  const n = data.cycle.consults + 1
  const step = await startConsult(ctx, {
    n,
    key: basename(path),
    question: `Вопрос архитектора – в файле \`${path}\`.`,
    inputs: `${quoted([data.spec.path, path])}, ${await finalInputs(ctx, execution)}`,
    reviewers: consultants(data)
  }, CONSULT)
  const cycle = { ...data.cycle, consults: n }
  return { data: { ...data, cycle }, step: researched(step) }
}
async function problems (
  ctx: StageContext, execution: ExecutionData, data: FinalData, next: RemarksAction
): Promise<string[]> {
  if (next.action === 'fix') {
    const expected = fixPath(ctx, fixesOf(execution) + 1)
    return await fixSpecProblems(next.fix_spec_path ?? '', expected)
  }
  if (next.action !== 'consult') return []
  const paths = turnPaths(ctx, data.spec.path, STAGE_NO, data.architect.turn)
  return await consultProblems(next.question_path ?? '', paths.consult)
}
async function take (
  ctx: StageContext, box: Box, next: RemarksAction
): Promise<{ apply: (applied: FinalData) => Promise<StageStep> }> {
  return {
    apply: async (applied) => {
      const fixes = fixesOf(box.data) + 1
      const path = fixPath(ctx, fixes)
      const valve = next.valve === undefined ? '' : `, клапан – ${next.valve}`
      await ctx.ledger.event(`архитектор: спека исправлений ${basename(path)}, ` +
        `исполнитель${valve}`)
      box.data = withCheck(box.data, { fixes })
      const order: FinalOrder = {
        path, feedback: 'спека исправлений финального ревью', from: 'decided'
      }
      return { kind: 'continue', data: { ...applied, step: 'fixing', order } }
    }
  }
}
// The specs of fixes of amendments go to the executor before any other step.
async function takeQueued (
  ctx: StageContext, data: FinalData, from: From
): Promise<StageStep | undefined> {
  const [first, ...rest] = data.queued
  if (first === undefined) return undefined
  await ctx.ledger.event(`спека исправлений по поправке ${basename(first)} идёт ` +
    'исполнителю')
  const order: FinalOrder = {
    path: first, feedback: 'спека исправлений по поправке', from, amend: true
  }
  // The form or the limit question the cycle stood at is over; the architect decides on
  // the open remarks anew after the accept.
  const architect = {
    ...data.architect,
    held: undefined,
    rejected: 0,
    problems: undefined,
    blocked: undefined,
    stalled: undefined,
    stalledFacts: undefined
  }
  const cycle = { ...data.cycle, asked: undefined }
  return {
    kind: 'continue',
    data: { ...data, queued: rest, step: 'fixing', architect, cycle, order }
  }
}
// The pass of the academy is over: the quorum counts the reviewers again.
function academyOver (data: FinalData): FinalData {
  if (data.academy !== 'working') return data
  return {
    ...data,
    experts: data.reviewers,
    reviewers: data.bench ?? [],
    bench: undefined,
    academy: 'done'
  }
}
async function academy (
  ctx: StageContext, execution: ExecutionData, data: FinalData,
  config: ReviewConfig<FinalData>
): Promise<StageStep> {
  const round = data.round + 1
  const next: FinalData = {
    ...data,
    step: 'review',
    round,
    base: { ...data.base, inputs: await finalInputs(ctx, execution) },
    academy: 'working',
    bench: data.reviewers,
    cycle: { ...data.cycle, steps: data.cycle.steps + 1, prior: [] }
  }
  const started = { ...next, reviewers: roundReviewers(ctx, next, config) }
  if (started.reviewers.length === 0) {
    throw new Error('the setup of the run names no expert')
  }
  const models = started.reviewers.map((item) => item.model).join(', ')
  await ctx.ledger.event(`этап ${STAGE_NO}, раунд ${pad2(round)}: академия, изменения ` +
    `${data.spec.path} ${data.spec.sha256}, эксперты ${models}`)
  await sendRound(ctx, started, config)
  return { kind: 'continue', data: started }
}
// The quorum of the reviewers leads to the academy once, then the review is over.
async function exit (
  ctx: StageContext, execution: ExecutionData, data: FinalData,
  config: ReviewConfig<FinalData>
): Promise<StageStep> {
  const hold = exitHold(ctx.state.amends, data.cycle.stopped === true)
  if (hold !== undefined) {
    await ctx.ledger.event(`этап ${STAGE_NO}: кворум есть, ${hold}`)
    return { kind: 'continue', data: { ...data, step: 'approved' } }
  }
  if (data.academy === undefined) {
    if (overLimit(data)) {
      return await held(ctx, data, 'collected', config, 'проход академии')
    }
    return await academy(ctx, execution, data, config)
  }
  return { kind: 'exit', result: data }
}
function finalConfig (box: Box): ReviewConfig<FinalData> {
  const config: ReviewConfig<FinalData> = {
    stageNo: STAGE_NO,
    architect: FINAL_ARCHITECT,
    cycle: CYCLE,
    consult: CONSULT,
    final: 'fix',
    numberedLimits: true,
    round: finalRound,
    turn: (ctx: StageContext, data: FinalData, paths: ReviewPaths) => ({
      template: { stage: 'execution', name: 'architect-final' },
      data: {
        remarks_path: remarksPath(ctx, data, STAGE_NO),
        diff_path: data.spec.path,
        fix_spec_path: fixPath(ctx, fixesOf(box.data) + 1),
        inquiry_path: paths.inquiry,
        questions_path: paths.questions,
        consult_path: paths.consult
      }
    }),
    paths: (ctx, data, turn) => turnPaths(ctx, data.spec.path, STAGE_NO, turn),
    since: async (ctx, data, version) => await since(ctx, box.data, data, version),
    subject: (data) => [data.spec.path],
    inputs: async (ctx) => await finalInputs(ctx, box.data),
    problems: async (ctx, data, next) => await problems(ctx, box.data, data, next),
    take: async (ctx, _data, next) => await take(ctx, box, next),
    start: async (ctx, data, action) =>
      await startQuestion(ctx, box.data, data, action),
    handlers: {
      consult: {
        onAnswer: async (ctx, data, answer) => researched(
          await consultAnswer(ctx, data as Consultation, answer, CONSULT)),
        onFailure: async (ctx, data, failure) => {
          const step = await consultFailure(ctx, data as Consultation, failure)
          return step === undefined ? undefined : researched(step)
        }
      }
    },
    before: takeQueued,
    collected: academyOver,
    ahead: { full: 'полный раунд', recheck: 'перепроверка' },
    exit: async (ctx, data) => await exit(ctx, box.data, data, config)
  }
  return config
}
// The review comes here again after a full check, an event or a stop on a tree it has
// passed already: the approval stands, and the way to the commit goes on.
async function finished (
  ctx: StageContext, data: ExecutionData, final: FinalData
): Promise<StageStep> {
  const approved = { snapshot: final.spec.sha256, diff: final.spec.path }
  const known = data.approved?.snapshot === approved.snapshot
  if (!known) {
    await ctx.ledger.event(`финальное ревью пройдено: снимок ${approved.snapshot}, ` +
      `${basename(approved.diff)}, полная проверка – ${data.run.fullCheck ?? 'нет'}`)
  }
  // A spec of fixes drops the approval; the failed checks of the same tree still count.
  const { asks, failures = 0, failedOn } = data.finish ?? {}
  const counted = failedOn === approved.snapshot ? { failures, failedOn } : {}
  const passed: ExecutionData = {
    ...data,
    step: 'final',
    approved,
    final: { ...final, step: 'approved' },
    finish: known ? data.finish : { ...finishState(asks), ...counted }
  }
  return await finish(ctx, passed)
}
// Puts the step of the shared code back into the execution data: a new order starts
// the executor, an exit of the review ends it.
async function wrap (
  ctx: StageContext, box: Box, before: FinalData, step: StageStep
): Promise<StageStep> {
  if (step.kind === 'exit') {
    return await finished(ctx, box.data, step.result as FinalData)
  }
  const final = step.data as FinalData
  // A spec of fixes waits for the check under way, never for the human: a form of the
  // architect or an open limit question gives way to it, as on stage 3.
  const stands = ['waiting', 'limit', 'rejected', 'missing', 'stalled']
    .includes(final.step)
  if (stands && final.queued.length > 0) {
    const from = final.step === 'limit' ? final.cycle.held ?? 'collected' : 'collected'
    const taken = await advance(ctx, final, from, finalConfig(box))
    return await wrap(ctx, box, before, taken)
  }
  if (final.step === 'fixing') {
    const data: ExecutionData = { ...box.data, final }
    const order = final.order
    // Events of a spec of fixes under way start nothing.
    if (before.step === 'fixing' || order === undefined) {
      return { kind: 'continue', data }
    }
    const fix = { path: order.path, feedback: order.feedback }
    return await startExecutorFix(ctx, data, fix)
  }
  const passed = inFinish(box.data) && final.step === 'approved' &&
    before.step === 'approved'
  const data: ExecutionData = {
    ...box.data, step: passed ? box.data.step : 'final', final
  }
  return { kind: 'continue', data }
}
// The base of stage 2 goes on closed: its exit left no remark open.
function closedBase (db: RemarkDb): RemarkDb {
  const next = structuredClone(db)
  for (const remark of next.remarks) {
    if (remark.status === 'rejected') remark.status = 'settled'
    else if (remark.status !== 'settled') remark.status = 'addressed'
  }
  return next
}
function versionOf (data: ExecutionData): FinalVersion {
  const { diff, snapshot } = data.run
  if (diff === undefined || snapshot === undefined) {
    throw new Error(`the run ${data.run.n} has no snapshot to review`)
  }
  return {
    diff,
    snapshot,
    executorRuns: data.executorRuns,
    fixerRuns: data.check?.fixerRuns ?? 0
  }
}
async function enter (ctx: StageContext, data: ExecutionData): Promise<StageStep> {
  const result = ctx.state.results['spec-review'] as { db?: RemarkDb } | undefined
  if (result?.db === undefined) {
    throw new Error('the final review needs the base of remarks of spec-review')
  }
  const db = closedBase(result.db)
  const version = versionOf(data)
  // The remarks of stage 2 are taken in already: no round of this review marks them.
  const lengths = Object.fromEntries(
    db.remarks.map((remark) => [remark.id, remark.history.length]))
  const cycle = {
    ...cycleState(version.diff),
    // Two objects: the steps of the cycle write seen and leave closed to full rounds.
    seen: { ...lengths },
    closed: { ...lengths },
    confirmed: db.remarks.filter((remark) => remark.status === 'settled')
      .map((remark) => remark.id)
  }
  const first: FinalData = {
    step: 'review',
    spec: { path: version.diff, sha256: version.snapshot },
    round: 1,
    base: { inputs: await finalInputs(ctx, data), reports: 'нет' },
    db,
    reviewers: [],
    architect: architectState(),
    cycle,
    versions: [version],
    queued: []
  }
  const config = finalConfig({ data })
  const final = { ...first, reviewers: roundReviewers(ctx, first, config) }
  if (final.reviewers.length < MIN_REVIEWERS) {
    throw new Error('the setup of the run names fewer than two reviewers')
  }
  const models = final.reviewers.map((item) => item.model).join(', ')
  await ctx.ledger.event(`этап ${STAGE_NO}, раунд 01: финальное ревью, изменения ` +
    `${version.diff} ${version.snapshot}, ревьюеры ${models}`)
  await sendRound(ctx, final, config)
  return { kind: 'continue', data: { ...data, step: 'final', final } }
}
// The accept of the work after a spec of fixes: the review goes on with the new tree.
async function resume (ctx: StageContext, data: ExecutionData): Promise<StageStep> {
  const final = finalOf(data)
  const version = versionOf(data)
  const previous = final.versions[final.versions.length - 1]
  const known = previous.diff === version.diff
  const box = { data }
  const config = finalConfig(box)
  const order = final.order
  const rewritten = order?.amend === true
  const events = [...final.architect.events]
  if (rewritten && final.architect.open.length > 0) {
    events.push('Спека исправлений по поправке ' +
      `${basename(order.path)} выполнена.`)
  }
  const next: FinalData = {
    ...final,
    step: 'decided',
    spec: { path: version.diff, sha256: version.snapshot },
    versions: known ? final.versions : [...final.versions, version],
    order: undefined,
    base: { ...final.base, inputs: await finalInputs(ctx, data) },
    architect: { ...final.architect, events },
    cycle: rewritten ? { ...final.cycle, rewritten: true } : final.cycle
  }
  await ctx.ledger.event(`финальное ревью: новая версия ${basename(version.diff)}, ` +
    `снимок ${version.snapshot}`)
  const step = await advance(ctx, next, order?.from ?? 'collected', config)
  return await wrap(ctx, box, next, step)
}
export async function startFinal (
  ctx: StageContext, data: ExecutionData
): Promise<StageStep> {
  return data.final === undefined ? await enter(ctx, data) : await resume(ctx, data)
}
// Runs a handler of the shared code on the data of the final review.
async function reviewing (
  ctx: StageContext, data: ExecutionData,
  handle: (final: FinalData, config: ReviewConfig<FinalData>) => Promise<StageStep>
): Promise<StageStep> {
  const box = { data }
  const final = finalOf(data)
  return await wrap(ctx, box, final, await handle(final, finalConfig(box)))
}
// The way to the commit gives the review a turn: the specs of fixes in the queue and
// the events go first, and without them the review ends again at once.
export async function reviewOn (
  ctx: StageContext, data: ExecutionData, event?: string
): Promise<StageStep> {
  return await reviewing(ctx, { ...data, step: 'final' }, async (final, config) => {
    const events = [...final.architect.events, ...(event === undefined ? [] : [event])]
    const architect = { ...final.architect, events }
    return await advance(ctx, { ...final, architect }, 'collected', config)
  })
}
// A tree that differs from the approved one is a new version for a full round, whoever
// changed it; the academy does not pass again.
export async function treeChanged (
  ctx: StageContext, data: ExecutionData, snapshot: string
): Promise<StageStep> {
  const wtDir = ctx.state.worktree?.wtDir
  if (wtDir === undefined) throw new Error('the run has no worktree')
  const final = finalOf(data)
  await ctx.ledger.event(`дерево ${wtDir} изменилось после одобрения: снимок ` +
    `${snapshot} вместо ${final.spec.sha256}; одобрение снято, нужен полный раунд`)
  const diffs = data.diffs + 1
  const { diff } = await writeBundles(wtDir, ctx.state.runDir,
    { t0: data.t0, last: data.t0 }, pad2(diffs), snapshot)
  return await resume(ctx, {
    ...data,
    step: 'final',
    diffs,
    run: { ...data.run, snapshot, diff, round: undefined, fullCheck: undefined },
    approved: undefined,
    final: { ...final, cycle: { ...final.cycle, rewritten: true } }
  })
}
export async function finalAnswer (
  ctx: StageContext, data: ExecutionData, answer: AgentAnswer
): Promise<StageStep> {
  return await reviewing(ctx, data, async (final, config) =>
    await answered(ctx, final, answer, config))
}
export async function finalFailed (
  ctx: StageContext, data: ExecutionData, failure: AgentFailure
): Promise<StageStep | undefined> {
  const box = { data }
  const final = finalOf(data)
  const step = await failed(ctx, final, failure, finalConfig(box))
  return step === undefined ? undefined : await wrap(ctx, box, final, step)
}
export async function finalHuman (
  ctx: StageContext, data: ExecutionData, tag: string, answers: Answers
): Promise<StageStep> {
  // An answer to a limit question no longer open applies to nothing.
  if (tag.startsWith(`limit-${STAGE_NO}-`) && tag !== finalOf(data).cycle.asked) {
    await ctx.ledger.event(`этап ${STAGE_NO}: ответ на снятый вопрос лимита ${tag} – ` +
      'пропущен')
    return { kind: 'continue', data }
  }
  return await reviewing(ctx, data, async (final, config) =>
    await human(ctx, final, tag, answers, config))
}
export async function finalForm (
  ctx: FormContext, data: ExecutionData, tag: string
): Promise<unknown> {
  const final = finalOf(data)
  // An amendment took the place of the turn the form is about: the form closes.
  const step = ARCHITECT_FORMS[tag]
  if (step !== undefined && step !== final.step) return 'stale'
  return await form(ctx, final, tag, finalConfig({ data }))
}
export async function finalFormAnswer (
  ctx: StageContext, data: ExecutionData, tag: string, value: unknown
): Promise<StageStep> {
  return await reviewing(ctx, data, async (final, config) =>
    await formAnswer(ctx, final, tag, value, config))
}
// A turn held behind an amendment goes out once the answer to it is in; specs of fixes
// in the queue go to the executor first.
async function finalReleased (ctx: StageContext, step: StageStep): Promise<StageStep> {
  if (step.kind !== 'continue') return step
  const data = step.data as ExecutionData
  const final = finalOf(data)
  if (final.step === 'fixing') return await checkReleased(ctx, step)
  if (final.architect.held !== true) return step
  return await reviewing(ctx, data, async (current, config) => {
    if (current.queued.length === 0) {
      return { kind: 'continue', data: await requestArchitect(ctx, current, config) }
    }
    const architect = { ...current.architect, held: undefined }
    return await advance(ctx, { ...current, architect }, 'collected', config)
  })
}
// A spec of fixes of an amendment goes to the queue of the final review; while the
// executor runs one, the cycle of stage 3 keeps the rest of the amendments.
export async function finalAmended (
  ctx: StageContext, raw: unknown, action: AmendAction
): Promise<StageStep> {
  const data = raw as ExecutionData
  const before = finalOf(data)
  const fixing = before.step === 'fixing'
  // The full check before the commit is a check under way: it ends first.
  const checking = data.step === 'full-check'
  // Any next amendment lifts the stop of the previous one.
  const final = { ...before, cycle: { ...before.cycle, stopped: undefined } }
  const lifted: ExecutionData = { ...data, final }
  const tell = async (to: ExecutionData, event: string): Promise<StageStep> => fixing
    ? await checkTold(ctx, to, event)
    : await reviewing(ctx, to, async (current, config) => {
      if (!checking) return await told(ctx, current, event, config)
      const events = [...current.architect.events, event]
      const architect = { ...current.architect, events }
      return { kind: 'continue', data: { ...current, architect } }
    })
  if (action.action === 'spec') {
    if (fixing) return await finalReleased(ctx, await amended(ctx, lifted, action))
    await ctx.ledger.event(`этап ${STAGE_NO}: новая версия спеки по поправке ` +
      'неприменима')
    return await finalReleased(ctx, await tell(lifted, 'Новая версия спеки в ' +
      'финальном ревью неприменима: учесть поправку спекой исправлений.'))
  }
  const fixes = fixesOf(data) + 1
  const expected = fixPath(ctx, fixes)
  const found = await fixSpecProblems(action.fix_spec_path ?? '', expected)
  if (found.length > 0) {
    await ctx.ledger.event(`этап ${STAGE_NO}: спека исправлений по поправке не прошла ` +
      `проверку: ${found.join('; ')}`)
    return await finalReleased(ctx, await tell(lifted, 'Спека исправлений по поправке ' +
      `не прошла проверку регламента: ${found.join('; ')}; этап продолжается.`))
  }
  const queued = [...final.queued, expected]
  const taken = withCheck({ ...lifted, final: { ...final, queued } }, { fixes })
  await ctx.ledger.event(`спека исправлений по поправке ${basename(expected)} ` +
    'поставлена в очередь финального ревью')
  if (fixing) {
    return await finalReleased(ctx, await tell(taken, 'Спека исправлений по поправке ' +
      `${basename(expected)} пойдёт исполнителю после принятия текущей работы.`))
  }
  // A held end of the review goes on here, a standing cycle takes the queue in wrap.
  return await finalReleased(ctx, await reviewing(ctx, taken, async (current, config) =>
    current.step === 'approved' && !checking
      ? await advance(ctx, current, 'collected', config)
      : { kind: 'continue', data: current }))
}
// none lets a held end of the review go, stop holds it until the next amendment.
export async function finalSettled (
  ctx: StageContext, raw: unknown, action: 'none' | 'stop'
): Promise<StageStep> {
  const data = raw as ExecutionData
  // The review has passed and its way to the commit goes on: none leaves it alone.
  if (inFinish(data) && action === 'none') return { kind: 'continue', data }
  const final = finalOf(data)
  if (final.step === 'fixing') {
    const stopped = action === 'stop' ? true : undefined
    if (stopped === true) {
      await ctx.ledger.event(`этап ${STAGE_NO}: выход остановлен поправкой – ждёт ` +
        'следующей поправки')
    }
    const marked: ExecutionData = {
      ...data, final: { ...final, cycle: { ...final.cycle, stopped } }
    }
    return await finalReleased(ctx, await checkSettled(ctx, marked, action))
  }
  // The core stops the executor of a full check; the next one starts after the hold.
  const open: ExecutionData = inFinish(data) ? { ...data, step: 'final' } : data
  return await finalReleased(ctx, await reviewing(ctx, open, async (current, config) =>
    await amendSettled(ctx, current, action, config)))
}
export function finalAmendContext (ctx: StageContext, raw: unknown): AmendContext {
  const data = raw as ExecutionData
  const final = finalOf(data)
  const step = inFinish(data) ? data.step : final.step
  const when = data.step === 'full-check'
    ? 'после конца полной проверки перед коммитом'
    : data.step === 'committing' || data.step === 'check-refused'
      ? 'сразу, коммита без неё не будет'
      : 'после конца текущего шага'
  const state = final.step === 'fixing'
    ? `этап ${STAGE_NO}: выполняется спека исправлений финального ревью, шаг этапа 3 ` +
      `${data.step}, последний запуск – ${runText(data)}; спека исправлений по ` +
      'поправке (fix) пойдёт исполнителю после принятия текущей работы'
    : `этап ${STAGE_NO}, финальное ревью, шаг ${step}, изменения ${final.spec.path}; ` +
      `спека исправлений (fix) идёт исполнителю ${when}, затем полный раунд редакции`
  const version = pad2(Number(data.spec.version) + 1)
  return {
    architect: { model: architectModel(ctx) },
    state: `${state}; новая версия спеки неприменима`,
    nextSpecPath: join(ctx.state.runDir, `spec-v${version}.md`),
    fixSpecPath: fixPath(ctx, fixesOf(data) + 1)
  }
}
