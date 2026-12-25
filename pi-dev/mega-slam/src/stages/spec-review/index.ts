// cspell:ignore спека спеки ревью ревьюер ревьюера ревьюеру ревьюеров ревьюеры
// cspell:ignore ревьюером скилла
import { createHash, randomUUID } from 'node:crypto'
import { readFile, rename, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { pad2, writeFileAtomic } from '../../core/fs.ts'
import type {
  AgentAnswer, AgentFailure, FormContext, Stage, StageContext, StageStep
} from '../../core/stage.ts'
import { isDirectory, isFile, pathExists } from '../../paths.ts'
import { writeReplaceDiff } from '../../spec-files.ts'
import type { InspectionResult } from '../inspection/index.ts'
import {
  checkReview, reviewers, reviewFiles, reviewInputs, reviewRequest, specPart, specSet
} from './assignments.ts'
import type { Verdict } from './remarks-parse.ts'
import { addRemarks, emptyRemarkDb, type RemarkDb } from './remarks.ts'
// Refused files go back to the same reviewer this many times in a row before the
// human decides, as refused reports of the executor do.
const MAX_RETURNS = 3
// A round needs this many working reviewers, as the quorum of review-cycle.md.
const MIN_REVIEWERS = 2
const STAGE_NO = '2'
const TEMPLATE = { stage: 'spec-review', name: 'reviewer-review' }
const AGAIN = 'Вернуть ревьюеру ещё раз'
const REPEAT = 'Повторить этим ревьюером'
const EXCLUDE = 'Исключить из раунда'
const LATER = 'Отложить'
// The reasons of the core for a launch the human declined and for an error of
// pi-subagents, as execution tells them apart; neither is a failure of the reviewer.
const DECLINED = 'запуск отменён человеком'
const SUBAGENTS = 'pi-subagents: '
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
export interface SpecReviewData {
  // review: the round is out; collected: its remarks wait for the architect.
  step: 'review' | 'collected'
  spec: { path: string, sha256: string }
  // Passed on from stage 1 for the count of rounds without questions.
  presence: { threshold: number, rounds: number }
  round: number
  // The data of the assignment besides the files of each reviewer, kept so a returned
  // request repeats the assignment as it was.
  base: { spec_set: string, inputs: string }
  db: RemarkDb
  reviewers: RoundReviewer[]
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
async function sha256Of (path: string): Promise<string> {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}
async function request (
  ctx: StageContext, data: SpecReviewData, reviewer: RoundReviewer, preface?: string
): Promise<void> {
  await ctx.request(reviewRequest(reviewer, reviewer, {
    role: 'reviewer',
    template: TEMPLATE,
    stageNo: STAGE_NO,
    data: data.base,
    purpose: reviewer.purpose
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
function returnNote (
  reviewer: RoundReviewer, problems: readonly string[], comment: string
): string {
  const told = comment === '' ? '' : `\nКомментарий пользователя: ${comment}\n`
  return 'Регламент вернул ответ: файлы ревью не прошли проверку.\n' +
    problems.map((problem) => `- ${problem}\n`).join('') + told +
    `\nИсправить перечисленное в тех же файлах ${reviewer.plan} и ${reviewer.review} ` +
    'и ответить заново по схеме задания. Задание ниже повторено для справки.'
}
function blockedNote (reviewer: RoundReviewer, comment: string): string {
  const told = comment === '' ? '' : `Дополнение пользователя: ${comment}\n`
  return `Регламент повторяет ревью после BLOCKED: ${reviewer.note ?? ''}\n${told}` +
    'Прежние план и файл замечаний, какие были, переименованы с суффиксом -blocked; ' +
    'записать план и замечания заново по путям задания. Задание ниже повторено для ' +
    'справки.'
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
// The diff of full replacements is computed by the regulation, as variant 05 says, so
// the reviewers see the file execution compares its own diff with. A diff already
// there stays only while it equals the one of the work tree, as execution checks:
// a repeat of the handler after a crash finds its own, a diff of other attachments
// stops the entry.
async function replaceDiff (ctx: StageContext, specPath: string): Promise<void> {
  const out = specPart(specPath, '-replace.diff')
  const stop = async (problem: string): Promise<never> => {
    await ctx.ledger.event(`этап 2 не начат: ${problem}`)
    throw new Error(`the spec set of ${specPath} is inconsistent: ${problem}`)
  }
  const labelled = specPart(specPath, '-replace')
  if (await pathExists(labelled)) await stop(`${labelled} раскладки скилла вместо ${out}`)
  const files = specPart(specPath, '-files')
  const present = await isFile(out)
  if (!await isDirectory(files)) {
    if (present) await stop(`${out} без ${files}`)
    return
  }
  const wtDir = ctx.state.worktree?.wtDir
  if (wtDir === undefined) throw new Error('the run has no work tree')
  const temp = `${out}.${randomUUID()}.tmp`
  try {
    const written = await writeReplaceDiff(wtDir, files, temp)
    if (!present) {
      if (written) {
        await rename(temp, out)
        await ctx.ledger.event(`этап 2: diff полных замен – ${out}`)
      }
      return
    }
    const fresh = written ? await readFile(temp) : Buffer.alloc(0)
    if (!fresh.equals(await readFile(out))) {
      await stop(`${out} не совпадает с полными заменами ${files} в ${wtDir}`)
    }
  } finally {
    await rm(temp, { force: true })
  }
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
  await replaceDiff(ctx, result.spec.path)
  const round = 1
  const data: SpecReviewData = {
    step: 'review',
    spec: result.spec,
    presence: result.presence,
    round,
    base: {
      spec_set: await specSet(result.spec.path),
      inputs: await reviewInputs(ctx.state.runDir, ctx.state.task.planPath)
    },
    db: emptyRemarkDb(),
    reviewers: reviewers(choices).map((reviewer) => ({
      ...reviewer,
      ...reviewFiles(ctx.state.runDir, 'reviewer', STAGE_NO, round, reviewer),
      purpose: `spec-review:${pad2(round)}:${reviewer.name}`,
      state: 'working',
      returns: 0
    }))
  }
  const models = data.reviewers.map((item) => item.model).join(', ')
  await ctx.ledger.event(`этап 2, раунд ${pad2(round)}: спека ${result.spec.path} ` +
    `${result.spec.sha256}, ревьюеры ${models}`)
  for (const reviewer of data.reviewers) await request(ctx, data, reviewer)
  return { kind: 'continue', data }
}
// Task 080 replaces this call with the decisions of the architect.
async function remarksPending (
  ctx: StageContext, data: SpecReviewData
): Promise<StageStep> {
  const path = join(ctx.state.runDir, `remarks-${STAGE_NO}-${pad2(data.round)}.md`)
  const open = data.db.remarks.filter((remark) =>
    remark.status !== 'addressed' && remark.status !== 'settled')
  const lines = open.map((remark) => `- ${remark.id} [${remark.severity}] ` +
    `(${remark.status}) ${remark.text}; свойство: ${remark.property}; ` +
    `область: ${remark.scope}\n`)
  await writeFileAtomic(path, `# Замечания раунда ${pad2(data.round)}\n\n` +
    (lines.length === 0 ? 'Открытых замечаний нет.\n' : lines.join('')))
  const done = data.reviewers.filter((item) => item.state === 'done').length
  await ctx.ledger.event(`замечания раунда ${pad2(data.round)} собраны ` +
    `(${String(done)} файлов замечаний, открытых ${String(open.length)}), ждут ` +
    `решений архитектора: ${path}`)
  return { kind: 'continue', data: { ...data, step: 'collected' } }
}
// The round ends when no reviewer works or waits for a form.
async function settled (ctx: StageContext, data: SpecReviewData): Promise<StageStep> {
  const open = data.reviewers.some((item) =>
    item.state === 'working' || item.state === 'rejected' || item.state === 'blocked')
  if (open) return { kind: 'continue', data }
  return await remarksPending(ctx, data)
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
  await request(ctx, next, reviewer, returnNote(reviewer, problems, ''))
  return { kind: 'continue', data: next }
}
async function answered (
  ctx: StageContext, raw: unknown, answer: AgentAnswer
): Promise<StageStep> {
  const data = raw as SpecReviewData
  const reviewer = data.reviewers.find((item) =>
    item.purpose === answer.purpose && item.state === 'working')
  if (data.step !== 'review' || reviewer === undefined) {
    await ctx.ledger.event(`этап 2: ответ ${answer.agentKey} вне раунда – пропущен`)
    return { kind: 'continue', data }
  }
  const check = await checkReview({
    value: answer.value, files: reviewer, plan: data.round === 1, prior: []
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
  const data = raw as SpecReviewData
  const reviewer = tagged(data, tag)
  if (reviewer === undefined) return { kind: 'continue', data }
  const { action, comment } = value as { action: string, comment: string }
  if (action === 'again') {
    await ctx.ledger.event(`${label(data, reviewer)}: пользователь вернул файлы ` +
      'ревьюеру')
    const next = replaced(data, reviewer, { state: 'working', returns: 0 })
    await request(ctx, next, reviewer,
      returnNote(reviewer, reviewer.problems ?? [], comment))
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
  await request(ctx, next, reviewer, blockedNote(reviewer, comment))
  return { kind: 'continue', data: next }
}
// Stage 2 of the skill: the spec of stage 1 goes to every reviewer of the setup, their
// remarks files go to the base of remarks and are collected for the architect.
export const specReviewStage: Stage = {
  id: 'spec-review',
  enter: start,
  onAnswer: answered,
  form,
  onForm: formAnswer,
  onFailure: failed
}
