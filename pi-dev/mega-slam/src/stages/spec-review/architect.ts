// cspell:ignore спека спеки спеку ревьюеры
import { readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { pad2, writeFileAtomic } from '../../core/fs.ts'
import { modelArgument } from '../../core/models.ts'
import type { Answers } from '../../core/questions.ts'
import type {
  AgentAnswer, AgentFailure, FormContext, StageContext, StageStep
} from '../../core/stage.ts'
import { isFile } from '../../paths.ts'
import {
  inquiryProblems, readQuestions, specProblems, summaryProblems
} from '../architect-checks.ts'
import {
  RESEARCH, type ArchitectAction, type FactsSummary, type ResearchAction,
  type ResearchHandler, type ResearchStep, type TurnPaths
} from '../inspection/research.ts'
import { goneOn } from '../inspection/scouts.ts'
import { reviewInputs, specSet } from './assignments.ts'
import { decisionProblems, needsFix, remarksText } from './decisions.ts'
import type { ReviewConfig, ReviewData, SpecReviewData } from './index.ts'
import { causeProblems, recount } from './limits.ts'
import { recordDecisions, writeRemarkFiles, type RemarkDecision } from './remarks.ts'
import { startRun } from './run.ts'
import { changesDiff, nextSpecPath, replaceDiff, sha256Of } from './spec-version.ts'
export const ARCHITECT = 'spec-review:architect'
const STAGE_NO = '2'
// Refused answers the stage returns to the architect in a row before the human decides,
// as on stage 1.
const MAX_RETURNS = 3
const RETRY = 'Повторить'
const RETRY_RUN = 'Повторить прогон'
const RETURN = 'Вернуть архитектору без этого действия'
const WITHOUT = 'Вернуть архитектору без отчётов'
const WITHOUT_RUN = 'Вернуть архитектору без результатов'
const AGAIN = 'Вернуть архитектору ещё раз'
const LATER = 'Отложить'
export type ActionKind = 'inspect' | 'precedents' | 'run' | 'consult'
// The next action of architect-remarks in spec-review/answers.ts and of architect-final
// in execution/answers.ts.
export interface RemarksAction extends Omit<ArchitectAction, 'action'> {
  action: 'spec' | 'run' | 'inspect' | 'precedents' | 'ask' | 'none' | 'fix' | 'consult'
  request_path?: string
  fix_spec_path?: string
  valve?: string
}
// The files of one architect turn of a cycle of review.
export type ReviewPaths = TurnPaths & { run: string }
interface RemarksAnswer {
  decisions: RemarkDecision[]
  next: RemarksAction
}
export interface ArchitectState {
  // The latest architect turn of the stage, the number in the names of its files.
  turn: number
  // Events for the next architect turn.
  events: string[]
  research?: { action: ActionKind, data: unknown }
  // The reports of the latest research that the next answer of the architect sums up.
  summary?: FactsSummary
  // The action that the form of step missing or stalled is about.
  blocked?: RemarksAction
  // Why every scout or reviewer of the action failed, and the files of the scouts.
  stalled?: string
  stalledFacts?: FactsSummary
  // A turn waits behind an amendment in the queue until the answer to it.
  held?: boolean
  // Answers refused in a row and the problems of the latest one.
  rejected: number
  problems?: string[]
  // Tags of the question rounds the human has not answered yet.
  open: string[]
  // The request of every run started on the stage, so a repeat gets files of its own.
  runs: string[]
}
export function architectState (): ArchitectState {
  return { turn: 0, events: [], rejected: 0, open: [], runs: [] }
}
export function architectModel (ctx: StageContext): string {
  const choice = ctx.state.setup?.models.architect[0]
  if (choice === undefined) throw new Error('the setup of the run names no architect')
  return modelArgument(choice)
}
function presence (data: SpecReviewData): string {
  const { threshold, rounds } = data.presence
  if (rounds < threshold) return 'на месте – развилки выносить ему вопросами'
  return `ушёл – ${String(rounds)} раунда без вопросов подряд; развилки решать без ` +
    'него по правилам решений без пользователя'
}
export function remarksPath (
  ctx: StageContext, data: ReviewData, stageNo: string
): string {
  return join(ctx.state.runDir, `remarks-${stageNo}-${pad2(data.round)}.md`)
}
// The files of one architect turn carry the stage number, so they never meet the
// files of the turns of another stage.
export function turnPaths (
  ctx: StageContext, spec: string, stageNo: string, turn: number
): ReviewPaths {
  const dir = ctx.state.runDir
  const tail = `${stageNo}-${pad2(turn)}.md`
  return {
    stageNo,
    turn,
    spec,
    inquiry: join(dir, `inquiry-${tail}`),
    questions: join(dir, `ask-${tail}`),
    consult: join(dir, `consult-${tail}`),
    facts: join(dir, `facts-${tail}`),
    run: join(dir, `run-${tail}`)
  }
}
export function specTurnPaths (
  ctx: StageContext, data: SpecReviewData, turn: number
): ReviewPaths {
  return turnPaths(ctx, data.spec.path, STAGE_NO, turn)
}
export function specTurn (
  ctx: StageContext, data: SpecReviewData, paths: ReviewPaths
): { template: { stage: string, name: string }, data: Record<string, string> } {
  return {
    template: { stage: 'spec-review', name: 'architect-remarks' },
    data: {
      remarks_path: remarksPath(ctx, data, STAGE_NO),
      user_presence: presence(data),
      next_spec_path: nextSpecPath(ctx.state.runDir, data.spec.path),
      inquiry_path: paths.inquiry,
      questions_path: paths.questions,
      run_request_path: paths.run
    }
  }
}
// Every turn writes the remarks file of the round again, so it shows the decisions of
// the earlier turns; the events of the stage come in front of the assignment.
export async function requestArchitect<D extends ReviewData> (
  ctx: StageContext, data: D, config: ReviewConfig<D>
): Promise<D> {
  // The amendment in the queue goes to the architect first: a turn sent behind it would
  // name the next version, which the amendment may take.
  if (ctx.state.amends.length > 0) {
    return { ...data, step: 'architect', architect: { ...data.architect, held: true } }
  }
  const state = data.architect
  const turn = state.turn + 1
  const paths = config.paths(ctx, data, turn)
  const remarks = remarksPath(ctx, data, config.stageNo)
  const title = `Замечания раунда ${pad2(data.round)}`
  await writeFileAtomic(remarks, remarksText(data.db, title))
  const preface = state.events.length === 0
    ? undefined
    : `События регламента:\n- ${state.events.join('\n- ')}\n\nЗадание ниже повторено ` +
      'полностью.'
  await ctx.request({
    role: 'architect',
    model: architectModel(ctx),
    ...config.turn(ctx, data, paths),
    stageNo: config.stageNo,
    purpose: config.architect,
    ...(preface === undefined ? {} : { preface })
  })
  return {
    ...data, step: 'architect', architect: { ...state, turn, events: [], held: undefined }
  }
}
// The round is over: its remarks go to the architect.
export async function collected<D extends ReviewData> (
  ctx: StageContext, data: D, config: ReviewConfig<D>
): Promise<StageStep> {
  const open = data.db.remarks.filter((remark) =>
    remark.status !== 'addressed' && remark.status !== 'settled')
  // By the files of the round: after the academy its experts are no reviewers.
  const round = `review-${config.stageNo}-${pad2(data.round)}-`
  const done = data.db.files.filter((file) => file.startsWith(round)).length
  await ctx.ledger.event(`замечания раунда ${pad2(data.round)} собраны ` +
    `(${String(done)} файлов замечаний, открытых ${String(open.length)}), ход ` +
    `архитектору: ${remarksPath(ctx, data, config.stageNo)}`)
  return { kind: 'continue', data: await requestArchitect(ctx, data, config) }
}
// The stage takes the next step of the cycle from step decided in the same handler.
async function decided (
  ctx: StageContext, data: ReviewData, outcome: string, stageNo: string
): Promise<StageStep> {
  await ctx.ledger.event(`этап ${stageNo}: решения раунда ${pad2(data.round)} ` +
    `применены, ${outcome}`)
  return { kind: 'continue', data: { ...data, step: 'decided' } }
}
async function rejected<D extends ReviewData> (
  ctx: StageContext, data: D, problems: string[], config: ReviewConfig<D>
): Promise<StageStep> {
  const state = data.architect
  const count = state.rejected + 1
  await ctx.ledger.event(`этап ${config.stageNo}: ответ архитектора не прошёл проверку ` +
    `(${String(count)} подряд): ${problems.join('; ')}`)
  if (count > MAX_RETURNS) {
    await ctx.prompt('Ответ архитектора не прошёл проверку', 'architect:rejected')
    const held = { ...state, rejected: count, problems }
    return { kind: 'continue', data: { ...data, step: 'rejected', architect: held } }
  }
  const event = `Ответ не прошёл проверку регламента: ${problems.join('; ')}. ` +
    'Решения этого ответа не применены: исправить и ответить заново.'
  const next = {
    ...data,
    architect: { ...state, rejected: count, problems, events: [event, ...state.events] }
  }
  return { kind: 'continue', data: await requestArchitect(ctx, next, config) }
}
async function requestProblems (path: string, expected: string): Promise<string[]> {
  if (path !== expected) return [`request_path ${path}: ожидался ${expected}`]
  if (!await isFile(path)) return [`нет файла поручения прогона ${path}`]
  const text = await readFile(path, 'utf8')
  return text.trim() === '' ? [`файл поручения прогона ${path} пуст`] : []
}
// A new version takes the next number.
export async function specNextProblems (
  ctx: StageContext, data: SpecReviewData, next: RemarksAction
): Promise<string[]> {
  if (next.action === 'run') {
    const paths = specTurnPaths(ctx, data, data.architect.turn)
    return await requestProblems(next.request_path ?? '', paths.run)
  }
  if (next.action !== 'spec') return []
  const expected = nextSpecPath(ctx.state.runDir, data.spec.path)
  return await specProblems(next.spec_path ?? '', next.sha256 ?? '', expected)
}
async function actionProblems<D extends ReviewData> (
  ctx: StageContext, data: D, next: RemarksAction, paths: ReviewPaths, fix: boolean,
  config: ReviewConfig<D>
): Promise<string[]> {
  if (next.action === 'none' && fix) {
    const wanted = config.final === 'spec' ? 'новая версия спеки' : 'спека исправлений'
    return ['next = none, а принятые замечания ждут исправления: нужна ' +
      `${wanted}, next = ${config.final}`]
  }
  if (next.action === 'inspect' || next.action === 'precedents') {
    return await inquiryProblems(next.inquiry_path ?? '', paths.inquiry)
  }
  return await config.problems(ctx, data, next)
}
// The reviewed version stays as it was whatever the answer, so neither a new version
// nor a final none passes one edited in place.
export async function keptProblems (
  ctx: StageContext, data: SpecReviewData
): Promise<string[]> {
  const before = await isFile(data.spec.path)
    ? await sha256Of(data.spec.path)
    : 'нет файла'
  if (before === data.spec.sha256) return []
  const expected = nextSpecPath(ctx.state.runDir, data.spec.path)
  return [`прежняя версия ${data.spec.path} изменена: SHA256 ${before}, принят ` +
    `${data.spec.sha256}; её не переписывать, исправления – только в ${expected}`]
}
// Why a final answer may not end the turns yet, as on stage 1.
function holds (state: ArchitectState): string[] {
  const reasons: string[] = []
  if (state.events.length > 0) reasons.push('пока он писался, пришли события выше')
  if (state.open.length > 0) {
    reasons.push(`нет ответов на вопросы ${state.open.join(', ')}`)
  }
  return reasons
}
async function accepted (
  ctx: StageContext, data: SpecReviewData, path: string, sha256: string, changes: string
): Promise<StageStep> {
  const runDir = ctx.state.runDir
  await ctx.ledger.event(`версия спеки: ${path} ${sha256}`)
  const base = {
    spec_set: await specSet(path),
    inputs: await reviewInputs(runDir, ctx.state.task.planPath)
  }
  return await decided(ctx, { ...data, spec: { path, sha256 }, base },
    `версия ${basename(path)} принята, изменения – ${changes}`, STAGE_NO)
}
// Both diffs come before anything applies, so a set they cannot be built of goes back.
export async function takeSpec (
  ctx: StageContext, data: SpecReviewData, next: RemarksAction
): Promise<
  { problem: string } | { apply: (applied: SpecReviewData) => Promise<StageStep> }> {
  const expected = nextSpecPath(ctx.state.runDir, data.spec.path)
  const problem = await replaceDiff(ctx, expected)
  if (problem !== undefined) return { problem }
  const built = await changesDiff(ctx.state.runDir, data.spec.path, expected)
  if ('problem' in built) return { problem: built.problem }
  return {
    apply: async (applied) =>
      await accepted(ctx, applied, expected, next.sha256 ?? '', built.out)
  }
}
// The reviewers of the round take run.
export async function startSpecRun (
  ctx: StageContext, data: SpecReviewData, action: RemarksAction, paths: ReviewPaths
): Promise<{ data: SpecReviewData, step: ResearchStep } | undefined> {
  if (action.action !== 'run') return undefined
  const request = action.request_path ?? ''
  const runs = data.architect.runs
  const step = await startRun(ctx, {
    request,
    facts: paths.facts,
    attempt: runs.filter((item) => item === request).length + 1,
    specSet: data.base.spec_set,
    reviewers: data.reviewers.filter((item) => item.state === 'done')
  })
  const architect = { ...data.architect, runs: [...runs, request] }
  return { data: { ...data, architect }, step }
}
function handlerOf<D extends ReviewData> (
  action: ActionKind, config: ReviewConfig<D>
): Pick<ResearchHandler, 'onAnswer' | 'onFailure'> | undefined {
  return config.handlers[action] ?? RESEARCH[action as ResearchAction]
}
async function researched<D extends ReviewData> (
  ctx: StageContext, data: D, action: ActionKind, step: ResearchStep,
  config: ReviewConfig<D>
): Promise<StageStep> {
  const state = data.architect
  if (step.kind === 'working') {
    const architect = { ...state, research: { action, data: step.data } }
    return { kind: 'continue', data: { ...data, step: 'research', architect } }
  }
  if (step.kind === 'stalled') {
    const who = action === 'run' ? 'все ревьюеры прогона' : 'все скауты'
    await ctx.prompt(`Действие ${action} архитектора: ${who} отказали`,
      'architect:stalled')
    const held = {
      ...state, research: undefined, stalled: step.reason, stalledFacts: step.facts
    }
    return { kind: 'continue', data: { ...data, step: 'stalled', architect: held } }
  }
  // An undefined field is dropped when the state is saved.
  const next = {
    ...data,
    architect: {
      ...state,
      research: undefined,
      blocked: undefined,
      summary: step.facts,
      events: [step.event, ...state.events]
    }
  }
  return { kind: 'continue', data: await requestArchitect(ctx, next, config) }
}
// Scouts take inspect and precedents by the handlers of stage 1, the stage starts the
// actions of its own; a missing handler asks the human, as on stage 1.
async function startAction<D extends ReviewData> (
  ctx: StageContext, data: D, action: RemarksAction, config: ReviewConfig<D>
): Promise<StageStep> {
  const kind = action.action as ActionKind
  const blocked = { ...data, architect: { ...data.architect, blocked: action } }
  const paths = config.paths(ctx, data, data.architect.turn)
  const own = await config.start(ctx, blocked, action, paths)
  if (own !== undefined) return await researched(ctx, own.data, kind, own.step, config)
  const handler = RESEARCH[kind as ResearchAction]
  if (handler === undefined) {
    await ctx.ledger.event(`этап ${config.stageNo}: действие ${kind} архитектора не ` +
      'подключено – форма человеку')
    await ctx.prompt(`Действие ${kind} архитектора не подключено`, 'architect:missing')
    return { kind: 'continue', data: { ...blocked, step: 'missing' } }
  }
  const step = await handler.start(
    ctx, { ...action, action: kind as ResearchAction }, paths)
  return await researched(ctx, blocked, kind, step, config)
}
// Nothing of an answer applies until all of it passes: the decisions, the summary of
// the latest research, the files of the next action and the questions.
export async function architectAnswer<D extends ReviewData> (
  ctx: StageContext, data: D, answer: AgentAnswer, config: ReviewConfig<D>
): Promise<StageStep> {
  if (data.step !== 'architect') {
    await ctx.ledger.event(`этап ${config.stageNo}: ответ ${answer.agentKey} вне хода ` +
      'архитектора – пропущен')
    return { kind: 'continue', data }
  }
  const { decisions, next } = answer.value as RemarksAnswer
  const state = data.architect
  const paths = config.paths(ctx, data, state.turn)
  const final = next.action === config.final || next.action === 'none'
  const source = `architect-${config.stageNo}-${pad2(state.turn)}`
  const problems = [
    ...await summaryProblems(state.summary),
    ...await config.kept?.(ctx, data) ?? [],
    ...decisionProblems(data.db, decisions, final),
    ...causeProblems(data.db, decisions, source)
  ]
  const change = recordDecisions(data.db, decisions, source)
  // A problem both checks find, as an unknown id, goes back once.
  problems.push(...change.problems.filter((problem) => !problems.includes(problem)))
  const fix = needsFix(change.db, decisions)
  problems.push(...await actionProblems(ctx, data, next, paths, fix, config))
  const asked = next.action === 'ask' || next.questions_path !== undefined
  const check = asked
    ? await readQuestions(next.questions_path ?? '', paths.questions)
    : undefined
  if (check?.ok === false) problems.push(...check.problems)
  if (problems.length > 0) return await rejected(ctx, data, problems, config)
  const reasons = final ? holds(state) : []
  if (reasons.length > 0) {
    await ctx.ledger.event(`этап ${config.stageNo}: ответ архитектора не принят – ` +
      reasons.join('; '))
    const note = `Ответ не принят: ${reasons.join('; ')}. Решения этого ответа не ` +
      'применены: учесть и ответить заново.'
    const held = {
      ...data,
      architect: {
        ...state,
        summary: undefined,
        rejected: 0,
        problems: undefined,
        events: [...state.events, note]
      }
    }
    // Only open questions: the turn comes with their answers.
    if (state.events.length === 0) {
      return { kind: 'continue', data: { ...held, step: 'waiting' } }
    }
    return { kind: 'continue', data: await requestArchitect(ctx, held, config) }
  }
  const taken = next.action === config.final
    ? await config.take(ctx, data, next)
    : undefined
  if (taken !== undefined && 'problem' in taken) {
    return await rejected(ctx, data, [taken.problem], config)
  }
  for (const note of change.notes) await ctx.ledger.event(note)
  await writeRemarkFiles(ctx.state.runDir, change.db)
  const open = [...state.open]
  if (check?.ok === true) {
    const tag = `ask-${config.stageNo}-${pad2(state.turn)}`
    await ctx.ask(`Вопросы архитектора (${basename(paths.questions)})`, check.questions,
      tag)
    open.push(tag)
  }
  const counted = check?.ok === true
    ? await recount(ctx, config.stageNo, data, 'reset')
    : data
  const applied: D = {
    ...counted,
    db: change.db,
    architect: { ...state, summary: undefined, rejected: 0, problems: undefined, open }
  }
  if (taken !== undefined) return await taken.apply(applied)
  if (next.action === 'none') {
    const nothing = config.final === 'spec'
      ? 'новой версии спеки нет'
      : 'спеки исправлений нет'
    return await decided(ctx, applied, nothing, config.stageNo)
  }
  if (next.action !== 'ask') return await startAction(ctx, applied, next, config)
  // Answers that came during the turn go at once, not after the new questions.
  if (state.events.length === 0) {
    return { kind: 'continue', data: { ...applied, step: 'waiting' } }
  }
  return { kind: 'continue', data: await requestArchitect(ctx, applied, config) }
}
export async function researchAnswer<D extends ReviewData> (
  ctx: StageContext, data: D, answer: AgentAnswer, config: ReviewConfig<D>
): Promise<StageStep> {
  const research = data.architect.research
  const handler = research === undefined
    ? undefined
    : handlerOf(research.action, config)
  if (research === undefined || handler === undefined) {
    await ctx.ledger.event(`этап ${config.stageNo}: ответ ${answer.agentKey} вне ` +
      'исследования – пропущен')
    return { kind: 'continue', data }
  }
  const step = await handler.onAnswer(ctx, research.data, answer)
  return await researched(ctx, data, research.action, step, config)
}
// Undefined pauses the run, as onFailure of a stage.
export async function researchFailure<D extends ReviewData> (
  ctx: StageContext, data: D, failure: AgentFailure, config: ReviewConfig<D>
): Promise<StageStep | undefined> {
  const research = data.architect.research
  const handler = research === undefined
    ? undefined
    : handlerOf(research.action, config)
  if (research === undefined || handler?.onFailure === undefined) return undefined
  const step = await handler.onFailure(ctx, research.data, failure)
  if (step === undefined) return undefined
  return await researched(ctx, data, research.action, step, config)
}
// An event for the next turn: at once when the architect idles waiting for answers,
// otherwise with the turn that comes anyway, so the architect never has two turns out.
export async function humanAnswered<D extends ReviewData> (
  ctx: StageContext, data: D, tag: string, answers: Answers, config: ReviewConfig<D>
): Promise<StageStep> {
  const state = data.architect
  const none = Object.keys(answers).length === 0
    ? '; ни на один вопрос раунда ответа нет'
    : ''
  const event = `Пришли ответы пользователя на вопросы ${tag}.md – они записаны в ` +
    `decisions.md${none}.`
  const architect = {
    ...state,
    open: state.open.filter((item) => item !== tag),
    events: [...state.events, event]
  }
  const next = { ...data, architect }
  if (data.step !== 'waiting') return { kind: 'continue', data: next }
  return { kind: 'continue', data: await requestArchitect(ctx, next, config) }
}
export async function architectForm (
  ctx: FormContext, data: ReviewData, tag: string
): Promise<unknown> {
  const ui = ctx.ui
  const state = data.architect
  if (ui === undefined || !ui.hasUI) return undefined
  if (tag === 'architect:stalled' && data.step === 'stalled') {
    const run = state.blocked?.action === 'run'
    const without = run ? WITHOUT_RUN : WITHOUT
    const choice = await ui.ui.select(`${run ? 'Все ревьюеры прогона' : 'Все скауты'} ` +
      `отказали: ${state.stalled ?? ''}`, [run ? RETRY_RUN : RETRY, without, LATER])
    if (choice === RETRY || choice === RETRY_RUN) return 'retry'
    return choice === without ? 'return' : undefined
  }
  if (tag === 'architect:missing' && data.step === 'missing') {
    const choice = await ui.ui.select(`Действие ${state.blocked?.action ?? '?'} ` +
      'архитектора не подключено в этой версии регламента', [RETRY, RETURN, LATER])
    if (choice === RETRY) return 'retry'
    return choice === RETURN ? 'return' : undefined
  }
  if (tag !== 'architect:rejected' || data.step !== 'rejected') return undefined
  const choice = await ui.ui.select(`Ответ архитектора ${String(state.rejected)} раза ` +
    `подряд не прошёл проверку: ${(state.problems ?? []).join('; ')}`, [AGAIN, LATER])
  if (choice !== AGAIN) return undefined
  const comment = await ui.ui.input('Комментарий архитектору', 'можно оставить пустым')
  return { comment: comment?.trim() ?? '' }
}
export async function architectFormAnswer<D extends ReviewData> (
  ctx: StageContext, data: D, tag: string, value: unknown, config: ReviewConfig<D>
): Promise<StageStep> {
  const state = data.architect
  const blocked = state.blocked
  if (tag === 'architect:stalled' && data.step === 'stalled' && blocked !== undefined) {
    const fresh = {
      ...data, architect: { ...state, stalled: undefined, stalledFacts: undefined }
    }
    // The same request again: its scouts keep what they found in their sessions.
    if (value === 'retry') {
      const again = { ...blocked, new_topic: undefined }
      return await startAction(ctx, fresh, again, config)
    }
    // Going on without the missing reports still hands over the ones on disk.
    const { text, facts } = await goneOn(state.stalledFacts)
    const who = blocked.action === 'run' ? 'Все ревьюеры прогона' : 'Все скауты'
    const event = `${who} отказали: ${state.stalled ?? ''}. ${text}`
    const architect = {
      ...fresh.architect,
      blocked: undefined,
      summary: facts,
      events: [...state.events, event]
    }
    const next = { ...fresh, architect }
    return { kind: 'continue', data: await requestArchitect(ctx, next, config) }
  }
  if (tag === 'architect:missing' && data.step === 'missing' && blocked !== undefined) {
    if (value === 'retry') return await startAction(ctx, data, blocked, config)
    const event = `Действие ${blocked.action} не подключено в этой версии ` +
      'регламента: продолжить без него.'
    const architect = { ...state, blocked: undefined, events: [...state.events, event] }
    const next = { ...data, architect }
    return { kind: 'continue', data: await requestArchitect(ctx, next, config) }
  }
  if (tag === 'architect:rejected' && data.step === 'rejected') {
    const comment = (value as { comment: string }).comment
    const told = comment === '' ? '' : ` Комментарий пользователя: ${comment}`
    const event = 'Ответ не прошёл проверку регламента: ' +
      `${(state.problems ?? []).join('; ')}.${told}`
    const architect = {
      ...state, problems: undefined, rejected: 0, events: [event, ...state.events]
    }
    const next = { ...data, architect }
    return { kind: 'continue', data: await requestArchitect(ctx, next, config) }
  }
  return { kind: 'continue', data }
}
