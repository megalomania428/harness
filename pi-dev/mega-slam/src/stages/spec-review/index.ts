// cspell:ignore спека спеки ревью ревьюер ревьюера ревьюеру ревьюеров ревьюеры
// cspell:ignore ревьюером скилла
import { rename } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { pad2, writeFileAtomic } from '../../core/fs.ts'
import type { Answers } from '../../core/questions.ts'
import type {
  AgentAnswer, AgentFailure, AmendAction, AmendContext, FormContext, Stage,
  StageContext, StageStep
} from '../../core/stage.ts'
import { isFile } from '../../paths.ts'
import { specProblems } from '../architect-checks.ts'
import type { ApprovedSpec } from '../execution/executor.ts'
import type { InspectionResult } from '../inspection/index.ts'
import {
  ARCHITECT, architectAnswer, architectForm, architectFormAnswer, architectModel,
  architectState, collected, humanAnswered, keptProblems, remarksPath,
  requestArchitect, researchAnswer, researchFailure, specNextProblems, specTurn,
  specTurnPaths, startSpecRun, takeSpec, type ActionKind, type ArchitectState,
  type RemarksAction, type ReviewPaths
} from './architect.ts'
import {
  checkReview, nounOf, reviewers, reviewFiles, reviewInputs, reviewRequest, specSet,
  type Noun
} from './assignments.ts'
import {
  consultAnswer, consultFailure, startConsult, type ConsultConfig, type Consulted
} from './consult.ts'
import {
  absorb, batchAnswer, batchFailure, batchForm, batchFormAnswer, changesSince,
  consultOver, cycleState, EXPERT, fullRoundState, plan, recheckSince, startRecheck,
  type Batched,
  type CycleConfig, type CycleState, type Dispute, type From, type Quorum
} from './cycle.ts'
import {
  allowed, askLimit, counted, exitHold, overLimit, recount, type Presence
} from './limits.ts'
import { remarksText } from './decisions.ts'
import type { Verdict } from './remarks-parse.ts'
import {
  addRemarks, deferFixes, emptyRemarkDb, writeRemarkFiles, type RemarkDb
} from './remarks.ts'
import { DECLINED, runAnswer, runFailure, SUBAGENTS } from './run.ts'
import type { ResearchHandler, ResearchStep } from '../inspection/research.ts'
import type { Role } from '../../templates.ts'
import { changesDiff, nextSpecPath, replaceDiff, sha256Of } from './spec-version.ts'
// Refused files go back to the same reviewer this many times in a row before the
// human decides, as refused reports of the executor do.
const MAX_RETURNS = 3
// A round needs this many working reviewers, as the quorum of review-cycle.md.
const MIN_REVIEWERS = 2
const STAGE_NO = '2'
const TEMPLATE = { stage: 'spec-review', name: 'reviewer-review' }
const REPEAT_TEMPLATE = { stage: 'spec-review', name: 'reviewer-repeat' }
const CYCLE: CycleConfig = {
  stageNo: STAGE_NO,
  role: 'reviewer',
  prefix: 'spec-review',
  recheck: { stage: 'spec-review', name: 'reviewer-recheck' },
  recheckData: ['spec_set']
}
const CONSULT: ConsultConfig = {
  stageNo: STAGE_NO,
  role: 'reviewer',
  prefix: 'spec-review',
  template: { stage: 'spec-review', name: 'reviewer-consult' }
}
const EXCLUDE = 'Исключить из раунда'
const LATER = 'Отложить'
export interface RoundReviewer {
  model: string
  name: string
  plan: string
  review: string
  // Unique per round and reviewer, so a late answer of an earlier round finds nobody.
  purpose: string
  // rejected and blocked: a form of the stage waits for the human.
  state: 'working' | 'done' | 'rejected' | 'blocked' | 'failed' | 'excluded'
  // Refused answers in a row and the problems of the latest one.
  returns: number
  problems?: string[]
  // What BLOCKED lacks or why the core gave up.
  note?: string
  verdict?: Verdict
  // The author in the base of remarks when it differs from the name.
  author?: string
}
type ArchitectStep = 'architect' | 'research' | 'waiting' | 'missing' | 'stalled'
// The data of a cycle of review: of a spec on stage 2, of the work on stage 4.
export interface ReviewData {
  // review: a full round is out; recheck: the rechecks of the authors are out;
  // consult: a consultation is out; architect: a request is out to the architect;
  // research: an action of the architect works; waiting: the architect waits for
  // answers to its questions; missing, stalled and rejected: a form of the stage waits
  // for the human; limit: the cycle waits for more rounds; approved: the quorum is
  // there and the exit waits for the amendments in the queue; decided: a final answer
  // of the architect applied, for the next step of the cycle in the same handler;
  // fixing: the executor works on a spec of fixes of stage 4.
  step: 'review' | 'recheck' | 'consult' | ArchitectStep | 'rejected' | 'decided' |
  'limit' | 'approved' | 'fixing'
  // The version under review and its SHA256, on stage 4 a diff and its snapshot.
  spec: { path: string, sha256: string }
  // The number of the latest round.
  round: number
  // The data of the assignment besides the files of each reviewer, kept so a returned
  // request repeats the assignment as it was.
  base: Record<string, string>
  db: RemarkDb
  // The reviewers of the latest round.
  reviewers: RoundReviewer[]
  architect: ArchitectState
  cycle: CycleState
  // Passed on from stage 1 for the count of rounds without questions.
  presence?: Presence
}
export interface SpecReviewData extends ReviewData {
  presence: Presence
  base: { spec_set: string, inputs: string }
}
export interface RoundKind {
  // Names the models of the setup and the plan files.
  role: Role
  // The purpose of a member is the prefix, the round and its name.
  prefix: string
  template: { stage: string, name: string }
  data: Record<string, string>
  plan: boolean
  // The least number of members that keep the round going.
  min: number
}
// What differs between the review of a spec on stage 2 and the final review on stage 4.
export interface ReviewConfig<D extends ReviewData> {
  stageNo: string
  architect: string
  cycle: CycleConfig
  consult: ConsultConfig
  // The final action of the architect that brings a new version.
  final: 'spec' | 'fix'
  round: (data: D) => RoundKind
  turn: (ctx: StageContext, data: D, paths: ReviewPaths) => {
    template: { stage: string, name: string }
    data: Record<string, string>
  }
  paths: (ctx: StageContext, data: D, turn: number) => ReviewPaths
  // The change since a version and the base of the assignments that show it.
  since: (ctx: StageContext, data: D, version: string) => Promise<{
    changes: string
    base: D['base']
  }>
  // The files under review for a consultation.
  subject: (data: D) => string[]
  inputs: (ctx: StageContext, data: D) => Promise<string>
  // What keeps the version under review unchanged, checked before the decisions.
  kept?: (ctx: StageContext, data: D) => Promise<string[]>
  problems: (ctx: StageContext, data: D, next: RemarksAction) => Promise<string[]>
  // Takes the final action with a new version; nothing applies before it is built.
  take: (ctx: StageContext, data: D, next: RemarksAction) => Promise<
  { problem: string } | { apply: (applied: D) => Promise<StageStep> }>
  // An action the stage starts itself; undefined leaves it to RESEARCH.
  start: (
    ctx: StageContext, data: D, action: RemarksAction, paths: ReviewPaths
  ) => Promise<{ data: D, step: ResearchStep } | undefined>
  handlers: Partial<Record<ActionKind, Pick<ResearchHandler, 'onAnswer' | 'onFailure'>>>
  // Before the next step of the cycle; a step here replaces it.
  before?: (ctx: StageContext, data: D, from: From) => Promise<StageStep | undefined>
  collected?: (data: D) => D
  // A repeated limit question gets a tag of its own.
  numberedLimits?: true
  // The names of the steps the limit stops, for its question after a quorum of the
  // reviewers; without them the question always says there is no quorum.
  ahead?: Readonly<Record<'full' | 'recheck', string>>
  exit: (ctx: StageContext, data: D, quorum: Quorum) => Promise<StageStep>
}
function inspectionResult (input: unknown): InspectionResult {
  const value = input as {
    spec?: { path?: unknown, sha256?: unknown }
    presence?: { threshold?: unknown, rounds?: unknown }
  } | undefined
  const path = value?.spec?.path
  const sha256 = value?.spec?.sha256
  const threshold = value?.presence?.threshold
  const rounds = value?.presence?.rounds
  if (typeof path !== 'string' || typeof sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(sha256) || typeof threshold !== 'number' ||
    typeof rounds !== 'number') {
    throw new Error('spec-review needs the result of inspection')
  }
  return { spec: { path, sha256 }, presence: { threshold, rounds } }
}
async function request<D extends ReviewData> (
  ctx: StageContext, data: D, reviewer: RoundReviewer, config: ReviewConfig<D>,
  preface?: string
): Promise<void> {
  const kind = config.round(data)
  await ctx.request(reviewRequest(reviewer, reviewer, {
    role: kind.role,
    template: kind.template,
    stageNo: config.stageNo,
    data: kind.data,
    purpose: reviewer.purpose,
    plan: kind.plan
  }, preface))
}
function replaced<D extends ReviewData> (
  data: D, reviewer: RoundReviewer, patch: Partial<RoundReviewer>
): D {
  const list = data.reviewers.map((item) =>
    item.purpose === reviewer.purpose ? { ...item, ...patch } : item)
  return { ...data, reviewers: list }
}
// The reviewers of the round besides this one that have not dropped out.
function others (data: ReviewData, reviewer: RoundReviewer): number {
  return data.reviewers.filter((item) => item.purpose !== reviewer.purpose &&
    item.state !== 'failed' && item.state !== 'excluded').length
}
function noun<D extends ReviewData> (data: D, config: ReviewConfig<D>): Noun {
  return nounOf(config.round(data).role)
}
function capital (word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1)
}
function label<D extends ReviewData> (
  data: D, reviewer: RoundReviewer, config: ReviewConfig<D>
): string {
  return `${noun(data, config).one} ${reviewer.name}, раунд ${pad2(data.round)}`
}
function answerFiles<D extends ReviewData> (
  data: D, reviewer: RoundReviewer, config: ReviewConfig<D>
): string {
  return config.round(data).plan
    ? `${reviewer.plan} и ${reviewer.review}`
    : reviewer.review
}
function returnNote (
  files: string, problems: readonly string[], comment: string
): string {
  const told = comment === '' ? '' : `\nКомментарий пользователя: ${comment}\n`
  return 'Регламент вернул ответ: файлы ревью не прошли проверку.\n' +
    problems.map((problem) => `- ${problem}\n`).join('') + told +
    `\nИсправить перечисленное в тех же файлах ${files} ` +
    'и ответить заново по схеме задания. Задание ниже повторено для справки.'
}
function blockedNote (
  reviewer: RoundReviewer, files: string, comment: string
): string {
  const told = comment === '' ? '' : `Дополнение пользователя: ${comment}\n`
  return `Регламент повторяет ревью после BLOCKED: ${reviewer.note ?? ''}\n${told}` +
    'Прежние файлы, какие были, переименованы с суффиксом -blocked; записать заново ' +
    `${files} по путям задания. Задание ниже повторено для справки.`
}
// The first free name with -blocked before .md, so a second BLOCKED in the round keeps
// the first files.
async function blockedPath (path: string): Promise<string> {
  const stem = path.replace(/\.md$/, '-blocked')
  let candidate = `${stem}.md`
  for (let n = 2; await isFile(candidate); n++) candidate = `${stem}-${String(n)}.md`
  return candidate
}
// A file renamed before a crash is gone on the repeat of the handler, so only the
// files still there move.
async function setAside (path: string): Promise<string | undefined> {
  if (!await isFile(path)) return undefined
  const target = await blockedPath(path)
  await rename(path, target)
  return target
}
// Every member of the role in the setup takes each round: dropping out holds for one.
export function roundReviewers<D extends ReviewData> (
  ctx: StageContext, data: D, config: ReviewConfig<D>
): RoundReviewer[] {
  const kind = config.round(data)
  const role = kind.role as 'reviewer' | 'expert'
  const choices = ctx.state.setup?.models[role] ?? []
  return reviewers(choices).map((reviewer): RoundReviewer => ({
    ...reviewer,
    ...reviewFiles(ctx.state.runDir, role, config.stageNo, data.round, reviewer),
    purpose: `${kind.prefix}:${pad2(data.round)}:${reviewer.name}`,
    state: 'working',
    returns: 0,
    ...(role === 'expert' ? { author: `${EXPERT}${reviewer.name}` } : {})
  }))
}
export async function sendRound<D extends ReviewData> (
  ctx: StageContext, data: D, config: ReviewConfig<D>
): Promise<void> {
  for (const reviewer of data.reviewers) await request(ctx, data, reviewer, config)
}
async function start (ctx: StageContext, input: unknown): Promise<StageStep> {
  const result = inspectionResult(input)
  const actual = await sha256Of(result.spec.path)
  if (actual !== result.spec.sha256) {
    await ctx.ledger.event(`этап 2 не начат: SHA256 ${result.spec.path} – ${actual}, ` +
      `а не ${result.spec.sha256}`)
    throw new Error(`the spec ${result.spec.path} changed after stage 1`)
  }
  const choices = ctx.state.setup?.models.reviewer ?? []
  if (choices.length < MIN_REVIEWERS) {
    throw new Error('the setup of the run names fewer than two reviewers')
  }
  const problem = await replaceDiff(ctx, result.spec.path)
  if (problem !== undefined) {
    await ctx.ledger.event(`этап 2 не начат: ${problem}`)
    throw new Error(`the spec set of ${result.spec.path} is inconsistent: ${problem}`)
  }
  const round = 1
  const data: SpecReviewData = {
    step: 'review',
    spec: result.spec,
    presence: await counted(ctx, STAGE_NO, result.presence, 'add'),
    round,
    base: {
      spec_set: await specSet(result.spec.path),
      inputs: await reviewInputs(ctx.state.runDir, ctx.state.task.planPath)
    },
    db: emptyRemarkDb(),
    architect: architectState(),
    reviewers: [],
    cycle: cycleState(result.spec.path)
  }
  data.reviewers = roundReviewers(ctx, data, CONFIG)
  const models = data.reviewers.map((item) => item.model).join(', ')
  await ctx.ledger.event(`этап 2, раунд ${pad2(round)}: спека ${result.spec.path} ` +
    `${result.spec.sha256}, ревьюеры ${models}`)
  await sendRound(ctx, data, CONFIG)
  return { kind: 'continue', data }
}
// A full round of every reviewer after a fixed CRIT, a rewritten mechanism or a quorum
// not reached.
async function fullRound<D extends ReviewData> (
  ctx: StageContext, raw: D, config: ReviewConfig<D>
): Promise<StageStep> {
  const since = await config.since(ctx, raw, raw.cycle.reviewed)
  const round = raw.round + 1
  const counted = await recount(ctx, config.stageNo, raw, 'add')
  const next: D = {
    ...counted,
    step: 'review',
    round,
    base: since.base,
    cycle: fullRoundState(raw, since.changes)
  }
  const data: D = { ...next, reviewers: roundReviewers(ctx, next, config) }
  const models = data.reviewers.map((item) => item.model).join(', ')
  const subject = config.final === 'spec' ? 'спека' : 'изменения'
  await ctx.ledger.event(`этап ${config.stageNo}, раунд ${pad2(round)}: полный раунд, ` +
    `${subject} ${data.spec.path} ${data.spec.sha256}, прежних замечаний к отметке ` +
    `${String(data.cycle.prior.length)}, ревьюеры ${models}`)
  await sendRound(ctx, data, config)
  return { kind: 'continue', data }
}
// A step without a new version shows the decisions instead of the changes.
export async function decisionFile (
  ctx: StageContext, data: ReviewData, stageNo: string
): Promise<string> {
  const path = remarksPath(ctx, data, stageNo)
  const title = `Замечания раунда ${pad2(data.round)}`
  await writeFileAtomic(path, remarksText(data.db, title))
  return path
}
// The files under review, the review and recheck files that raised and marked the
// remark and the contract files of the stage, read again: the facts of the turns since
// the version came may carry the decision under dispute.
async function consultInputs<D extends ReviewData> (
  ctx: StageContext, data: D, id: string, config: ReviewConfig<D>
): Promise<string> {
  const runDir = ctx.state.runDir
  const remark = data.db.remarks.find((item) => item.id === id)
  const files = (remark?.history ?? []).flatMap((event) =>
    event.kind === 'decision' ? [] : [join(runDir, event.source)])
  const set = config.subject(data)
  const quoted = [...set, ...new Set(files)].map((file) => `\`${file}\``).join(', ')
  return `${quoted}, ${await config.inputs(ctx, data)}`
}
// The reviewers of the latest full round who can still argue.
export function consultants (data: ReviewData): RoundReviewer[] {
  return data.reviewers.filter((item) =>
    item.state === 'done' && !data.cycle.gone.includes(item.name))
}
// One dispute at a time, each in files of its own; the arguments of each go to the
// architect as an event, and its turn comes after the last consultation.
async function consult<D extends ReviewData> (
  ctx: StageContext, data: D, config: ReviewConfig<D>
): Promise<StageStep> {
  const [dispute, ...rest] = data.cycle.disputes
  if (dispute === undefined) return await advance(ctx, data, 'collected', config)
  const n = data.cycle.consults + 1
  const step = await startConsult(ctx, {
    n,
    key: dispute.key,
    question: dispute.question,
    inputs: await consultInputs(ctx, data, dispute.id, config),
    reviewers: consultants(data).filter((item) => item.name !== dispute.author)
  }, config.consult)
  return await consulted(ctx, {
    ...data, cycle: { ...data.cycle, consults: n, disputes: rest }
  }, dispute, step, config)
}
async function consulted<D extends ReviewData> (
  ctx: StageContext, data: D, dispute: Dispute, step: Consulted, config: ReviewConfig<D>
): Promise<StageStep> {
  if (step.kind === 'working') {
    const cycle = { ...data.cycle, consult: { dispute, consultation: step.consultation } }
    return { kind: 'continue', data: { ...data, step: 'consult', cycle } }
  }
  const over = consultOver(data, dispute.id)
  return await consult(ctx, {
    ...over,
    cycle: { ...over.cycle, consult: undefined },
    architect: { ...over.architect, events: [...over.architect.events, step.event] }
  }, config)
}
// The cycle is over: the current version leaves the stage with its SHA256 and the base,
// unless an amendment waits in the queue or the latest one stopped the exit.
async function exit (
  ctx: StageContext, data: SpecReviewData, quorum: Quorum
): Promise<StageStep> {
  const hold = exitHold(ctx.state.amends, data.cycle.stopped === true)
  if (hold !== undefined) {
    await ctx.ledger.event(`этап 2: кворум есть, ${hold}`)
    return { kind: 'continue', data: { ...data, step: 'approved' } }
  }
  await ctx.ledger.event(`этап 2: цикл ревью пройден – ${String(quorum.approved)} из ` +
    `${String(quorum.working)} ревьюеров последнего полного раунда APPROVED после ` +
    `пересчёта, открытых CRIT и WARN нет; спека ${data.spec.path} ${data.spec.sha256}`)
  await ctx.ledger.event(`этап 2: одобрена версия ${data.spec.path} ${data.spec.sha256}`)
  if (data.presence.rounds < data.presence.threshold) {
    await ctx.ledger.event('этап 2 закончился раньше порога – пользователь считается ' +
      'ушедшим')
  }
  const result: ApprovedSpec & { db: RemarkDb } = {
    path: data.spec.path, sha256: data.spec.sha256, db: data.db
  }
  return { kind: 'exit', result }
}
// The human allows more rounds or leaves the cycle waiting for the next amendment.
async function limitAnswer<D extends ReviewData> (
  ctx: StageContext, data: D, answers: Answers, config: ReviewConfig<D>
): Promise<StageStep> {
  const more = allowed(answers)
  const cycle = { ...data.cycle, asked: undefined }
  if (more === 0) {
    await ctx.ledger.event(`этап ${config.stageNo}: продолжение цикла после лимита не ` +
      'разрешено – цикл ждёт следующей поправки')
    return { kind: 'continue', data: { ...data, cycle } }
  }
  await ctx.ledger.event(`этап ${config.stageNo}: человек разрешил ещё ` +
    `${String(more)} раундов цикла`)
  const limit = data.cycle.steps + more
  const next = { ...data, cycle: { ...cycle, limit, held: undefined, ahead: undefined } }
  return await advance(ctx, next, data.cycle.held ?? 'collected', config)
}
export async function held<D extends ReviewData> (
  ctx: StageContext, data: D, from: From, config: ReviewConfig<D>, ahead?: string
): Promise<StageStep> {
  const waiting = await askLimit(
    ctx, config.stageNo, data, from, ahead, config.numberedLimits)
  return { kind: 'continue', data: { ...waiting, step: 'limit' } }
}
// A note on an amendment for the architect: at once when the stage stands, otherwise
// with the turn that comes anyway; at the limit the architect has no turn to take.
export async function told<D extends ReviewData> (
  ctx: StageContext, data: D, event: string, config: ReviewConfig<D>
): Promise<StageStep> {
  const architect = { ...data.architect, events: [...data.architect.events, event] }
  const next = { ...data, architect }
  // A cycle the human left at the limit asks again after the next amendment.
  if (next.step === 'limit' && next.cycle.asked === undefined) {
    const { held: from = 'collected', ahead } = next.cycle
    return await held(ctx, next, from, config, ahead)
  }
  if (data.step !== 'waiting' && data.step !== 'approved') {
    return { kind: 'continue', data: next }
  }
  return { kind: 'continue', data: await requestArchitect(ctx, next, config) }
}
// A version of an amendment drops the approval of the reviewed one by its SHA256 and
// goes to a full round, as plan 20261219-30 has it; a stage that stands goes on now.
async function amended (
  ctx: StageContext, raw: unknown, action: AmendAction
): Promise<StageStep> {
  const before = raw as SpecReviewData
  const presence = await counted(ctx, STAGE_NO, before.presence, 'reset')
  // Any next amendment lifts the stop of the previous one.
  const data = { ...before, presence, cycle: { ...before.cycle, stopped: undefined } }
  if (action.action === 'fix') {
    await ctx.ledger.event('этап 2: спека исправлений по поправке неприменима')
    return await told(ctx, data, 'Спека исправлений на этапе 2 неприменима: учесть ' +
      'поправку новой версией спеки.', CONFIG)
  }
  const runDir = ctx.state.runDir
  const expected = nextSpecPath(runDir, data.spec.path)
  const sha256 = action.sha256 ?? ''
  const problems = [
    ...await specProblems(action.spec_path ?? '', sha256, expected),
    ...await keptProblems(ctx, data)
  ]
  const problem = problems.length > 0 ? undefined : await replaceDiff(ctx, expected)
  if (problem !== undefined) problems.push(problem)
  const built = problems.length > 0
    ? undefined
    : await changesDiff(runDir, data.spec.path, expected)
  if (built !== undefined && 'problem' in built) problems.push(built.problem)
  if (built === undefined || 'problem' in built) {
    await ctx.ledger.event('этап 2: спека по поправке не прошла проверку: ' +
      problems.join('; '))
    return await told(ctx, data, 'Спека по поправке не прошла проверку регламента: ' +
      `${problems.join('; ')}; этап продолжается.`, CONFIG)
  }
  await ctx.ledger.event(`версия спеки по поправке: ${expected} ${sha256}; одобрение ` +
    `${basename(data.spec.path)} ${data.spec.sha256} снято, изменения – ${built.out}`)
  const next: SpecReviewData = {
    ...data,
    spec: { path: expected, sha256 },
    base: {
      spec_set: await specSet(expected),
      inputs: await reviewInputs(runDir, ctx.state.task.planPath)
    },
    cycle: { ...data.cycle, rewritten: true, stopped: undefined }
  }
  if (next.step === 'approved') return await advance(ctx, next, 'collected', CONFIG)
  if (next.step === 'limit' && next.cycle.asked === undefined) {
    return await advance(ctx, next, next.cycle.held ?? 'collected', CONFIG)
  }
  return { kind: 'continue', data: next }
}
// none lets a held exit go once the queue is empty; stop keeps the exit until the next
// amendment at any step, so the executor does not start against it.
export async function amendSettled<D extends ReviewData> (
  ctx: StageContext, before: D, action: 'none' | 'stop', config: ReviewConfig<D>
): Promise<StageStep> {
  const counted = await recount(ctx, config.stageNo, before, 'reset')
  const stopped = action === 'stop' ? true : undefined
  const data = { ...counted, cycle: { ...before.cycle, stopped } }
  if (stopped === true) {
    await ctx.ledger.event(`этап ${config.stageNo}: выход остановлен поправкой – ждёт ` +
      'следующей поправки')
  }
  if (data.step === 'limit' && data.cycle.asked === undefined) {
    const { held: from = 'collected', ahead } = data.cycle
    return await held(ctx, data, from, config, ahead)
  }
  if (data.step !== 'approved' || stopped === true) return { kind: 'continue', data }
  return await advance(ctx, data, 'collected', config)
}
// A turn held behind an amendment goes out once the answer to it is in.
async function released (ctx: StageContext, step: StageStep): Promise<StageStep> {
  if (step.kind !== 'continue') return step
  const data = step.data as SpecReviewData
  if (data.architect.held !== true) return step
  return { kind: 'continue', data: await requestArchitect(ctx, data, CONFIG) }
}
function amendContext (ctx: StageContext, raw: unknown): AmendContext {
  const data = raw as SpecReviewData
  return {
    architect: { model: architectModel(ctx) },
    state: `этап 2, шаг ${data.step}, спека ${data.spec.path}; новая версия идёт на ` +
      'полный раунд редакции, спеки исправлений на этапе 2 нет',
    nextSpecPath: nextSpecPath(ctx.state.runDir, data.spec.path),
    fixSpecPath: join(ctx.state.runDir, 'fix-spec-01.md')
  }
}
// The next step of the cycle by the base of remarks: decided follows a final answer of
// the architect, collected a full round or a recheck.
export async function advance<D extends ReviewData> (
  ctx: StageContext, raw: D, from: From, config: ReviewConfig<D>
): Promise<StageStep> {
  const replacement = await config.before?.(ctx, raw, from)
  if (replacement !== undefined) return replacement
  const taken = absorb(raw, from)
  for (const note of taken.notes) await ctx.ledger.event(note)
  const events = [...taken.host.architect.events, ...taken.events]
  let data: D = { ...taken.host, architect: { ...taken.host.architect, events } }
  const next = plan(data, from, data.architect.events.length, taken.unchecked)
  const name = basename(data.spec.path)
  // A step taken again adds only the fixes the version has not deferred yet: a
  // consultation between the steps of one version may bring more. deferred.md holds
  // fixes of the spec only, so the final review defers nothing.
  const known = data.db.deferred.filter((item) => item.spec === name)
    .flatMap((item) => item.ids)
  const fresh = config.final === 'spec'
    ? next.deferred.filter((id) => !known.includes(id))
    : []
  if (fresh.length > 0) {
    const change = deferFixes(data.db, name, fresh)
    for (const note of change.notes) await ctx.ledger.event(note)
    for (const problem of change.problems) {
      await ctx.ledger.event(`deferred.md не дописан: ${problem}`)
    }
    data = { ...data, db: change.db }
    await writeRemarkFiles(ctx.state.runDir, change.db)
  }
  const step = next.step
  if (step.kind === 'consult') return await consult(ctx, data, config)
  if (step.kind === 'architect') return await collected(ctx, data, config)
  if ((step.kind === 'full' || step.kind === 'recheck') && overLimit(data)) {
    return await held(ctx, data, from, config, config.ahead?.[step.kind])
  }
  if (step.kind === 'full') return await fullRound(ctx, data, config)
  if (step.kind === 'recheck') {
    data = await recount(ctx, config.stageNo, data, 'add')
    const since = await config.since(ctx, data, recheckSince(data, step.checks))
    data = { ...data, base: since.base }
    const result = await startRecheck(ctx, data, step.checks, since.changes, config.cycle)
    return await batched(ctx, result, config)
  }
  return await config.exit(ctx, data, step.quorum)
}
async function batched<D extends ReviewData> (
  ctx: StageContext, result: Batched<D>, config: ReviewConfig<D>
): Promise<StageStep> {
  const data = result.host
  if (result.kind === 'over') return await advance(ctx, data, 'collected', config)
  const step = data.cycle.batch?.kind ?? data.step
  return { kind: 'continue', data: { ...data, step } }
}
async function architected<D extends ReviewData> (
  ctx: StageContext, step: StageStep, config: ReviewConfig<D>
): Promise<StageStep> {
  if (step.kind !== 'continue') return step
  const data = step.data as D
  return data.step === 'decided' ? await advance(ctx, data, 'decided', config) : step
}
// The round ends when no reviewer works or waits for a form.
async function settled<D extends ReviewData> (
  ctx: StageContext, data: D, config: ReviewConfig<D>
): Promise<StageStep> {
  const open = data.reviewers.some((item) =>
    item.state === 'working' || item.state === 'rejected' || item.state === 'blocked')
  if (open) return { kind: 'continue', data }
  return await advance(ctx, config.collected?.(data) ?? data, 'collected', config)
}
async function refused<D extends ReviewData> (
  ctx: StageContext, data: D, reviewer: RoundReviewer, problems: string[],
  config: ReviewConfig<D>
): Promise<StageStep> {
  const returns = reviewer.returns + 1
  await ctx.ledger.event(`${label(data, reviewer, config)}: файлы ревью не прошли ` +
    `проверку (${String(returns)} подряд): ${problems.join('; ')}`)
  if (returns > MAX_RETURNS) {
    await ctx.prompt(`Файл замечаний ${noun(data, config).of} ${reviewer.name} не ` +
      'прошёл проверку', `rejected:${reviewer.name}`)
    const waiting = replaced(data, reviewer, { state: 'rejected', returns, problems })
    return { kind: 'continue', data: waiting }
  }
  const next = replaced(data, reviewer, { returns, problems })
  const note = returnNote(answerFiles(data, reviewer, config), problems, '')
  await request(ctx, next, reviewer, config, note)
  return { kind: 'continue', data: next }
}
export async function answered<D extends ReviewData> (
  ctx: StageContext, data: D, answer: AgentAnswer, config: ReviewConfig<D>
): Promise<StageStep> {
  if (answer.purpose === config.architect) {
    const step = await architectAnswer(ctx, data, answer, config)
    return await architected(ctx, step, config)
  }
  if (data.step === 'research') return await researchAnswer(ctx, data, answer, config)
  if (data.step === 'recheck') {
    const result = await batchAnswer(ctx, data, answer, config.cycle)
    return await batched(ctx, result, config)
  }
  const dispute = data.cycle.consult
  if (data.step === 'consult' && dispute !== undefined) {
    const step = await consultAnswer(ctx, dispute.consultation, answer, config.consult)
    return await consulted(ctx, data, dispute.dispute, step, config)
  }
  const reviewer = data.reviewers.find((item) =>
    item.purpose === answer.purpose && item.state === 'working')
  if (data.step !== 'review' || reviewer === undefined) {
    await ctx.ledger.event(`этап ${config.stageNo}: ответ ${answer.agentKey} вне ` +
      'раунда – пропущен')
    return { kind: 'continue', data }
  }
  const check = await checkReview({
    value: answer.value,
    files: reviewer,
    plan: config.round(data).plan,
    prior: data.db.remarks.filter((remark) => data.cycle.prior.includes(remark.id))
  })
  if (check.parsed === undefined) {
    return await refused(ctx, data, reviewer, check.problems, config)
  }
  const change = addRemarks(data.db, {
    file: basename(reviewer.review),
    author: reviewer.author ?? reviewer.name,
    round: data.round
  }, check.parsed)
  if (change.problems.length > 0) {
    return await refused(ctx, data, reviewer, change.problems, config)
  }
  for (const note of change.notes) await ctx.ledger.event(note)
  if (check.parsed.verdict === 'BLOCKED') {
    await ctx.prompt(`${capital(noun(data, config).one)} ${reviewer.name} ответил ` +
      'BLOCKED', `blocked:${reviewer.name}`)
    return {
      kind: 'continue',
      data: replaced(data, reviewer, {
        state: 'blocked', returns: 0, problems: undefined, note: check.parsed.note
      })
    }
  }
  const next = replaced({ ...data, db: change.db }, reviewer, {
    state: 'done', returns: 0, problems: undefined, verdict: check.parsed.verdict
  })
  return await settled(ctx, next, config)
}
// Undefined pauses the run when too few members of the round would be left:
// /mega-slam continue sends this one its request again.
export async function failed<D extends ReviewData> (
  ctx: StageContext, data: D, failure: AgentFailure, config: ReviewConfig<D>
): Promise<StageStep | undefined> {
  if (data.step === 'research') return await researchFailure(ctx, data, failure, config)
  if (data.step === 'recheck') {
    const result = await batchFailure(ctx, data, failure, config.cycle)
    return result === undefined ? undefined : await batched(ctx, result, config)
  }
  const dispute = data.cycle.consult
  if (data.step === 'consult' && dispute !== undefined) {
    const step = await consultFailure(ctx, dispute.consultation, failure)
    return step === undefined
      ? undefined
      : await consulted(ctx, data, dispute.dispute, step, config)
  }
  const reviewer = data.reviewers.find((item) =>
    item.purpose === failure.purpose && item.state === 'working')
  if (reviewer === undefined) return undefined
  const who = label(data, reviewer, config)
  // Decision 5 drops a reviewer whose model failed; a declined launch or pi-subagents
  // failing would drop every reviewer alike, so the run pauses with the request kept.
  if (failure.reason === DECLINED || failure.reason.startsWith(SUBAGENTS)) {
    await ctx.ledger.event(`${who} отказал – ${failure.reason}; ` +
      `это не отказ ${noun(data, config).of} – пауза прогона`)
    return undefined
  }
  const { min } = config.round(data)
  if (others(data, reviewer) < min) {
    const short = min === MIN_REVIEWERS
      ? 'работающих ревьюеров раунда меньше двух'
      : 'экспертов раунда не осталось'
    await ctx.ledger.event(`${who} отказал – ${failure.reason}; ${short} – пауза прогона`)
    return undefined
  }
  await ctx.ledger.event(`${who} отказал – ${failure.reason}; раунд идёт без него`)
  return await settled(ctx, replaced(data, reviewer, {
    state: 'failed', note: failure.reason
  }), config)
}
function tagged (data: ReviewData, tag: string): RoundReviewer | undefined {
  const [kind, name] = tag.split(':')
  if (kind !== 'rejected' && kind !== 'blocked') return undefined
  return data.reviewers.find((item) => item.name === name && item.state === kind)
}
export async function form<D extends ReviewData> (
  ctx: FormContext, data: D, tag: string, config: ReviewConfig<D>
): Promise<unknown> {
  if (tag.startsWith('architect:')) return await architectForm(ctx, data, tag)
  if (tag.startsWith('recheck:')) return await batchForm(ctx, data, tag)
  const reviewer = tagged(data, tag)
  const ui = ctx.ui
  if (reviewer === undefined || ui === undefined || !ui.hasUI) return undefined
  const names = noun(data, config)
  if (reviewer.state === 'rejected') {
    const again = `Вернуть ${names.to} ещё раз`
    const choice = await ui.ui.select(`Файл замечаний ${names.of} ${reviewer.name} ` +
      `${String(reviewer.returns)} раза подряд не прошёл проверку: ` +
      `${(reviewer.problems ?? []).join('; ')}`, [again, LATER])
    if (choice !== again) return undefined
    const comment = await ui.ui.input(`Комментарий ${names.to}`, 'можно оставить пустым')
    return { action: 'again', comment: comment?.trim() ?? '' }
  }
  // Exclusion may not leave the round without its members, as in onFailure.
  const exclude = others(data, reviewer) >= config.round(data).min
  const repeat = `Повторить этим ${names.by}`
  const choices = exclude ? [repeat, EXCLUDE, LATER] : [repeat, LATER]
  const choice = await ui.ui.select(`${capital(names.one)} ${reviewer.name} ответил ` +
    `BLOCKED: ${reviewer.note ?? ''}`, choices)
  if (exclude && choice === EXCLUDE) return { action: 'exclude', comment: '' }
  if (choice !== repeat) return undefined
  const comment = await ui.ui.input('Чем дополнить задание', 'можно оставить пустым')
  return { action: 'repeat', comment: comment?.trim() ?? '' }
}
export async function formAnswer<D extends ReviewData> (
  ctx: StageContext, before: D, tag: string, value: unknown, config: ReviewConfig<D>
): Promise<StageStep> {
  const data = await recount(ctx, config.stageNo, before, 'reset')
  if (tag.startsWith('architect:')) {
    return await architectFormAnswer(ctx, data, tag, value, config)
  }
  if (tag.startsWith('recheck:')) {
    const result = await batchFormAnswer(ctx, data, tag, value, config.cycle)
    return await batched(ctx, result, config)
  }
  const reviewer = tagged(data, tag)
  if (reviewer === undefined) return { kind: 'continue', data }
  const { action, comment } = value as { action: string, comment: string }
  const names = noun(data, config)
  const who = label(data, reviewer, config)
  if (action === 'again') {
    await ctx.ledger.event(`${who}: пользователь вернул файлы ${names.to}`)
    const next = replaced(data, reviewer, { state: 'working', returns: 0 })
    await request(ctx, next, reviewer, config, returnNote(
      answerFiles(data, reviewer, config), reviewer.problems ?? [], comment))
    return { kind: 'continue', data: next }
  }
  const { min } = config.round(data)
  // Another reviewer may have dropped out while the form was open.
  if (action === 'exclude' && others(data, reviewer) < min) {
    const short = min === MIN_REVIEWERS
      ? 'в раунде осталось бы меньше двух ревьюеров'
      : 'в раунде не осталось бы экспертов'
    await ctx.ledger.event(`${who}: исключение не выполнено – ${short}`)
    await ctx.prompt(`${capital(names.one)} ${reviewer.name} ответил BLOCKED`,
      `blocked:${reviewer.name}`)
    return { kind: 'continue', data }
  }
  if (action === 'exclude') {
    await ctx.ledger.event(`${who}: пользователь исключил ${names.of} из раунда после ` +
      'BLOCKED')
    return await settled(ctx, replaced(data, reviewer, { state: 'excluded' }), config)
  }
  const moved: string[] = []
  for (const path of [reviewer.review, reviewer.plan]) {
    const target = await setAside(path)
    if (target !== undefined) moved.push(target)
  }
  await ctx.ledger.event(`${who}: повтор после BLOCKED, прежние файлы – ` +
    (moved.length === 0 ? 'нет' : moved.join(', ')))
  const next = replaced(data, reviewer, { state: 'working', returns: 0 })
  const note = blockedNote(reviewer, answerFiles(data, reviewer, config), comment)
  await request(ctx, next, reviewer, config, note)
  return { kind: 'continue', data: next }
}
// The limit question or a round of questions of the architect.
export async function human<D extends ReviewData> (
  ctx: StageContext, before: D, tag: string, answers: Answers, config: ReviewConfig<D>
): Promise<StageStep> {
  const data = await recount(ctx, config.stageNo, before, 'reset')
  if (tag === data.cycle.asked) return await limitAnswer(ctx, data, answers, config)
  return await humanAnswered(ctx, data, tag, answers, config)
}
// A full round after the first marks the earlier remarks and writes no plan.
function specRound (data: SpecReviewData): RoundKind {
  const repeat = data.round === 1 ? undefined : data.cycle.repeat
  return {
    role: 'reviewer',
    prefix: 'spec-review',
    template: repeat === undefined ? TEMPLATE : REPEAT_TEMPLATE,
    data: repeat === undefined ? data.base : { ...data.base, ...repeat },
    plan: repeat === undefined,
    min: MIN_REVIEWERS
  }
}
async function specSince (
  ctx: StageContext, data: SpecReviewData, version: string
): Promise<{ changes: string, base: SpecReviewData['base'] }> {
  const changes = await changesSince(data.spec.path, version)
  const shown = changes.length > 0
    ? changes.join(', ')
    : await decisionFile(ctx, data, STAGE_NO)
  return { changes: shown, base: data.base }
}
const CONFIG: ReviewConfig<SpecReviewData> = {
  stageNo: STAGE_NO,
  architect: ARCHITECT,
  cycle: CYCLE,
  consult: CONSULT,
  final: 'spec',
  round: specRound,
  turn: specTurn,
  paths: specTurnPaths,
  since: specSince,
  subject: (data) => data.base.spec_set.split(', '),
  inputs: async (ctx) =>
    await reviewInputs(ctx.state.runDir, ctx.state.task.planPath),
  kept: keptProblems,
  problems: specNextProblems,
  take: takeSpec,
  start: startSpecRun,
  handlers: { run: { onAnswer: runAnswer, onFailure: runFailure } },
  exit
}
// Stage 2 of the skill: the spec of stage 1 goes to every reviewer of the setup, their
// remarks go to the base of remarks, the architect decides on them and the cycle of
// cycle.ts takes each next step until the quorum lets the version leave.
export const specReviewStage: Stage = {
  id: 'spec-review',
  enter: start,
  onAnswer: async (ctx, raw, answer) =>
    await answered(ctx, raw as SpecReviewData, answer, CONFIG),
  onHuman: async (ctx, raw, tag, answers) =>
    await human(ctx, raw as SpecReviewData, tag, answers, CONFIG),
  form: async (ctx, raw, tag) => await form(ctx, raw as SpecReviewData, tag, CONFIG),
  onForm: async (ctx, raw, tag, value) =>
    await formAnswer(ctx, raw as SpecReviewData, tag, value, CONFIG),
  onFailure: async (ctx, raw, failure) =>
    await failed(ctx, raw as SpecReviewData, failure, CONFIG),
  amendContext,
  onAmendAction: async (ctx, raw, action) =>
    await released(ctx, await amended(ctx, raw, action)),
  onAmendSettled: async (ctx, raw, action) =>
    await released(ctx, await amendSettled(ctx, raw as SpecReviewData, action, CONFIG))
}
