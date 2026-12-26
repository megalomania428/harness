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
  requestArchitect, researchAnswer, researchFailure, type ArchitectState
} from './architect.ts'
import {
  checkReview, reviewers, reviewFiles, reviewInputs, reviewRequest, specSet
} from './assignments.ts'
import {
  consultAnswer, consultFailure, startConsult, type ConsultConfig, type Consulted
} from './consult.ts'
import {
  absorb, batchAnswer, batchFailure, batchForm, batchFormAnswer, changesSince,
  consultOver, cycleState, fullRoundState, plan, startRecheck, type Batched,
  type CycleConfig, type CycleState, type Dispute, type From, type Quorum
} from './cycle.ts'
import { allowed, askLimit, counted, exitHold, overLimit } from './limits.ts'
import { remarksText } from './decisions.ts'
import type { Verdict } from './remarks-parse.ts'
import {
  addRemarks, deferFixes, emptyRemarkDb, writeRemarkFiles, type RemarkDb
} from './remarks.ts'
import { DECLINED, SUBAGENTS } from './run.ts'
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
const AGAIN = 'Вернуть ревьюеру ещё раз'
const REPEAT = 'Повторить этим ревьюером'
const EXCLUDE = 'Исключить из раунда'
const LATER = 'Отложить'
interface RoundReviewer {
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
}
type ArchitectStep = 'architect' | 'research' | 'waiting' | 'missing' | 'stalled'
export interface SpecReviewData {
  // review: a full round is out; recheck: the rechecks of the authors are out;
  // consult: a consultation is out; architect: a request is out to the architect;
  // research: an action of the architect works; waiting: the architect waits for
  // answers to its questions; missing, stalled and rejected: a form of the stage waits
  // for the human; limit: the cycle waits for more rounds; approved: the quorum is
  // there and the exit waits for the amendments in the queue; decided: a final answer
  // of the architect applied, for the next step of the cycle in the same handler.
  step: 'review' | 'recheck' | 'consult' | ArchitectStep | 'rejected' | 'decided' |
  'limit' | 'approved'
  spec: { path: string, sha256: string }
  // Passed on from stage 1 for the count of rounds without questions.
  presence: { threshold: number, rounds: number }
  // The number of the latest full round.
  round: number
  // The data of the assignment besides the files of each reviewer, kept so a returned
  // request repeats the assignment as it was.
  base: { spec_set: string, inputs: string }
  db: RemarkDb
  // The reviewers of the latest full round.
  reviewers: RoundReviewer[]
  architect: ArchitectState
  cycle: CycleState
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
async function request (
  ctx: StageContext, data: SpecReviewData, reviewer: RoundReviewer, preface?: string
): Promise<void> {
  // A full round after the first marks the earlier remarks and writes no plan.
  const repeat = data.round === 1 ? undefined : data.cycle.repeat
  await ctx.request(reviewRequest(reviewer, reviewer, {
    role: 'reviewer',
    template: repeat === undefined ? TEMPLATE : REPEAT_TEMPLATE,
    stageNo: STAGE_NO,
    data: repeat === undefined ? data.base : { ...data.base, ...repeat },
    purpose: reviewer.purpose,
    plan: repeat === undefined
  }, preface))
}
function replaced (
  data: SpecReviewData, reviewer: RoundReviewer, patch: Partial<RoundReviewer>
): SpecReviewData {
  const list = data.reviewers.map((item) =>
    item.purpose === reviewer.purpose ? { ...item, ...patch } : item)
  return { ...data, reviewers: list }
}
// The reviewers of the round besides this one that have not dropped out.
function others (data: SpecReviewData, reviewer: RoundReviewer): number {
  return data.reviewers.filter((item) => item.purpose !== reviewer.purpose &&
    item.state !== 'failed' && item.state !== 'excluded').length
}
function label (data: SpecReviewData, reviewer: RoundReviewer): string {
  return `ревьюер ${reviewer.name}, раунд ${pad2(data.round)}`
}
// Only the first full round writes a plan.
function answerFiles (data: SpecReviewData, reviewer: RoundReviewer): string {
  return data.round === 1 ? `${reviewer.plan} и ${reviewer.review}` : reviewer.review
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
// Every reviewer of the setup takes each full round: dropping out holds for one round.
function roundReviewers (ctx: StageContext, round: number): RoundReviewer[] {
  const choices = ctx.state.setup?.models.reviewer ?? []
  return reviewers(choices).map((reviewer): RoundReviewer => ({
    ...reviewer,
    ...reviewFiles(ctx.state.runDir, 'reviewer', STAGE_NO, round, reviewer),
    purpose: `spec-review:${pad2(round)}:${reviewer.name}`,
    state: 'working',
    returns: 0
  }))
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
    reviewers: roundReviewers(ctx, round),
    cycle: cycleState(result.spec.path)
  }
  const models = data.reviewers.map((item) => item.model).join(', ')
  await ctx.ledger.event(`этап 2, раунд ${pad2(round)}: спека ${result.spec.path} ` +
    `${result.spec.sha256}, ревьюеры ${models}`)
  for (const reviewer of data.reviewers) await request(ctx, data, reviewer)
  return { kind: 'continue', data }
}
// A full round of every reviewer after a fixed CRIT, a rewritten mechanism or a quorum
// not reached.
async function fullRound (ctx: StageContext, raw: SpecReviewData): Promise<StageStep> {
  const changes = await changesSince(raw.spec.path, raw.cycle.reviewed)
  const shown = changes.length > 0 ? changes.join(', ') : await decisionFile(ctx, raw)
  const round = raw.round + 1
  const data: SpecReviewData = {
    ...raw,
    step: 'review',
    presence: await counted(ctx, STAGE_NO, raw.presence, 'add'),
    round,
    reviewers: roundReviewers(ctx, round),
    cycle: fullRoundState(raw, shown)
  }
  const models = data.reviewers.map((item) => item.model).join(', ')
  await ctx.ledger.event(`этап 2, раунд ${pad2(round)}: полный раунд, спека ` +
    `${data.spec.path} ${data.spec.sha256}, прежних замечаний к отметке ` +
    `${String(data.cycle.prior.length)}, ревьюеры ${models}`)
  for (const reviewer of data.reviewers) await request(ctx, data, reviewer)
  return { kind: 'continue', data }
}
// A step without a new version shows the decisions instead of the changes.
async function decisionFile (ctx: StageContext, data: SpecReviewData): Promise<string> {
  const path = remarksPath(ctx, data)
  const title = `Замечания раунда ${pad2(data.round)}`
  await writeFileAtomic(path, remarksText(data.db, title))
  return path
}
// The spec set, the review and recheck files that raised and marked the remark and the
// contract files of the stage, read again: the facts of the turns since the version
// came may carry the decision under dispute.
async function consultInputs (
  ctx: StageContext, data: SpecReviewData, id: string
): Promise<string> {
  const runDir = ctx.state.runDir
  const remark = data.db.remarks.find((item) => item.id === id)
  const files = (remark?.history ?? []).flatMap((event) =>
    event.kind === 'decision' ? [] : [join(runDir, event.source)])
  const set = data.base.spec_set.split(', ')
  const quoted = [...set, ...new Set(files)].map((file) => `\`${file}\``).join(', ')
  return `${quoted}, ${await reviewInputs(runDir, ctx.state.task.planPath)}`
}
// One dispute at a time, each in files of its own; the arguments of each go to the
// architect as an event, and its turn comes after the last consultation.
async function consult (ctx: StageContext, data: SpecReviewData): Promise<StageStep> {
  const [dispute, ...rest] = data.cycle.disputes
  if (dispute === undefined) return await advance(ctx, data, 'collected')
  const n = data.cycle.consults + 1
  const reviewers = data.reviewers.filter((item) => item.state === 'done' &&
    !data.cycle.gone.includes(item.name) && item.name !== dispute.author)
  const step = await startConsult(ctx, {
    n,
    key: dispute.key,
    question: dispute.question,
    inputs: await consultInputs(ctx, data, dispute.id),
    reviewers
  }, CONSULT)
  return await consulted(ctx, {
    ...data, cycle: { ...data.cycle, consults: n, disputes: rest }
  }, dispute, step)
}
async function consulted (
  ctx: StageContext, data: SpecReviewData, dispute: Dispute, step: Consulted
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
  })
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
async function limitAnswer (
  ctx: StageContext, data: SpecReviewData, answers: Answers
): Promise<StageStep> {
  const more = allowed(answers)
  const cycle = { ...data.cycle, asked: undefined }
  if (more === 0) {
    await ctx.ledger.event('этап 2: продолжение цикла после лимита не разрешено – ' +
      'цикл ждёт следующей поправки')
    return { kind: 'continue', data: { ...data, cycle } }
  }
  await ctx.ledger.event(`этап 2: человек разрешил ещё ${String(more)} раундов цикла`)
  const limit = data.cycle.steps + more
  const next = { ...data, cycle: { ...cycle, limit, held: undefined } }
  return await advance(ctx, next, data.cycle.held ?? 'collected')
}
// A cycle the human left at the limit asks again after the next amendment.
async function askAgain (ctx: StageContext, data: SpecReviewData): Promise<StageStep> {
  const held = await askLimit(ctx, STAGE_NO, data, data.cycle.held ?? 'collected')
  return { kind: 'continue', data: { ...held, step: 'limit' } }
}
// A note on an amendment for the architect: at once when the stage stands, otherwise
// with the turn that comes anyway; at the limit the architect has no turn to take.
async function told (
  ctx: StageContext, data: SpecReviewData, event: string
): Promise<StageStep> {
  const architect = { ...data.architect, events: [...data.architect.events, event] }
  const next = { ...data, architect }
  if (next.step === 'limit' && next.cycle.asked === undefined) {
    return await askAgain(ctx, next)
  }
  if (data.step !== 'waiting' && data.step !== 'approved') {
    return { kind: 'continue', data: next }
  }
  return { kind: 'continue', data: await requestArchitect(ctx, next) }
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
      'поправку новой версией спеки.')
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
      `${problems.join('; ')}; этап продолжается.`)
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
  if (next.step === 'approved') return await advance(ctx, next, 'collected')
  if (next.step === 'limit' && next.cycle.asked === undefined) {
    return await advance(ctx, next, next.cycle.held ?? 'collected')
  }
  return { kind: 'continue', data: next }
}
// none lets a held exit go once the queue is empty; stop keeps the exit until the next
// amendment at any step, so the executor does not start against it.
async function amendSettled (
  ctx: StageContext, raw: unknown, action: 'none' | 'stop'
): Promise<StageStep> {
  const before = raw as SpecReviewData
  const presence = await counted(ctx, STAGE_NO, before.presence, 'reset')
  const stopped = action === 'stop' ? true : undefined
  const data = { ...before, presence, cycle: { ...before.cycle, stopped } }
  if (stopped === true) {
    await ctx.ledger.event('этап 2: выход остановлен поправкой – ждёт следующей поправки')
  }
  if (data.step === 'limit' && data.cycle.asked === undefined) {
    return await askAgain(ctx, data)
  }
  if (data.step !== 'approved' || stopped === true) return { kind: 'continue', data }
  return await advance(ctx, data, 'collected')
}
// A turn held behind an amendment goes out once the answer to it is in.
async function released (ctx: StageContext, step: StageStep): Promise<StageStep> {
  if (step.kind !== 'continue') return step
  const data = step.data as SpecReviewData
  if (data.architect.held !== true) return step
  return { kind: 'continue', data: await requestArchitect(ctx, data) }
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
async function advance (
  ctx: StageContext, raw: SpecReviewData, from: From
): Promise<StageStep> {
  const taken = absorb(raw, from)
  for (const note of taken.notes) await ctx.ledger.event(note)
  const events = [...taken.host.architect.events, ...taken.events]
  let data: SpecReviewData = {
    ...taken.host, architect: { ...taken.host.architect, events }
  }
  const next = plan(data, from, data.architect.events.length, taken.unchecked)
  const name = basename(data.spec.path)
  // A step taken again adds only the fixes the version has not deferred yet: a
  // consultation between the steps of one version may bring more.
  const known = data.db.deferred.filter((item) => item.spec === name)
    .flatMap((item) => item.ids)
  const fresh = next.deferred.filter((id) => !known.includes(id))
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
  if (step.kind === 'consult') return await consult(ctx, data)
  if (step.kind === 'architect') return await collected(ctx, data)
  if ((step.kind === 'full' || step.kind === 'recheck') && overLimit(data)) {
    const held = await askLimit(ctx, STAGE_NO, data, from)
    return { kind: 'continue', data: { ...held, step: 'limit' } }
  }
  if (step.kind === 'full') return await fullRound(ctx, data)
  if (step.kind === 'recheck') {
    data = { ...data, presence: await counted(ctx, STAGE_NO, data.presence, 'add') }
    const changes = await changesSince(data.spec.path, data.cycle.checked)
    const shown = changes.length > 0 ? changes.join(', ') : await decisionFile(ctx, data)
    return await batched(ctx, await startRecheck(ctx, data, step.checks, shown, CYCLE))
  }
  return await exit(ctx, data, step.quorum)
}
async function batched (
  ctx: StageContext, result: Batched<SpecReviewData>
): Promise<StageStep> {
  const data = result.host
  if (result.kind === 'over') return await advance(ctx, data, 'collected')
  const step = data.cycle.batch?.kind ?? data.step
  return { kind: 'continue', data: { ...data, step } }
}
async function architected (ctx: StageContext, step: StageStep): Promise<StageStep> {
  if (step.kind !== 'continue') return step
  const data = step.data as SpecReviewData
  return data.step === 'decided' ? await advance(ctx, data, 'decided') : step
}
// The round ends when no reviewer works or waits for a form.
async function settled (ctx: StageContext, data: SpecReviewData): Promise<StageStep> {
  const open = data.reviewers.some((item) =>
    item.state === 'working' || item.state === 'rejected' || item.state === 'blocked')
  if (open) return { kind: 'continue', data }
  return await advance(ctx, data, 'collected')
}
async function refused (
  ctx: StageContext, data: SpecReviewData, reviewer: RoundReviewer,
  problems: string[]
): Promise<StageStep> {
  const returns = reviewer.returns + 1
  await ctx.ledger.event(`${label(data, reviewer)}: файлы ревью не прошли проверку ` +
    `(${String(returns)} подряд): ${problems.join('; ')}`)
  if (returns > MAX_RETURNS) {
    await ctx.prompt(`Файл замечаний ревьюера ${reviewer.name} не прошёл проверку`,
      `rejected:${reviewer.name}`)
    const held = replaced(data, reviewer, { state: 'rejected', returns, problems })
    return { kind: 'continue', data: held }
  }
  const next = replaced(data, reviewer, { returns, problems })
  const note = returnNote(answerFiles(data, reviewer), problems, '')
  await request(ctx, next, reviewer, note)
  return { kind: 'continue', data: next }
}
async function answered (
  ctx: StageContext, raw: unknown, answer: AgentAnswer
): Promise<StageStep> {
  const data = raw as SpecReviewData
  if (answer.purpose === ARCHITECT) {
    return await architected(ctx, await architectAnswer(ctx, data, answer))
  }
  if (data.step === 'research') return await researchAnswer(ctx, data, answer)
  if (data.step === 'recheck') {
    return await batched(ctx, await batchAnswer(ctx, data, answer, CYCLE))
  }
  const held = data.cycle.consult
  if (data.step === 'consult' && held !== undefined) {
    const step = await consultAnswer(ctx, held.consultation, answer, CONSULT)
    return await consulted(ctx, data, held.dispute, step)
  }
  const reviewer = data.reviewers.find((item) =>
    item.purpose === answer.purpose && item.state === 'working')
  if (data.step !== 'review' || reviewer === undefined) {
    await ctx.ledger.event(`этап 2: ответ ${answer.agentKey} вне раунда – пропущен`)
    return { kind: 'continue', data }
  }
  const check = await checkReview({
    value: answer.value,
    files: reviewer,
    plan: data.round === 1,
    prior: data.db.remarks.filter((remark) => data.cycle.prior.includes(remark.id))
  })
  if (check.parsed === undefined) {
    return await refused(ctx, data, reviewer, check.problems)
  }
  const change = addRemarks(data.db, {
    file: basename(reviewer.review), author: reviewer.name, round: data.round
  }, check.parsed)
  if (change.problems.length > 0) {
    return await refused(ctx, data, reviewer, change.problems)
  }
  for (const note of change.notes) await ctx.ledger.event(note)
  if (check.parsed.verdict === 'BLOCKED') {
    await ctx.prompt(`Ревьюер ${reviewer.name} ответил BLOCKED`,
      `blocked:${reviewer.name}`)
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
  return await settled(ctx, next)
}
// Undefined pauses the run when fewer than two reviewers of the round would be left:
// /mega-slam continue sends this one its request again.
async function failed (
  ctx: StageContext, raw: unknown, failure: AgentFailure
): Promise<StageStep | undefined> {
  const data = raw as SpecReviewData
  if (data.step === 'research') return await researchFailure(ctx, data, failure)
  if (data.step === 'recheck') {
    const result = await batchFailure(ctx, data, failure, CYCLE)
    return result === undefined ? undefined : await batched(ctx, result)
  }
  const held = data.cycle.consult
  if (data.step === 'consult' && held !== undefined) {
    const step = await consultFailure(ctx, held.consultation, failure)
    return step === undefined ? undefined : await consulted(ctx, data, held.dispute, step)
  }
  const reviewer = data.reviewers.find((item) =>
    item.purpose === failure.purpose && item.state === 'working')
  if (reviewer === undefined) return undefined
  // Decision 5 drops a reviewer whose model failed; a declined launch or pi-subagents
  // failing would drop every reviewer alike, so the run pauses with the request kept.
  if (failure.reason === DECLINED || failure.reason.startsWith(SUBAGENTS)) {
    await ctx.ledger.event(`${label(data, reviewer)} отказал – ${failure.reason}; ` +
      'это не отказ ревьюера – пауза прогона')
    return undefined
  }
  if (others(data, reviewer) < MIN_REVIEWERS) {
    await ctx.ledger.event(`${label(data, reviewer)} отказал – ${failure.reason}; ` +
      'работающих ревьюеров раунда меньше двух – пауза прогона')
    return undefined
  }
  await ctx.ledger.event(`${label(data, reviewer)} отказал – ${failure.reason}; ` +
    'раунд идёт без него')
  return await settled(ctx, replaced(data, reviewer, {
    state: 'failed', note: failure.reason
  }))
}
function tagged (data: SpecReviewData, tag: string): RoundReviewer | undefined {
  const [kind, name] = tag.split(':')
  if (kind !== 'rejected' && kind !== 'blocked') return undefined
  return data.reviewers.find((item) => item.name === name && item.state === kind)
}
async function form (
  ctx: FormContext, raw: unknown, tag: string
): Promise<unknown> {
  const data = raw as SpecReviewData
  if (tag.startsWith('architect:')) return await architectForm(ctx, data, tag)
  if (tag.startsWith('recheck:')) return await batchForm(ctx, data, tag)
  const reviewer = tagged(data, tag)
  const ui = ctx.ui
  if (reviewer === undefined || ui === undefined || !ui.hasUI) return undefined
  if (reviewer.state === 'rejected') {
    const choice = await ui.ui.select(`Файл замечаний ревьюера ${reviewer.name} ` +
      `${String(reviewer.returns)} раза подряд не прошёл проверку: ` +
      `${(reviewer.problems ?? []).join('; ')}`, [AGAIN, LATER])
    if (choice !== AGAIN) return undefined
    const comment = await ui.ui.input('Комментарий ревьюеру', 'можно оставить пустым')
    return { action: 'again', comment: comment?.trim() ?? '' }
  }
  // Exclusion may not leave the round without its two reviewers, as in onFailure.
  const exclude = others(data, reviewer) >= MIN_REVIEWERS
  const choices = exclude ? [REPEAT, EXCLUDE, LATER] : [REPEAT, LATER]
  const choice = await ui.ui.select(`Ревьюер ${reviewer.name} ответил BLOCKED: ` +
    (reviewer.note ?? ''), choices)
  if (exclude && choice === EXCLUDE) return { action: 'exclude', comment: '' }
  if (choice !== REPEAT) return undefined
  const comment = await ui.ui.input('Чем дополнить задание', 'можно оставить пустым')
  return { action: 'repeat', comment: comment?.trim() ?? '' }
}
async function formAnswer (
  ctx: StageContext, raw: unknown, tag: string, value: unknown
): Promise<StageStep> {
  const before = raw as SpecReviewData
  const presence = await counted(ctx, STAGE_NO, before.presence, 'reset')
  const data = { ...before, presence }
  if (tag.startsWith('architect:')) {
    return await architectFormAnswer(ctx, data, tag, value)
  }
  if (tag.startsWith('recheck:')) {
    return await batched(ctx, await batchFormAnswer(ctx, data, tag, value, CYCLE))
  }
  const reviewer = tagged(data, tag)
  if (reviewer === undefined) return { kind: 'continue', data }
  const { action, comment } = value as { action: string, comment: string }
  if (action === 'again') {
    await ctx.ledger.event(`${label(data, reviewer)}: пользователь вернул файлы ` +
      'ревьюеру')
    const next = replaced(data, reviewer, { state: 'working', returns: 0 })
    await request(ctx, next, reviewer,
      returnNote(answerFiles(data, reviewer), reviewer.problems ?? [], comment))
    return { kind: 'continue', data: next }
  }
  // Another reviewer may have dropped out while the form was open.
  if (action === 'exclude' && others(data, reviewer) < MIN_REVIEWERS) {
    await ctx.ledger.event(`${label(data, reviewer)}: исключение не выполнено – ` +
      'в раунде осталось бы меньше двух ревьюеров')
    await ctx.prompt(`Ревьюер ${reviewer.name} ответил BLOCKED`,
      `blocked:${reviewer.name}`)
    return { kind: 'continue', data }
  }
  if (action === 'exclude') {
    await ctx.ledger.event(`${label(data, reviewer)}: пользователь исключил ` +
      'ревьюера из раунда после BLOCKED')
    return await settled(ctx, replaced(data, reviewer, { state: 'excluded' }))
  }
  const moved: string[] = []
  for (const path of [reviewer.review, reviewer.plan]) {
    const target = await setAside(path)
    if (target !== undefined) moved.push(target)
  }
  await ctx.ledger.event(`${label(data, reviewer)}: повтор после BLOCKED, прежние ` +
    `файлы – ${moved.length === 0 ? 'нет' : moved.join(', ')}`)
  const next = replaced(data, reviewer, { state: 'working', returns: 0 })
  const note = blockedNote(reviewer, answerFiles(data, reviewer), comment)
  await request(ctx, next, reviewer, note)
  return { kind: 'continue', data: next }
}
// Stage 2 of the skill: the spec of stage 1 goes to every reviewer of the setup, their
// remarks go to the base of remarks, the architect decides on them and the cycle of
// cycle.ts takes each next step until the quorum lets the version leave.
export const specReviewStage: Stage = {
  id: 'spec-review',
  enter: start,
  onAnswer: answered,
  onHuman: async (ctx, raw, tag, answers) => {
    const before = raw as SpecReviewData
    const presence = await counted(ctx, STAGE_NO, before.presence, 'reset')
    const data = { ...before, presence }
    if (tag === data.cycle.asked) return await limitAnswer(ctx, data, answers)
    return await humanAnswered(ctx, data, tag, answers)
  },
  form,
  onForm: formAnswer,
  onFailure: failed,
  amendContext,
  onAmendAction: async (ctx, raw, action) =>
    await released(ctx, await amended(ctx, raw, action)),
  onAmendSettled: async (ctx, raw, action) =>
    await released(ctx, await amendSettled(ctx, raw, action))
}
