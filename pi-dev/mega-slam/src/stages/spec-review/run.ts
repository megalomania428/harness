// cspell:ignore ревьюер ревьюеры ревьюера
import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import type { AgentAnswer, AgentFailure, StageContext } from '../../core/stage.ts'
import { isFile } from '../../paths.ts'
import type { ResearchStep } from '../inspection/research.ts'
import type { Reviewer } from './assignments.ts'
// Refused result files go back this many times in a row before the reviewer drops out
// of the run, as refused reports of the scouts do.
const MAX_RETURNS = 3
// The reasons of the core for a launch the human declined and for an error of
// pi-subagents, as execution tells them apart; neither is a failure of the reviewer.
export const DECLINED = 'запуск отменён человеком'
export const SUBAGENTS = 'pi-subagents: '
interface RunReviewer {
  model: string
  name: string
  results: string
  // The name of the results file, unique per run and reviewer, so a late answer of
  // an earlier run finds nobody.
  purpose: string
  state: 'working' | 'done' | 'failed'
  returns: number
  note?: string
}
interface RunRound {
  label: string
  // The summary of the turn that the next answer of the architect gives of the results.
  facts: string
  data: { spec_set: string, run_request: string }
  reviewers: RunReviewer[]
}
async function written (path: string): Promise<boolean> {
  return await isFile(path) && (await readFile(path, 'utf8')).trim() !== ''
}
async function send (
  ctx: StageContext, round: RunRound, reviewer: RunReviewer, preface?: string
): Promise<void> {
  await ctx.request({
    role: 'reviewer',
    model: reviewer.model,
    template: { stage: 'spec-review', name: 'reviewer-run' },
    stageNo: '2',
    data: { ...round.data, results_path: reviewer.results },
    purpose: reviewer.purpose,
    ...(preface === undefined ? {} : { preface })
  })
}
function replaced (
  round: RunRound, reviewer: RunReviewer, patch: Partial<RunReviewer>
): RunRound {
  const reviewers = round.reviewers.map((item) =>
    item.purpose === reviewer.purpose ? { ...item, ...patch } : item)
  return { ...round, reviewers }
}
// A run without a single result waits for the human, as a research where every scout
// failed; otherwise the architect gets the results there are.
async function closed (ctx: StageContext, round: RunRound): Promise<ResearchStep> {
  if (round.reviewers.some((item) => item.state === 'working')) {
    return { kind: 'working', data: round }
  }
  const done = round.reviewers.filter((item) => item.state === 'done')
  const without = round.reviewers.filter((item) => item.state === 'failed')
    .map((item) => `${item.model} – ${item.note ?? ''}`).join('; ')
  await ctx.ledger.event(`${round.label}: результатов ${String(done.length)} из ` +
    String(round.reviewers.length))
  if (done.length === 0) return { kind: 'stalled', reason: without }
  const tail = without === '' ? '' : ` Без результатов: ${without}.`
  const reports = done.map((item) => item.results)
  return {
    kind: 'done',
    event: `Итог – ${round.label}. Результаты: ${reports.join(', ')}; в сводке ` +
      `${round.facts} сослаться на каждый по имени файла.${tail}`,
    facts: { path: round.facts, reports }
  }
}
// The action run of stage-2.md: the request of the architect goes to every reviewer
// that finished the round, each writing its results next to the request. A repeat of
// the same request writes new files, so neither a file left by an earlier run nor its
// late write passes for a result of this one.
export async function startRun (
  ctx: StageContext,
  input: {
    request: string
    facts: string
    attempt: number
    specSet: string
    reviewers: readonly Reviewer[]
  }
): Promise<ResearchStep> {
  const stem = input.request.replace(/\.md$/, '')
  const name = basename(input.request)
  // A dot never follows the number of a request in a first name, whatever the names
  // of the reviewers.
  const infix = input.attempt === 1 ? '' : `.${String(input.attempt)}`
  const round: RunRound = {
    label: `этап 2, прогон ${name}`,
    facts: input.facts,
    data: {
      spec_set: input.specSet, run_request: `поручение в файле \`${input.request}\``
    },
    reviewers: input.reviewers.map((reviewer) => ({
      model: reviewer.model,
      name: reviewer.name,
      results: `${stem}${infix}-${reviewer.name}.md`,
      purpose: `spec-review-run:${basename(stem)}${infix}-${reviewer.name}`,
      state: 'working',
      returns: 0
    }))
  }
  const models = round.reviewers.map((item) => item.model).join(', ')
  await ctx.ledger.event(`${round.label}: ревьюеры ${models}`)
  for (const reviewer of round.reviewers) await send(ctx, round, reviewer)
  return { kind: 'working', data: round }
}
export async function runAnswer (
  ctx: StageContext, raw: unknown, answer: AgentAnswer
): Promise<ResearchStep> {
  const round = raw as RunRound
  const reviewer = round.reviewers.find((item) =>
    item.purpose === answer.purpose && item.state === 'working')
  if (reviewer === undefined) {
    await ctx.ledger.event(`${round.label}: ответ ${answer.agentKey} вне прогона – ` +
      'пропущен')
    return { kind: 'working', data: round }
  }
  const path = (answer.value as { path: string }).path
  const problems: string[] = []
  if (path !== reviewer.results) {
    problems.push(`путь ответа ${path} – не файл результатов задания ${reviewer.results}`)
  }
  if (!await written(reviewer.results)) {
    problems.push(`нет файла результатов ${reviewer.results} или он пуст`)
  }
  if (problems.length === 0) {
    const done = replaced(round, reviewer, { state: 'done', returns: 0 })
    return await closed(ctx, done)
  }
  const returns = reviewer.returns + 1
  const note = problems.join('; ')
  await ctx.ledger.event(`${round.label}, ревьюер ${reviewer.name}: результаты не ` +
    `прошли проверку (${String(returns)} подряд): ${note}`)
  if (returns > MAX_RETURNS) {
    const out = replaced(round, reviewer, { state: 'failed', returns, note })
    return await closed(ctx, out)
  }
  const next = replaced(round, reviewer, { returns })
  await send(ctx, next, reviewer, 'Регламент вернул ответ: файл результатов не прошёл ' +
    `проверку.\n${problems.map((problem) => `- ${problem}\n`).join('')}\nИсправить ` +
    `в том же файле ${reviewer.results} и ответить заново по схеме задания. Задание ` +
    'ниже повторено для справки.')
  return { kind: 'working', data: next }
}
// Undefined pauses the run: /mega-slam continue sends the same request again.
export async function runFailure (
  ctx: StageContext, raw: unknown, failure: AgentFailure
): Promise<ResearchStep | undefined> {
  const round = raw as RunRound
  const reviewer = round.reviewers.find((item) =>
    item.purpose === failure.purpose && item.state === 'working')
  if (reviewer === undefined) return undefined
  const label = `${round.label}, ревьюер ${reviewer.name} отказал – ${failure.reason}`
  if (failure.reason === DECLINED || failure.reason.startsWith(SUBAGENTS)) {
    await ctx.ledger.event(`${label}; это не отказ ревьюера – пауза прогона`)
    return undefined
  }
  await ctx.ledger.event(`${label}; прогон идёт без него`)
  return await closed(ctx, replaced(round, reviewer, {
    state: 'failed', note: failure.reason
  }))
}
