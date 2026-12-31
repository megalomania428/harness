// cspell:ignore скаута скаутов скауты
import { readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { modelArgument, type ModelChoice } from '../../core/models.ts'
import type { AgentAnswer, AgentFailure, StageContext } from '../../core/stage.ts'
import { isFile } from '../../paths.ts'
import { findPrecedents, formatPrecedents } from '../../precedents.ts'
import type {
  ArchitectAction, FactsSummary, ResearchHandler, ResearchStep, TurnPaths
} from './research.ts'
// A scout that says DONE without its report gets the request back this many times in
// a row before it counts as failed, as the refused answers of the architect.
const MAX_RETURNS = 3
// What compact_context keeps when the architect says the request is about another
// topic.
const KEEP = 'роль скаута и правила его заданий; находки прошлых запросов уже лежат в ' +
  'отчётах, их подробности не нужны'
interface Scout {
  model: string
  report: string
  // Unique per turn and scout, so a late answer of an earlier turn finds no scout.
  purpose: string
  state: 'working' | 'done' | 'blocked' | 'failed'
  // Answers without the report in a row.
  returns: number
  note?: string
}
interface Round {
  name: 'scout-facts' | 'scout-precedents'
  label: string
  // Absent in a round an earlier version saved.
  stageNo?: string
  facts: string
  // The template data of every scout of the round besides facts_path.
  data: Record<string, string>
  scouts: Scout[]
}
function message (error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
function scoutModels (ctx: StageContext): ModelChoice[] {
  const models = ctx.state.setup?.models.scout ?? []
  if (models.length === 0) throw new Error('the setup of the run names no scout')
  return models
}
function modelPart (choice: ModelChoice): string {
  return choice.id.slice(choice.id.indexOf('/') + 1).replace(/[^A-Za-z0-9._-]+/g, '-')
}
// The model part of the id names a report, as in the files of the skill; the level and
// then a number come only to tell apart the scouts that share it.
function reportPaths (facts: string, choices: readonly ModelChoice[]): string[] {
  const stem = facts.replace(/\.md$/, '')
  const parts = choices.map(modelPart)
  const leveled = parts.map((part, index) =>
    parts.filter((other) => other === part).length > 1
      ? `${part}-${choices[index].thinking}`
      : part)
  return leveled.map((part, index) => {
    const twice = leveled.filter((other) => other === part).length > 1
    return `${stem}-${part}${twice ? `-${String(index + 1)}` : ''}.md`
  })
}
// Named after the summary, so the stages that number their turns their own way keep
// their candidates apart.
function candidatesPath (facts: string): string {
  const name = basename(facts)
  const own = name.startsWith('facts')
    ? `precedents${name.slice(5)}`
    : `precedents-${name}`
  return join(dirname(facts), own)
}
async function written (path: string): Promise<boolean> {
  if (!await isFile(path)) return false
  return (await readFile(path, 'utf8')).trim() !== ''
}
async function send (
  ctx: StageContext, round: Round, scout: Scout,
  extra: { compact?: string, preface?: string }
): Promise<void> {
  await ctx.request({
    role: 'scout',
    model: scout.model,
    template: { stage: 'inspection', name: round.name },
    stageNo: round.stageNo,
    data: { ...round.data, facts_path: scout.report },
    purpose: scout.purpose,
    ...extra
  })
}
function replaced (round: Round, scout: Scout, patch: Partial<Scout>): Round {
  const scouts = round.scouts.map((item) =>
    item.purpose === scout.purpose ? { ...item, ...patch } : item)
  return { ...round, scouts }
}
async function launch (
  ctx: StageContext, action: ArchitectAction, paths: TurnPaths,
  base: Omit<Round, 'scouts' | 'facts'>, choices: readonly ModelChoice[]
): Promise<ResearchStep> {
  const reports = reportPaths(paths.facts, choices)
  const scouts = choices.map((choice, index): Scout => ({
    model: modelArgument(choice),
    report: reports[index],
    purpose: `scouts:${basename(reports[index])}`,
    state: 'working',
    returns: 0
  }))
  const { facts, stageNo } = paths
  const round: Round = { ...base, stageNo, facts, scouts }
  const models = scouts.map((item) => item.model).join(', ')
  await ctx.ledger.event(`${round.label}: скауты ${models}` +
    (action.new_topic === true ? ', сессии сжимаются перед запросом' : ''))
  const extra = action.new_topic === true ? { compact: KEEP } : {}
  for (const scout of scouts) await send(ctx, round, scout, extra)
  return { kind: 'working', data: round }
}
// A repeat of a stalled round may find no candidates or fail to search: the reports
// its scouts left before still go to the architect.
async function skipped (
  ctx: StageContext, text: string, facts: string, choices: readonly ModelChoice[]
): Promise<ResearchStep> {
  await ctx.ledger.event(text)
  const reports: string[] = []
  for (const path of reportPaths(facts, choices)) {
    if (await written(path)) reports.push(path)
  }
  const event = `${text}; скауты не запускались.`
  if (reports.length === 0) return { kind: 'done', event }
  const short = reports.length < choices.length ? ' Набор скаутов неполный.' : ''
  return {
    kind: 'done',
    event: `${event} Отчёты прежней попытки на диске: ${reports.join(', ')}; в сводке ` +
      `${facts} сослаться на каждый по имени файла.${short}`,
    facts: { path: facts, reports }
  }
}
function outcomes (scouts: readonly Scout[]): string {
  return scouts.map((s) =>
    `${s.model} – ${s.state === 'blocked' ? 'BLOCKED' : 'отказ'}: ${s.note ?? ''}`)
    .join('; ')
}
// A BLOCKED or failed scout may still have left its report: the summary names every
// report on disk, whatever its scout answered.
async function finish (ctx: StageContext, round: Round): Promise<ResearchStep> {
  const reports: string[] = []
  for (const scout of round.scouts) {
    if (await written(scout.report)) reports.push(scout.report)
  }
  const others = round.scouts.filter((s) => s.state !== 'done')
  const parts = [`Итог – ${round.label}.`]
  if (reports.length > 0) {
    parts.push(`Отчёты: ${reports.join(', ')}; в сводке ${round.facts} сослаться на ` +
      'каждый по имени файла.')
  } else {
    parts.push('Отчётов нет, сводка не нужна.')
  }
  if (others.length > 0) parts.push(`Без DONE: ${outcomes(others)}.`)
  if (reports.length > 0 && reports.length < round.scouts.length) {
    parts.push('Набор скаутов неполный.')
  }
  await ctx.ledger.event(`${round.label}: отчётов ${String(reports.length)} из ` +
    String(round.scouts.length))
  const event = parts.join(' ')
  if (reports.length === 0) return { kind: 'done', event }
  return { kind: 'done', event, facts: { path: round.facts, reports } }
}
// The one end rule for answers and failures. A round where every scout failed waits
// for the human even with reports on disk (undefined): they reach the architect when
// the round ends.
async function closed (
  ctx: StageContext, next: Round
): Promise<ResearchStep | undefined> {
  if (next.scouts.some((item) => item.state === 'working')) {
    return { kind: 'working', data: next }
  }
  if (next.scouts.every((item) => item.state === 'failed')) return undefined
  return await finish(ctx, next)
}
// An answer cannot pause the run: the stage asks the human to repeat the round, and
// the reports on disk go to the architect if the round goes on without it.
async function settled (
  ctx: StageContext, round: Round, scout: Scout, patch: Partial<Scout>
): Promise<ResearchStep> {
  const next = replaced(round, scout, patch)
  const step = await closed(ctx, next)
  if (step !== undefined) return step
  await ctx.ledger.event(`${round.label}: отказали все скауты – форма человеку`)
  const facts = { path: round.facts, reports: next.scouts.map((item) => item.report) }
  return { kind: 'stalled', reason: outcomes(next.scouts), facts }
}
// The human lets a stalled round go on: the reports on disk at that moment go to the
// architect, marked incomplete as at the end of any round.
export async function goneOn (
  round: FactsSummary | undefined
): Promise<{ text: string, facts?: FactsSummary }> {
  const reports: string[] = []
  for (const path of round?.reports ?? []) {
    if (await written(path)) reports.push(path)
  }
  if (round === undefined || reports.length === 0) {
    return { text: 'Продолжить без отчётов.' }
  }
  const short = reports.length < round.reports.length ? ' Набор скаутов неполный.' : ''
  const text = `Продолжить с отчётами на диске: ${reports.join(', ')}; в сводке ` +
    `${round.path} сослаться на каждый по имени файла.${short}`
  return { text, facts: { path: round.path, reports } }
}
async function answered (
  ctx: StageContext, raw: unknown, answer: AgentAnswer
): Promise<ResearchStep> {
  const round = raw as Round
  const scout = round.scouts.find((item) =>
    item.purpose === answer.purpose && item.state === 'working')
  if (scout === undefined) {
    await ctx.ledger.event(`${round.label}: ответ ${answer.agentKey} вне раунда – ` +
      'пропущен')
    return { kind: 'working', data: round }
  }
  const value = answer.value as { status: 'DONE' | 'BLOCKED', summary: string }
  if (value.status === 'BLOCKED') {
    return await settled(ctx, round, scout, { state: 'blocked', note: value.summary })
  }
  if (await written(scout.report)) {
    return await settled(ctx, round, scout, { state: 'done', note: value.summary })
  }
  const returns = scout.returns + 1
  const problem = `нет отчёта ${scout.report} или он пуст`
  await ctx.ledger.event(`${round.label}: ${scout.model} – ${problem} ` +
    `(${String(returns)} подряд)`)
  if (returns > MAX_RETURNS) {
    return await settled(ctx, round, scout, { state: 'failed', note: problem, returns })
  }
  const next = replaced(round, scout, { returns })
  await send(ctx, next, scout, {
    preface: `Ответ не прошёл проверку регламента: ${problem}. Записать отчёт и ` +
      'ответить заново.'
  })
  return { kind: 'working', data: next }
}
// Undefined pauses the run: for a declined launch or an error of pi-subagents, which are
// no failure of the scout, and once every scout failed, reports on disk or not.
// /mega-slam continue sends the scout its request again, the failed others stay failed.
async function failed (
  ctx: StageContext, raw: unknown, failure: AgentFailure
): Promise<ResearchStep | undefined> {
  const round = raw as Round
  const scout = round.scouts.find((item) =>
    item.purpose === failure.purpose && item.state === 'working')
  if (scout === undefined) return undefined
  if (failure.kind === 'launch') {
    await ctx.ledger.event(`${round.label}: ${scout.model} отказал – ` +
      `${failure.reason}; это не отказ скаута – пауза прогона`)
    return undefined
  }
  await ctx.ledger.event(`${round.label}: ${scout.model} отказал – ${failure.reason}`)
  const next = replaced(round, scout, { state: 'failed', note: failure.reason })
  const step = await closed(ctx, next)
  if (step === undefined) {
    await ctx.ledger.event(`${round.label}: отказали все скауты – пауза прогона`)
  }
  return step
}
export const inspectHandler: ResearchHandler = {
  start: async (ctx, action, paths) => {
    const models = scoutModels(ctx)
    const mode = action.mode ?? 'all'
    return await launch(ctx, action, paths, {
      name: 'scout-facts',
      label: `инспекция для ${basename(paths.facts)}, вид ${mode}`,
      data: { inquiry_path: action.inquiry_path ?? '' }
    }, mode === 'main' ? models.slice(0, 1) : models)
  },
  onAnswer: answered,
  onFailure: failed
}
// The regulation finds the candidates itself and hands them to every scout.
export const precedentsHandler: ResearchHandler = {
  start: async (ctx, action, paths) => {
    const keywords = action.keywords ?? []
    const words = keywords.join(', ')
    const label = `прецеденты для ${basename(paths.facts)}`
    const choices = scoutModels(ctx)
    let text: string
    try {
      const runs = await findPrecedents({
        project: ctx.state.runRel.split('/').slice(0, 2).join('/'),
        exclude: ctx.state.runRel,
        keywords,
        specsRepo: ctx.state.specsRepo
      })
      text = formatPrecedents(runs)
    } catch (error) {
      return await skipped(ctx, `${label}: поиск по словам ${words} не удался – ` +
        message(error), paths.facts, choices)
    }
    if (text === '') {
      return await skipped(ctx, `${label}: кандидатов по словам ${words} нет – ` +
        'прецедентов не найдено', paths.facts, choices)
    }
    const candidates = candidatesPath(paths.facts)
    await writeFile(candidates, text)
    return await launch(ctx, action, paths, {
      name: 'scout-precedents',
      label,
      data: {
        inquiry_path: action.inquiry_path ?? '',
        candidates_path: candidates,
        specs_repo: ctx.state.specsRepo,
        keywords: words
      }
    }, choices)
  },
  onAnswer: answered,
  onFailure: failed
}
