// cspell:ignore доработчик доработчика доработчику доработки спека спеки спекой спеку
// cspell:ignore спеке ревьюеры
import { mkdir } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { pad2 } from '../../core/fs.ts'
import { modelArgument } from '../../core/models.ts'
import type { Answers, Question } from '../../core/questions.ts'
import type {
  AgentAnswer, AgentFailure, AmendAction, AmendContext, FormContext, StageContext,
  StageStep
} from '../../core/stage.ts'
import { isDirectory, pathExists } from '../../paths.ts'
import { manifest } from '../../spec-files.ts'
import {
  consultProblems, fixSpecProblems, inquiryProblems, readQuestions, summaryProblems
} from '../architect-checks.ts'
import {
  RESEARCH, type ArchitectAction, type FactsSummary, type ResearchAction,
  type ResearchStep, type TurnPaths
} from '../inspection/research.ts'
import { goneOn } from '../inspection/scouts.ts'
import { ROUND_LIMIT } from '../spec-review/cycle.ts'
import { allowed } from '../spec-review/limits.ts'
import {
  executorModels, failedSnapshot, finishExecutor, isFixer, launch, replacedPreface,
  requestExecutor, returnPreface, stemPaths, stemSet, type ExecutionData,
  type ExecutorRun, type FixSpec
} from './executor.ts'
import { startFinal } from './final.ts'
export const ARCHITECT = 'execution:architect'
export const FIXER_PURPOSE = 'execution:fixer'
const STAGE_NO = '3'
// The option values allowed() of spec-review/limits.ts reads; that file is of stage 2.
const MORE = 'more'
const STOP = 'stop'
// Refused answers of the architect in a row before the human decides, as on stage 1.
const MAX_REFUSED = 3
const MISSING = 'check:missing'
const STALLED = 'check:stalled'
const REFUSED = 'check:refused'
const STOPPED = 'check:stopped'
const REPEAT = 'Повторить'
const WITHOUT_ACTION = 'Вернуть архитектору без этого действия'
const WITHOUT_REPORTS = 'Вернуть архитектору без отчётов'
const ONCE_MORE = 'Вернуть архитектору ещё раз'
const POSTPONE = 'Отложить'
const WORKER_IDLE = 'Агент стоит – передать архитектору'
// The value of a form of an earlier turn or of a step an amendment has moved on: it
// closes with no effect.
const STALE = 'stale'
const FORM_STEPS: Record<string, string> = {
  [MISSING]: 'missing', [STALLED]: 'stalled', [REFUSED]: 'refused', [STOPPED]: 'stopping'
}
// The check by the architect and the cycle of fixes after a report passed.
export interface CheckState {
  // The latest architect turn of the stage, the number in the names of its files.
  turn: number
  // Events for the next turn of the architect.
  events: string[]
  research?: { action: ResearchAction, data: unknown }
  // The reports of the latest research that the next answer sums up.
  summary?: FactsSummary
  // The action the form of step missing or stalled is about.
  blocked?: ArchitectAction
  stalled?: string
  stalledFacts?: FactsSummary
  // A turn waits behind an amendment in the queue until the answer to it.
  held?: boolean
  refused: number
  problems?: string[]
  // Tags of the question rounds the human has not answered yet.
  open: string[]
  // Specs of fixes taken so far: the next one is fix-spec-<fixes + 1>.md.
  fixes: number
  fixerRuns: number
  // The index of the model of the fixer run in the list of its complexity.
  model: number
  // Launches by fix or return; the human allows more past the limit.
  rounds: number
  limit: number
  asked?: string
  pending?: Order
  // Specs of fixes of amendments, in order, that wait for the next turn of the architect.
  queued?: FixSpec[]
}
type Order = { kind: 'fix', fix: FixSpec } | { kind: 'return', feedback: string }
interface CheckAnswer extends Partial<Omit<ArchitectAction, 'action'>> {
  result?: 'accept' | 'fix' | 'return'
  action?: 'inspect' | 'precedents' | 'ask' | 'consult'
  fix_spec_path?: string
  complexity?: 'simple' | 'complex'
  feedback?: string
  valve?: string
}
function checkOf (data: ExecutionData): CheckState {
  return data.check ?? {
    turn: 0,
    events: [],
    refused: 0,
    open: [],
    fixes: 0,
    fixerRuns: 0,
    model: 0,
    rounds: 0,
    limit: ROUND_LIMIT
  }
}
export function withCheck (
  data: ExecutionData, patch: Partial<CheckState>
): ExecutionData {
  return { ...data, check: { ...checkOf(data), ...patch } }
}
function go (data: ExecutionData, step?: ExecutionData['step']): StageStep {
  return { kind: 'continue', data: step === undefined ? data : { ...data, step } }
}
function architectModel (ctx: StageContext): string {
  const choice = ctx.state.setup?.models.architect[0]
  if (choice === undefined) throw new Error('the setup of the run names no architect')
  return modelArgument(choice)
}
function fixerModels (ctx: StageContext, complexity: FixSpec['complexity']): string[] {
  const models = ctx.state.setup?.models
  const list = complexity === 'simple' ? models?.fixer_simple : models?.fixer_complex
  return (list ?? []).map(modelArgument)
}
export function fixPath (ctx: StageContext, n: number): string {
  return join(ctx.state.runDir, `fix-spec-${pad2(n)}.md`)
}
// The files of one turn carry the stage number, so they never meet those of stages 1–2.
function turnPaths (ctx: StageContext, data: ExecutionData, turn: number): TurnPaths {
  const file = (name: string): string =>
    join(ctx.state.runDir, `${name}-${STAGE_NO}-${pad2(turn)}.md`)
  return {
    stageNo: STAGE_NO,
    turn,
    spec: data.spec.path,
    inquiry: file('inquiry'),
    questions: file('ask'),
    consult: file('consult'),
    facts: file('facts')
  }
}
function runName (run: ExecutorRun): string {
  return isFixer(run) ? `доработчик ${run.n}` : `исполнитель ${run.n}`
}
export function runText (data: ExecutionData): string {
  const run = data.run
  const who = run.fix !== undefined && isFixer(run)
    ? `${runName(run)} (${run.fix.complexity ?? ''}, ${basename(run.fix.path)})`
    : runName(run)
  const status = run.stopped === true
    ? 'остановлен поправкой, ответа нет'
    : `статус ${run.answer?.status ?? '?'}`
  const full = run.fullCheck === undefined
    ? 'полной проверки на итоговом снимке нет'
    : `полная проверка на итоговом снимке – \`${run.fullCheck}\``
  return `${who}, модель ${run.model}, ${status}, ${full}`
}
// The agent of the role and model was stopped by an amendment: a launch the architect
// decided on goes on in its session.
function stopped (ctx: StageContext, role: string, model: string): boolean {
  return ctx.state.agents[`${role}/${model}`]?.retired === true
}
// A replacement model of the fixer starts over, whatever its session did before.
function session (
  ctx: StageContext, model: string, fresh: boolean
): { fresh?: true, revive?: true } {
  if (fresh) return { fresh: true }
  return stopped(ctx, 'fixer', model) ? { revive: true } : {}
}
// The tag of a form carries the turn, so an answer to a form of an earlier turn never
// applies to a later one.
function formTag (kind: string, data: ExecutionData): string {
  return `${kind}-${STAGE_NO}-${pad2(checkOf(data).turn)}`
}
function workerKey (run: ExecutorRun): string {
  return `${isFixer(run) ? 'fixer' : 'executor'}/${run.model}`
}
async function specOfFixes (run: ExecutorRun): Promise<string> {
  if (run.fix === undefined) return ''
  return await stemSet(run.fix.path.replace(/\.md$/, ''))
}
// The spec set the latest run worked by.
async function runSpecSet (data: ExecutionData): Promise<string> {
  return data.run.fix === undefined
    ? await stemSet(data.spec.path.replace(/\.md$/, ''))
    : await specOfFixes(data.run)
}
// What a consultation on the check is about: the approved spec set and the latest run
// with its spec of fixes.
async function checkSubject (data: ExecutionData): Promise<string[]> {
  const { diff, reportPath, logsDir } = data.run
  const approved = await stemPaths(data.spec.path.replace(/\.md$/, ''))
  const fixes = data.run.fix === undefined
    ? []
    : await stemPaths(data.run.fix.path.replace(/\.md$/, ''))
  return [...approved, ...fixes, ...(diff === undefined ? [] : [diff]), reportPath,
    logsDir]
}
async function requestFixer (
  ctx: StageContext, data: ExecutionData, preface?: string, fresh = false
): Promise<void> {
  const run = data.run
  const fix = run.fix
  if (fix === undefined) throw new Error(`the run ${run.n} is no fixer run`)
  if (!await pathExists(run.logsDir)) await mkdir(run.logsDir, { recursive: true })
  await ctx.request({
    role: 'fixer',
    model: run.model,
    template: { stage: 'execution', name: 'fixer-fix' },
    data: {
      fix_spec_set: await specOfFixes(run),
      feedback: fix.feedback,
      report_path: run.reportPath,
      logs_dir: run.logsDir
    },
    purpose: FIXER_PURPOSE,
    ...session(ctx, run.model, fresh),
    ...(preface === undefined ? {} : { preface })
  })
  await ctx.ledger.event(preface === undefined
    ? `запуск доработчика ${run.n} (${fix.complexity ?? ''}): ${run.model}, ` +
      basename(fix.path)
    : `возврат доработчику ${run.n}: ${run.model}`)
}
// The same session of the run gets its assignment again, with what to fix in front.
export async function requestWorker (
  ctx: StageContext, data: ExecutionData, preface?: string
): Promise<void> {
  if (isFixer(data.run)) {
    await requestFixer(ctx, data, preface)
  } else {
    await requestExecutor(ctx, data, preface, stopped(ctx, 'executor', data.run.model))
  }
}
// A new fixer run: the next number of the report and logs, the attachments of the spec
// of fixes as they are now for the check after the run.
async function startFixer (
  ctx: StageContext, data: ExecutionData, fix: FixSpec, index: number, fresh = false,
  returned?: string
): Promise<StageStep> {
  const state = checkOf(data)
  const models = fixerModels(ctx, fix.complexity)
  const runs = state.fixerRuns + 1
  const n = pad2(runs)
  const files = fix.path.replace(/\.md$/, '-files')
  const run: ExecutorRun = {
    n,
    model: models[index],
    reportPath: join(ctx.state.runDir, `report-fixer-${n}.md`),
    logsDir: join(ctx.state.runDir, `logs-fixer-${n}`),
    fix,
    manifest: await isDirectory(files) ? await manifest(files) : '',
    ...(returned === undefined ? {} : { returned })
  }
  const next: ExecutionData = {
    ...withCheck(data, { fixerRuns: runs, model: index }), step: 'executor', run
  }
  await requestFixer(ctx, next, replacedPreface(run), fresh)
  return go(next)
}
// The spec of fixes of the final review goes to the executor model that worked last, in
// its session; the cycle of fixes counts anew for it.
export async function startExecutorFix (
  ctx: StageContext, data: ExecutionData, fix: FixSpec
): Promise<StageStep> {
  const runs = data.executorRuns + 1
  const files = fix.path.replace(/\.md$/, '-files')
  const run: ExecutorRun = {
    ...launch(ctx, runs, executorModels(ctx)[data.model]),
    fix,
    executor: true,
    manifest: await isDirectory(files) ? await manifest(files) : ''
  }
  const restarted = withCheck(data, {
    rounds: 0,
    limit: ROUND_LIMIT,
    refused: 0,
    problems: undefined,
    asked: undefined,
    pending: undefined,
    blocked: undefined,
    stalled: undefined,
    stalledFacts: undefined
  })
  const next: ExecutionData = {
    ...restarted, executorRuns: runs, step: 'executor', run, approved: undefined
  }
  // A stop may still be under way, the session not yet marked as stopped: revive always,
  // which changes nothing for a working one.
  await requestExecutor(ctx, next, undefined, true)
  return go(next)
}
// The core gave up on the fixer: the next model of the same complexity takes the spec
// of fixes in its own session; the end of the list pauses the run.
export async function replaceFixer (
  ctx: StageContext, data: ExecutionData, failure: AgentFailure
): Promise<StageStep | undefined> {
  const fix = data.run.fix
  if (fix === undefined || !isFixer(data.run)) return undefined
  const failed = `доработчик ${data.run.model} отказал: ${failure.reason}`
  const snapshot = await failedSnapshot(ctx, data, failed, failure.reason)
  if (snapshot === undefined) return undefined
  const models = fixerModels(ctx, fix.complexity)
  const next = checkOf(data).model + 1
  if (next >= models.length) {
    await ctx.ledger.event(`${failed}; резервных моделей нет`)
    return undefined
  }
  await ctx.ledger.event(`${failed}; его заменяет ${models[next]}`)
  return await startFixer(ctx, data, fix, next, true, data.run.returned)
}
// Every turn names the latest run, its bundles and the paths of the turn; the events of
// the stage come in front of the assignment.
async function requestCheck (
  ctx: StageContext, data: ExecutionData
): Promise<ExecutionData> {
  const state = checkOf(data)
  // An amendment in the queue goes to the architect first: it may decide the same.
  if (ctx.state.amends.length > 0) {
    await ctx.ledger.event('проверка архитектором ждёт ответа на поправку')
    return { ...withCheck(data, { held: true }), step: 'architect' }
  }
  const run = data.run
  const turn = state.turn + 1
  const paths = turnPaths(ctx, data, turn)
  const preface = state.events.length === 0
    ? undefined
    : `События регламента:\n- ${state.events.join('\n- ')}\n\nЗадание ниже повторено ` +
      'полностью.'
  await ctx.request({
    role: 'architect',
    model: architectModel(ctx),
    template: { stage: 'execution', name: 'architect-check' },
    data: {
      run: runText(data),
      report_path: run.reportPath,
      logs_dir: run.logsDir,
      diff_path: run.diff ?? '',
      round_diff: run.round === undefined
        ? 'нет: прежних запусков, сдвинувших дерево, не было'
        : `\`${run.round}\``,
      spec_set: await runSpecSet(data),
      fix_spec_path: fixPath(ctx, state.fixes + 1),
      inquiry_path: paths.inquiry,
      questions_path: paths.questions,
      consult_path: paths.consult
    },
    purpose: ARCHITECT,
    ...(preface === undefined ? {} : { preface })
  })
  await ctx.ledger.event(`запрос архитектору на проверку: ${runName(run)}, ход ` +
    `${STAGE_NO}-${pad2(turn)}`)
  // The architect sees this run, so the next round bundle starts from its snapshot.
  const checked = withCheck(data, { turn, events: [], held: undefined })
  return {
    ...checked,
    step: 'architect',
    last: run.snapshot ?? data.last,
    run: { ...run, returned: undefined }
  }
}
// Every next turn of the architect, after a report or within the turns: specs of fixes
// of amendments go to the fixer first, one by one, instead of the check.
export async function checkNext (
  ctx: StageContext, data: ExecutionData
): Promise<StageStep> {
  const [first, ...rest] = checkOf(data).queued ?? []
  // The decision of the architect on a run the stop left comes before the queue, and
  // every turn up to it says the regulation did not compare the report.
  if (data.run.stopped === true) {
    const events = [...checkOf(data).events, stoppedEvent(data)]
    return go(await requestCheck(ctx, withCheck(data, { events })))
  }
  if (first === undefined) return go(await requestCheck(ctx, data))
  await ctx.ledger.event(`спека исправлений по поправке ${basename(first.path)} идёт ` +
    'доработчику вместо проверки архитектором')
  return await startFixer(ctx, withCheck(data, { queued: rest }), first, 0)
}
async function accepted (ctx: StageContext, raw: ExecutionData): Promise<StageStep> {
  // The accept is the decision on a run the stop left.
  const data: ExecutionData = { ...raw, run: { ...raw.run, stopped: undefined } }
  // Specs of fixes of amendments the human gave are done before the work is accepted.
  if ((checkOf(data).queued ?? []).length > 0) {
    await ctx.ledger.event(`архитектор принял работу: ${runName(data.run)}, но в ` +
      'очереди спеки исправлений по поправкам – они идут доработчику')
    return await checkNext(ctx, data)
  }
  await ctx.ledger.event(`работа принята архитектором: ${runName(data.run)}, снимок ` +
    (data.run.snapshot ?? data.last))
  return await startFinal(ctx, data)
}
async function refused (
  ctx: StageContext, data: ExecutionData, problems: string[]
): Promise<StageStep> {
  const state = checkOf(data)
  const count = state.refused + 1
  await ctx.ledger.event('этап 3: ответ архитектора на проверке не прошёл проверку ' +
    `регламента (${String(count)} подряд): ${problems.join('; ')}`)
  if (count > MAX_REFUSED) {
    await ctx.prompt('Ответ архитектора на проверке не прошёл проверку',
      formTag(REFUSED, data))
    return go(withCheck(data, { refused: count, problems }), 'refused')
  }
  const event = `Ответ не прошёл проверку регламента: ${problems.join('; ')}. ` +
    'Ничего из него не применено: исправить и ответить заново.'
  const events = [event, ...state.events]
  const back = withCheck(data, { refused: count, problems, events })
  return await checkNext(ctx, back)
}
async function fixProblems (
  ctx: StageContext, path: string, expected: string,
  complexity: NonNullable<FixSpec['complexity']>
): Promise<string[]> {
  const problems = await fixSpecProblems(path, expected)
  if (fixerModels(ctx, complexity).length === 0) {
    problems.push(`в настройке нет моделей fixer_${complexity}`)
  }
  return problems
}
// The fixes of the cycle are limited as the rounds of the review: past the limit the
// human decides, and the order of the architect waits for the answer.
async function ordered (
  ctx: StageContext, data: ExecutionData, order: Order
): Promise<StageStep> {
  const state = checkOf(data)
  if (state.rounds < state.limit) return await carried(ctx, data, order)
  const tag = `limit-${STAGE_NO}-${pad2(state.turn)}`
  const next = order.kind === 'fix'
    ? `спека исправлений ${basename(order.fix.path)} доработчику`
    : `возврат работы: ${order.feedback}`
  const question: Question = {
    id: 'limit',
    question: `Цикл доработки этапа 3 прошёл ${String(state.rounds)} раундов, а ` +
      'архитектор работу не принял. Продолжать?',
    detail: `Следующий шаг архитектора: ${next}. Свой ответ – только число раундов, ` +
      'другой текст – не продолжать.',
    options: [
      { value: MORE, label: `Продолжить доработку – ещё ${String(ROUND_LIMIT)} раунда` },
      { value: STOP, label: 'Остановить: цикл доработки ждёт' }
    ]
  }
  await ctx.ledger.event(`этап 3: лимит ${String(state.limit)} раундов цикла ` +
    `доработки – вопрос человеку; следующий шаг: ${next}`)
  await ctx.ask(`Лимит раундов цикла доработки, этап ${STAGE_NO}`, [question], tag)
  return go(withCheck(data, { asked: tag, pending: order }), 'limit')
}
async function carried (
  ctx: StageContext, data: ExecutionData, order: Order
): Promise<StageStep> {
  const state = checkOf(data)
  const counted = withCheck(data, { rounds: state.rounds + 1, pending: undefined })
  if (order.kind === 'fix') return await startFixer(ctx, counted, order.fix, 0)
  // The full check of the run checked before holds no more for the work sent back.
  const run = {
    ...data.run,
    returns: 0,
    problems: undefined,
    stopped: undefined,
    fullCheck: undefined,
    returned: order.feedback
  }
  const back: ExecutionData = { ...counted, step: 'executor', run }
  await ctx.ledger.event(`архитектор вернул работу: ${runName(run)} – ${order.feedback}`)
  await requestWorker(ctx, back, returnPreface(run, order.feedback))
  return go(back)
}
async function researched (
  ctx: StageContext, data: ExecutionData, action: ResearchAction, step: ResearchStep
): Promise<StageStep> {
  const state = checkOf(data)
  if (step.kind === 'working') {
    const research = { action, data: step.data }
    return go(withCheck(data, { research }), 'research')
  }
  if (step.kind === 'stalled') {
    await ctx.prompt(`Действие ${action} архитектора на проверке: все скауты отказали`,
      formTag(STALLED, data))
    const held = withCheck(data, {
      research: undefined, stalled: step.reason, stalledFacts: step.facts
    })
    return go(held, 'stalled')
  }
  const next = withCheck(data, {
    research: undefined,
    blocked: undefined,
    summary: step.facts,
    events: [step.event, ...state.events]
  })
  return await checkNext(ctx, next)
}
// The handlers of stage 1 take the actions; a missing handler asks the human, as there.
async function startAction (
  ctx: StageContext, data: ExecutionData, action: ArchitectAction
): Promise<StageStep> {
  const kind = action.action as ResearchAction
  const blocked = withCheck(data, { blocked: action })
  const handler = RESEARCH[kind]
  if (handler === undefined) {
    await ctx.ledger.event(`этап 3: действие ${kind} архитектора не подключено – форма ` +
      'человеку')
    await ctx.prompt(`Действие ${kind} архитектора не подключено`,
      formTag(MISSING, data))
    return go(blocked, 'missing')
  }
  const paths = {
    ...turnPaths(ctx, data, checkOf(data).turn), subject: await checkSubject(data)
  }
  return await researched(ctx, blocked, kind, await handler.start(ctx, action, paths))
}
// Why a result may not end the turns yet: events came during the turn or questions of
// the architect are still open.
function holds (state: CheckState): string[] {
  const late = state.events.length > 0 ? ['пока он писался, пришли события выше'] : []
  const unanswered = state.open.length === 0
    ? []
    : [`нет ответов на вопросы ${state.open.join(', ')}`]
  return [...late, ...unanswered]
}
// Nothing of an answer applies until all of it passes: the summary of the latest
// research, the spec of fixes and its fixer, the files of the action and the questions.
export async function checkAnswer (
  ctx: StageContext, data: ExecutionData, answer: AgentAnswer
): Promise<StageStep> {
  const state = checkOf(data)
  if (data.step !== 'architect' || state.held === true) {
    await ctx.ledger.event(`этап 3: ответ ${answer.agentKey} вне хода проверки – ` +
      'пропущен')
    return go(data)
  }
  const value = answer.value as CheckAnswer
  const paths = turnPaths(ctx, data, state.turn)
  const problems = await summaryProblems(state.summary)
  const expected = fixPath(ctx, state.fixes + 1)
  if (value.result === 'fix') {
    problems.push(...await fixProblems(ctx, value.fix_spec_path ?? '', expected,
      value.complexity ?? 'complex'))
  }
  if (value.action === 'inspect' || value.action === 'precedents') {
    problems.push(...await inquiryProblems(value.inquiry_path ?? '', paths.inquiry))
  }
  if (value.action === 'consult') {
    problems.push(...await consultProblems(value.question_path ?? '', paths.consult))
  }
  const asked = value.action === 'ask' || value.questions_path !== undefined
  const questions = asked
    ? await readQuestions(value.questions_path ?? '', paths.questions)
    : undefined
  if (questions?.ok === false) problems.push(...questions.problems)
  if (problems.length > 0) return await refused(ctx, data, problems)
  const reasons = value.result === undefined ? [] : holds(state)
  if (reasons.length > 0) {
    await ctx.ledger.event(`этап 3: результат проверки не принят – ${reasons.join('; ')}`)
    const note = `Результат не принят: ${reasons.join('; ')}. Учесть и ответить заново.`
    const held = withCheck(data, {
      summary: undefined, refused: 0, problems: undefined, events: [...state.events, note]
    })
    // Only open questions: the turn comes with their answers.
    if (state.events.length === 0) return go(held, 'waiting')
    return await checkNext(ctx, held)
  }
  const open = [...state.open]
  if (questions?.ok === true) {
    const tag = `ask-${STAGE_NO}-${pad2(state.turn)}`
    const title = `Вопросы архитектора (${basename(paths.questions)})`
    await ctx.ask(title, questions.questions, tag)
    open.push(tag)
  }
  const applied = withCheck(data, {
    summary: undefined, refused: 0, problems: undefined, open
  })
  if (value.result === 'accept') return await accepted(ctx, applied)
  if (value.result === 'fix') {
    const complexity = value.complexity ?? 'complex'
    const fix: FixSpec = { path: expected, complexity, feedback: value.feedback ?? '' }
    const valve = value.valve === undefined ? '' : `, клапан – ${value.valve}`
    await ctx.ledger.event(`архитектор: спека исправлений ${basename(expected)}, ` +
      `доработчик ${complexity}${valve}`)
    const taken = withCheck(applied, { fixes: state.fixes + 1 })
    return await ordered(ctx, taken, { kind: 'fix', fix })
  }
  if (value.result === 'return') {
    return await ordered(ctx, applied, { kind: 'return', feedback: value.feedback ?? '' })
  }
  if (value.action !== 'ask') {
    const action = value.action ?? 'consult'
    return await startAction(ctx, applied, { ...value, action })
  }
  // Answers that came during the turn go at once, not after the new questions.
  if (state.events.length === 0) return go(applied, 'waiting')
  return await checkNext(ctx, applied)
}
export async function researchAnswer (
  ctx: StageContext, data: ExecutionData, answer: AgentAnswer
): Promise<StageStep> {
  const research = checkOf(data).research
  const handler = research === undefined ? undefined : RESEARCH[research.action]
  if (research === undefined || handler === undefined || data.step !== 'research') {
    await ctx.ledger.event(`этап 3: ответ ${answer.agentKey} вне исследования – ` +
      'пропущен')
    return go(data)
  }
  return await researched(ctx, data, research.action,
    await handler.onAnswer(ctx, research.data, answer))
}
// Undefined pauses the run, as onFailure of a stage.
export async function researchFailure (
  ctx: StageContext, data: ExecutionData, failure: AgentFailure
): Promise<StageStep | undefined> {
  const research = checkOf(data).research
  if (research === undefined) return undefined
  const step = await RESEARCH[research.action]?.onFailure?.(ctx, research.data, failure)
  return step === undefined
    ? undefined
    : await researched(ctx, data, research.action, step)
}
// The limit question or a round of questions of the architect: an event for the next
// turn, at once when the architect waits for the answers.
export async function checkHuman (
  ctx: StageContext, data: ExecutionData, tag: string, answers: Answers
): Promise<StageStep> {
  const state = checkOf(data)
  if (tag === state.asked) {
    const more = allowed(answers)
    if (more === 0 || state.pending === undefined) {
      await ctx.ledger.event('этап 3: продолжение цикла доработки после лимита не ' +
        'разрешено – цикл ждёт следующей поправки')
      return go(withCheck(data, { asked: undefined }))
    }
    await ctx.ledger.event(`этап 3: человек разрешил ещё ${String(more)} раундов ` +
      'доработки')
    const next = withCheck(data, { asked: undefined, limit: state.rounds + more })
    return await carried(ctx, next, state.pending)
  }
  // An amendment fix took the place of the order the limit question was about.
  if (tag.startsWith(`limit-${STAGE_NO}-`)) {
    await ctx.ledger.event(`этап 3: ответ на снятый вопрос лимита ${tag} – пропущен`)
    return go(data)
  }
  const none = Object.keys(answers).length === 0
    ? '; ни на один вопрос раунда ответа нет'
    : ''
  const event = `Пришли ответы пользователя на вопросы ${tag}.md – они записаны в ` +
    `decisions.md${none}.`
  const next = withCheck(data, {
    open: state.open.filter((item) => item !== tag), events: [...state.events, event]
  })
  if (data.step !== 'waiting') return go(next)
  return await checkNext(ctx, next)
}
export async function checkForm (
  ctx: FormContext, data: ExecutionData, tag: string
): Promise<unknown> {
  const ui = ctx.ui
  const state = checkOf(data)
  const action = state.blocked?.action ?? '?'
  const kind = Object.keys(FORM_STEPS).find((item) => tag === formTag(item, data))
  if (kind === undefined || FORM_STEPS[kind] !== data.step) return STALE
  if (ui === undefined || !ui.hasUI) return undefined
  if (kind === STOPPED) {
    const choice = await ui.ui.select(`Агент ${workerKey(data.run)} мог не ` +
      'остановиться: проверь в pi-web или в списке агентов pi-subagents',
    [WORKER_IDLE, POSTPONE])
    return choice === WORKER_IDLE ? 'go' : undefined
  }
  if (kind === STALLED) {
    const options = [REPEAT, WITHOUT_REPORTS, POSTPONE]
    const choice = await ui.ui.select(`Все скауты действия ${action} отказали: ` +
      (state.stalled ?? ''), options)
    if (choice === REPEAT) return 'retry'
    return choice === WITHOUT_REPORTS ? 'return' : undefined
  }
  if (kind === MISSING) {
    const options = [REPEAT, WITHOUT_ACTION, POSTPONE]
    const choice = await ui.ui.select(`Действие ${action} архитектора на проверке не ` +
      'подключено в этой версии регламента', options)
    if (choice === REPEAT) return 'retry'
    return choice === WITHOUT_ACTION ? 'return' : undefined
  }
  const problems = (state.problems ?? []).join('; ')
  const choice = await ui.ui.select('Ответ архитектора на проверке ' +
    `${String(state.refused)} раза подряд не прошёл проверку: ${problems}`,
  [ONCE_MORE, POSTPONE])
  if (choice !== ONCE_MORE) return undefined
  const comment = await ui.ui.input('Комментарий архитектору', 'можно оставить пустым')
  return { comment: comment?.trim() ?? '' }
}
export async function checkFormAnswer (
  ctx: StageContext, data: ExecutionData, tag: string, value: unknown
): Promise<StageStep> {
  const state = checkOf(data)
  const blocked = state.blocked
  const kind = Object.keys(FORM_STEPS).find((item) => tag === formTag(item, data))
  if (value === STALE || kind === undefined || FORM_STEPS[kind] !== data.step) {
    return go(data)
  }
  if (kind === STOPPED) return await stoppedRun(ctx, data)
  if (kind === STALLED && blocked !== undefined) {
    const fresh = withCheck(data, { stalled: undefined, stalledFacts: undefined })
    // The same request again: its scouts keep what they found in their sessions.
    if (value === 'retry') {
      return await startAction(ctx, fresh, { ...blocked, new_topic: undefined })
    }
    const { text, facts } = await goneOn(state.stalledFacts)
    const event = `Все скауты отказали: ${state.stalled ?? ''}. ${text}`
    const next = withCheck(fresh, {
      blocked: undefined, summary: facts, events: [...state.events, event]
    })
    return await checkNext(ctx, next)
  }
  if (kind === MISSING && blocked !== undefined) {
    if (value === 'retry') {
      // A run saved by an earlier version may hold a question file never checked.
      if (blocked.action === 'consult') {
        const problems = await consultProblems(
          blocked.question_path ?? '', turnPaths(ctx, data, state.turn).consult)
        if (problems.length > 0) {
          return await refused(ctx, withCheck(data, { blocked: undefined }), problems)
        }
      }
      return await startAction(ctx, data, blocked)
    }
    const event = `Действие ${blocked.action} не подключено в этой версии регламента: ` +
      'продолжить без него.'
    const next = withCheck(data, { blocked: undefined, events: [...state.events, event] })
    return await checkNext(ctx, next)
  }
  if (kind === REFUSED) {
    const comment = (value as { comment: string }).comment
    const problems = (state.problems ?? []).join('; ')
    const event = `Ответ не прошёл проверку регламента: ${problems}.` +
      (comment === '' ? '' : ` Комментарий пользователя: ${comment}`)
    const events = [event, ...state.events]
    const next = withCheck(data, { problems: undefined, refused: 0, events })
    return await checkNext(ctx, next)
  }
  return go(data)
}
// A worker or the scouts of the architect have a turn out or a stop is under way: an
// amendment fix waits for the next turn of the architect. A rejected report waits for
// the human only, so the fix replaces it.
function working (data: ExecutionData): boolean {
  return ['executor', 'report', 'research', 'stopping'].includes(data.step)
}
// A note on an amendment: at once when the architect has no turn to take it with.
export async function told (
  ctx: StageContext, data: ExecutionData, event: string
): Promise<StageStep> {
  const next = withCheck(data, { events: [...checkOf(data).events, event] })
  // A cycle the refusal to go on stopped at the limit waits for the architect as well.
  const idle = data.step === 'waiting' ||
    (data.step === 'limit' && checkOf(data).asked === undefined)
  if (!idle) return go(next)
  return await checkNext(ctx, next)
}
export function amendContext (ctx: StageContext, raw: unknown): AmendContext {
  const data = raw as ExecutionData
  const version = pad2(Number(data.spec.version) + 1)
  return {
    architect: { model: architectModel(ctx) },
    state: `этап 3, шаг ${data.step}, последний запуск – ${runText(data)}; спека ` +
      'исправлений по поправке идёт доработчику сложного варианта в конец очереди: ' +
      'очередь идёт доработчику по одной спеке перед следующим ходом архитектора ' +
      'вместо проверки, а пока работают исполнитель, доработчик, скауты или ' +
      'ревьюеры консультации архитектора, идёт остановка или ждёт проверка ' +
      'остановленного запуска, – после них; новая версия спеки на этапе 3 неприменима',
    nextSpecPath: join(ctx.state.runDir, `spec-v${version}.md`),
    fixSpecPath: fixPath(ctx, checkOf(data).fixes + 1)
  }
}
// A spec of fixes of an amendment goes to the complex fixer, as the rule «in doubt –
// complex» has it; a new version of the spec has no place on stage 3.
export async function amended (
  ctx: StageContext, raw: unknown, action: AmendAction
): Promise<StageStep> {
  const data = raw as ExecutionData
  const state = checkOf(data)
  if (action.action === 'spec') {
    await ctx.ledger.event('этап 3: новая версия спеки по поправке неприменима')
    return await told(ctx, data, 'Новая версия спеки на этапе 3 неприменима: учесть ' +
      'поправку спекой исправлений.')
  }
  const expected = fixPath(ctx, state.fixes + 1)
  const problems = await fixProblems(ctx, action.fix_spec_path ?? '', expected, 'complex')
  if (problems.length > 0) {
    await ctx.ledger.event('этап 3: спека исправлений по поправке не прошла проверку: ' +
      problems.join('; '))
    return await told(ctx, data, 'Спека исправлений по поправке не прошла проверку ' +
      `регламента: ${problems.join('; ')}; этап продолжается.`)
  }
  const feedback = 'спека исправлений по поправке пользователя'
  const fix: FixSpec = { path: expected, complexity: 'complex', feedback }
  // The fix takes the place of a check held behind the amendment, but for the check of
  // a stopped run: the architect sees what the stop left first.
  const stoppedCheck = state.held === true && data.run.stopped === true
  const taken = withCheck(data, {
    fixes: state.fixes + 1,
    pending: undefined,
    asked: undefined,
    held: stoppedCheck ? true : undefined
  })
  const queued = [...state.queued ?? [], fix]
  if (working(data) || stoppedCheck) {
    await ctx.ledger.event(`спека исправлений по поправке ${basename(expected)} ждёт ` +
      `следующего хода архитектора: ${runName(data.run)}`)
    return go(withCheck(taken, { queued }))
  }
  // An amendment is the decision of the human: it stays out of the rounds of the limit.
  // The forms of the turn it replaces close, and their counts start over. The queue
  // keeps the order of the specs, so an earlier one goes first.
  const free = withCheck(taken, {
    refused: 0,
    problems: undefined,
    blocked: undefined,
    stalled: undefined,
    stalledFacts: undefined,
    queued
  })
  return await checkNext(ctx, free)
}
// The regulation never compared the report and the logs of a stopped run with the files.
function stoppedEvent (data: ExecutionData): string {
  const queued = (checkOf(data).queued ?? []).map((fix) => basename(fix.path))
  const waiting = queued.length === 0
    ? ''
    : ` Спеки исправлений по поправкам в очереди (${queued.join(', ')}) пойдут ` +
      'доработчику после решения по этому запуску: return, fix или accept.'
  return `Запуск остановлен поправкой: ${runName(data.run)}; отчёт может быть ` +
    'неполным. Регламент отчёт и логи этого запуска не сверял, проверки спеки могли ' +
    'не запускаться: считать их выполненными нельзя, нужно проверить самому. return ' +
    `продолжит ту же сессию, fix – запустит доработчика.${waiting}`
}
// The architect checks what the stopped run left, and only its decision brings the
// session back.
async function stoppedRun (ctx: StageContext, data: ExecutionData): Promise<StageStep> {
  const left = await finishExecutor(ctx, data, undefined)
  const run = { ...left.run, stopped: true }
  await ctx.ledger.event(`запуск остановлен поправкой: ${runName(run)}`)
  const stoppedData = { ...left, run }
  // The architect checks the stopped run even with a queue, as answer 11 has it.
  return go(await requestCheck(ctx, withCheck(stoppedData, {
    events: [...checkOf(left).events, stoppedEvent(stoppedData)]
  })))
}
// stop: the core stops the worker after this handler, so the snapshot waits for the
// stop to end; a worker with no request out has nothing to stop.
export async function amendSettled (
  ctx: StageContext, raw: unknown, action: 'none' | 'stop'
): Promise<StageStep> {
  const data = raw as ExecutionData
  if (action === 'none' || data.step !== 'executor') return go(data)
  if (ctx.state.agents[workerKey(data.run)]?.pending === undefined) {
    return await stoppedRun(ctx, data)
  }
  await ctx.ledger.event(`запуск остановлен поправкой: ${runName(data.run)} – снимок ` +
    'после конца его хода')
  return go(data, 'stopping')
}
// After a failed interrupt the turn may go on: only the human tells it has stopped. A
// failed snapshot leaves the stop to the core, which hands it here again on continue.
export async function agentStopped (
  ctx: StageContext, raw: unknown, agentKey: string, ended: boolean
): Promise<StageStep> {
  const data = raw as ExecutionData
  if (data.step !== 'stopping' || agentKey !== workerKey(data.run)) return go(data)
  if (ended) return await stoppedRun(ctx, data)
  await ctx.ledger.event(`этап 3: ${agentKey} мог не остановиться – форма человеку`)
  await ctx.prompt(`Агент ${agentKey} мог не остановиться`, formTag(STOPPED, data))
  return go(data)
}
// A turn held behind an amendment goes out once the answer to it is in.
export async function released (ctx: StageContext, step: StageStep): Promise<StageStep> {
  if (step.kind !== 'continue') return step
  const data = step.data as ExecutionData
  if (data.check?.held !== true) return step
  // Only the check of a stopped run can be held with a queue: it goes out as it is.
  return go(await requestCheck(ctx, data))
}
