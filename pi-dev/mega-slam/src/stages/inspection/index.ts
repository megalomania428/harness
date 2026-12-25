// cspell:ignore спеки спеку спека спеке
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { pad2 } from '../../core/fs.ts'
import { modelArgument } from '../../core/models.ts'
import { checkQuestions, type QuestionsCheck } from '../../core/questions.ts'
import { lastJsonBlock } from '../../core/schema.ts'
import type { AgentAnswer, Stage, StageContext, StageStep } from '../../core/stage.ts'
import { isFile, pathStats } from '../../paths.ts'
import {
  RESEARCH, type ArchitectAction, type FactsSummary, type ResearchAction,
  type ResearchStep, type TurnPaths
} from './research.ts'
import { goneOn } from './scouts.ts'
const ARCHITECT = 'inspection:architect'
// autonomy.md lets the orchestrator pick 2 or 3 rounds; the code has no data of its own
// to pick by, and the larger one leaves the forks to the human longer.
const AWAY_ROUNDS = 3
// Refused answers the stage returns to the architect in a row before the human decides.
const MAX_RETURNS = 3
const RETRY = 'Повторить'
const RETURN = 'Вернуть архитектору без этого действия'
const AGAIN = 'Вернуть архитектору ещё раз'
const LATER = 'Отложить'
const WITHOUT = 'Вернуть архитектору без отчётов'
interface InspectionData {
  // architect: a request is out to the architect; research: a handler works; waiting:
  // the architect waits for answers to its questions; missing, stalled and rejected: a
  // form of the stage waits for the human.
  step: 'architect' | 'research' | 'waiting' | 'missing' | 'stalled' | 'rejected'
  // The latest architect turn, the number in the names of its files.
  turn: number
  // Rounds without questions to the human in a row, and the size of task.md and
  // decisions.md at the last count: answers and amendments of the human change it.
  rounds: number
  contract: number
  // Events for the next architect turn.
  events: string[]
  research?: { action: ResearchAction, data: unknown }
  // The reports of the latest research that the next answer of the architect sums up.
  summary?: FactsSummary
  // The action that the form of step missing or stalled is about, kept while its
  // research works, so a stalled research can start again.
  blocked?: ArchitectAction
  // Why every scout of the research failed, for the form of step stalled.
  stalled?: string
  // The summary and report files of the stalled research: the ones on disk go to the
  // architect if it goes on.
  stalledFacts?: FactsSummary
  // Answers of the architect refused in a row and the problems of the latest one.
  rejected: number
  // Tags of the question rounds the human has not answered yet: the run waits for them.
  open: string[]
  problems?: string[]
}
export interface InspectionResult {
  spec: { path: string, sha256: string }
  presence: { threshold: number, rounds: number }
}
const STATES: Record<InspectionData['step'], string> = {
  architect: 'этап 1, архитектор работает над ходом исследования',
  research: 'этап 1, идёт исследование по действию архитектора',
  waiting: 'этап 1, архитектор ждёт ответов пользователя',
  missing: 'этап 1, этап ждёт решения пользователя по форме',
  stalled: 'этап 1, этап ждёт решения пользователя по форме',
  rejected: 'этап 1, этап ждёт решения пользователя по форме'
}
function pathsOf (ctx: StageContext, turn: number): TurnPaths {
  const run = ctx.state.runDir
  const number = pad2(turn)
  return {
    turn,
    spec: join(run, 'spec-v01.md'),
    inquiry: join(run, `inquiry-${number}.md`),
    questions: join(run, `ask-${number}.md`),
    consult: join(run, `consult-${number}.md`),
    facts: join(run, `facts-${number}.md`)
  }
}
function architectModel (ctx: StageContext): string {
  const choice = ctx.state.setup?.models.architect[0]
  if (choice === undefined) throw new Error('the setup of the run names no architect')
  return modelArgument(choice)
}
function presence (rounds: number): string {
  if (rounds < AWAY_ROUNDS) return 'на месте – развилки выносить ему вопросами'
  return `ушёл – ${String(rounds)} раунда без вопросов подряд; развилки решать без ` +
    'него по правилам решений без пользователя'
}
async function contractSize (ctx: StageContext): Promise<number> {
  const sizes = await Promise.all(['task.md', 'decisions.md'].map(async (name) =>
    (await pathStats(join(ctx.state.runDir, name), true))?.size ?? 0))
  return sizes[0] + sizes[1]
}
// A research round without questions adds one; questions to the human, the answers and
// the amendments of the human reset the count.
async function counted (
  ctx: StageContext, data: InspectionData, round: 'reset' | 'add' | 'keep'
): Promise<InspectionData> {
  const contract = await contractSize(ctx)
  const human = round === 'reset' || contract !== data.contract
  const rounds = human ? 0 : data.rounds + (round === 'add' ? 1 : 0)
  if (rounds >= AWAY_ROUNDS && data.rounds < AWAY_ROUNDS) {
    await ctx.ledger.event(`этап 1: пользователь считается ушедшим – ${String(rounds)} ` +
      'раунда без вопросов подряд')
  }
  if (rounds < AWAY_ROUNDS && data.rounds >= AWAY_ROUNDS) {
    await ctx.ledger.event('этап 1: пользователь снова на месте')
  }
  return { ...data, rounds, contract }
}
async function requestArchitect (
  ctx: StageContext, raw: InspectionData, first: boolean
): Promise<InspectionData> {
  // Answers and amendments may have come while a handler worked.
  const data = await counted(ctx, raw, 'keep')
  const turn = data.turn + 1
  const paths = pathsOf(ctx, turn)
  // A turn that returns a refused summary keeps the summary of the research.
  const facts = data.summary?.path ?? pathsOf(ctx, data.turn).facts
  const event = data.events.length > 0
    ? data.events.join('\n- ')
    : 'Продолжить исследование.'
  await ctx.request({
    role: 'architect',
    model: architectModel(ctx),
    template: { stage: 'inspection', name: first ? 'architect-start' : 'architect-next' },
    data: {
      user_presence: presence(data.rounds),
      spec_path: paths.spec,
      inquiry_path: paths.inquiry,
      questions_path: paths.questions,
      consult_path: paths.consult,
      // Reports of a research are summed up by the number of the turn that asked for it.
      ...(first ? {} : { event, facts_path: facts })
    },
    purpose: ARCHITECT
  })
  return { ...data, step: 'architect', turn, events: [] }
}
async function readQuestions (path: string, expected: string): Promise<QuestionsCheck> {
  if (path !== expected) {
    return { ok: false, problems: [`questions_path ${path}: ожидался ${expected}`] }
  }
  if (!await isFile(path)) return { ok: false, problems: [`нет файла вопросов ${path}`] }
  const block = lastJsonBlock(await readFile(path, 'utf8'))
  if (!block.ok) return { ok: false, problems: [`${path}: ${block.problem}`] }
  const check = checkQuestions(block.value)
  if (check.ok) return check
  return { ok: false, problems: check.problems.map((problem) => `${path}: ${problem}`) }
}
async function specProblems (
  path: string, sha256: string, expected: string
): Promise<string[]> {
  if (path !== expected) return [`spec_path ${path}: ожидался ${expected}`]
  if (!await isFile(path)) return [`нет файла спеки ${path}`]
  const actual = createHash('sha256').update(await readFile(path)).digest('hex')
  return actual === sha256 ? [] : [`SHA256 файла ${path} – ${actual}, в ответе ${sha256}`]
}
async function inquiryProblems (path: string, expected: string): Promise<string[]> {
  if (path !== expected) return [`inquiry_path ${path}: ожидался ${expected}`]
  if (!await isFile(path)) return [`нет файла вопросов инспекции ${path}`]
  const text = await readFile(path, 'utf8')
  return text.trim() === '' ? [`файл вопросов инспекции ${path} пуст`] : []
}
// The summary names every report by its file name, so no report drops out unseen.
async function summaryProblems (summary: FactsSummary | undefined): Promise<string[]> {
  if (summary === undefined) return []
  if (!await isFile(summary.path)) return [`нет сводки фактов ${summary.path}`]
  const text = await readFile(summary.path, 'utf8')
  const missing = summary.reports.map((report) => basename(report))
    .filter((name) => !text.includes(name))
  if (missing.length === 0) return []
  return [`сводка ${summary.path} не ссылается на отчёты ${missing.join(', ')}`]
}
// Why a valid spec may not end the stage yet.
function holds (data: InspectionData): string[] {
  const reasons: string[] = []
  if (data.events.length > 0) reasons.push('пока она писалась, пришли события выше')
  if (data.open.length > 0) reasons.push(`нет ответов на вопросы ${data.open.join(', ')}`)
  return reasons
}
async function finish (
  ctx: StageContext, data: InspectionData, path: string, sha256: string
): Promise<StageStep> {
  await ctx.ledger.event(`версия спеки: ${path} ${sha256}`)
  const result: InspectionResult = {
    spec: { path, sha256 },
    presence: { threshold: AWAY_ROUNDS, rounds: data.rounds }
  }
  return { kind: 'exit', result }
}
async function rejected (
  ctx: StageContext, data: InspectionData, problems: string[]
): Promise<StageStep> {
  const count = data.rejected + 1
  await ctx.ledger.event('этап 1: ответ архитектора не прошёл проверку ' +
    `(${String(count)} подряд): ${problems.join('; ')}`)
  if (count > MAX_RETURNS) {
    await ctx.prompt('Ответ архитектора не прошёл проверку', 'rejected')
    const held: InspectionData = { ...data, step: 'rejected', rejected: count, problems }
    return { kind: 'continue', data: held }
  }
  const event = `Ответ не прошёл проверку регламента: ${problems.join('; ')}. ` +
    'Исправить и ответить заново.'
  const next = { ...data, rejected: count, problems, events: [event, ...data.events] }
  return { kind: 'continue', data: await requestArchitect(ctx, next, false) }
}
async function researched (
  ctx: StageContext, data: InspectionData, action: ResearchAction, step: ResearchStep
): Promise<StageStep> {
  if (step.kind === 'working') {
    const research = { action, data: step.data }
    return { kind: 'continue', data: { ...data, step: 'research', research } }
  }
  if (step.kind === 'stalled') {
    await ctx.prompt(`Действие ${action} архитектора: все скауты отказали`, 'stalled')
    const held: InspectionData = {
      ...data,
      step: 'stalled',
      research: undefined,
      stalled: step.reason,
      stalledFacts: step.facts
    }
    return { kind: 'continue', data: held }
  }
  // An undefined field is dropped when the state is saved; eslint of MegaLinter refuses
  // the unused names of a rest destructuring.
  const next = {
    ...data,
    research: undefined,
    blocked: undefined,
    summary: step.facts,
    events: [step.event, ...data.events]
  }
  return { kind: 'continue', data: await requestArchitect(ctx, next, false) }
}
async function startResearch (
  ctx: StageContext, data: InspectionData, action: ArchitectAction
): Promise<StageStep> {
  const kind = action.action as ResearchAction
  const handler = RESEARCH[kind]
  if (handler === undefined) {
    await ctx.ledger.event(`этап 1: действие ${kind} архитектора не подключено – форма ` +
      'человеку')
    await ctx.prompt(`Действие ${kind} архитектора не подключено`, 'missing')
    return { kind: 'continue', data: { ...data, step: 'missing', blocked: action } }
  }
  const step = await handler.start(ctx, action, pathsOf(ctx, data.turn))
  return await researched(ctx, { ...data, blocked: action }, kind, step)
}
async function architectAnswer (
  ctx: StageContext, raw: InspectionData, action: ArchitectAction
): Promise<StageStep> {
  // Any answer after reports proves the summary first; a refusal keeps it to check.
  const summed = await summaryProblems(raw.summary)
  if (summed.length > 0) return await rejected(ctx, raw, summed)
  const data = { ...raw, summary: undefined }
  const paths = pathsOf(ctx, data.turn)
  if (action.action === 'spec') {
    const sha256 = action.sha256 ?? ''
    const problems = await specProblems(action.spec_path ?? '', sha256, paths.spec)
    if (problems.length > 0) return await rejected(ctx, raw, problems)
    const reasons = holds(data)
    if (reasons.length === 0) {
      return await finish(ctx, await counted(ctx, data, 'keep'), paths.spec, sha256)
    }
    await ctx.ledger.event(`этап 1: спека не принята – ${reasons.join('; ')}`)
    const note = `Спека не принята: ${reasons.join('; ')}. Учесть и ответить заново.`
    const next = {
      ...data, problems: undefined, rejected: 0, events: [...data.events, note]
    }
    // Only open questions: the turn comes with their answers.
    if (data.events.length === 0) {
      return { kind: 'continue', data: { ...next, step: 'waiting' } }
    }
    return { kind: 'continue', data: await requestArchitect(ctx, next, false) }
  }
  if (action.action === 'inspect' || action.action === 'precedents') {
    const problems = await inquiryProblems(action.inquiry_path ?? '', paths.inquiry)
    if (problems.length > 0) return await rejected(ctx, raw, problems)
  }
  const asked = action.action === 'ask' || action.questions_path !== undefined
  if (asked) {
    const check = await readQuestions(action.questions_path ?? '', paths.questions)
    if (!check.ok) return await rejected(ctx, raw, check.problems)
    await ctx.ask(`Вопросы архитектора (${basename(paths.questions)})`, check.questions,
      `ask-${pad2(data.turn)}`)
  }
  const research = action.action === 'consult' ? 'keep' : 'add'
  const counts = await counted(ctx, data, asked ? 'reset' : research)
  const open = asked ? [...data.open, `ask-${pad2(data.turn)}`] : data.open
  const next = { ...counts, problems: undefined, rejected: 0, open }
  if (action.action === 'ask' && next.events.length === 0) {
    return { kind: 'continue', data: { ...next, step: 'waiting' } }
  }
  // Answers that came during the turn go at once, not after the new questions.
  if (action.action === 'ask') {
    return { kind: 'continue', data: await requestArchitect(ctx, next, false) }
  }
  return await startResearch(ctx, next, action)
}
async function researchAnswer (
  ctx: StageContext, data: InspectionData, answer: AgentAnswer
): Promise<StageStep> {
  const research = data.research
  const handler = research === undefined ? undefined : RESEARCH[research.action]
  if (research === undefined || handler === undefined) {
    await ctx.ledger.event(`этап 1: ответ ${answer.agentKey} вне исследования – пропущен`)
    return { kind: 'continue', data }
  }
  const step = await handler.onAnswer(ctx, research.data, answer)
  return await researched(ctx, data, research.action, step)
}
// An event for the next turn: at once when the architect idles waiting for answers,
// otherwise with the turn that comes anyway, so the architect never has two turns out.
async function tell (
  ctx: StageContext, data: InspectionData, event: string
): Promise<StageStep> {
  const next = { ...data, events: [...data.events, event] }
  if (data.step !== 'waiting') return { kind: 'continue', data: next }
  return { kind: 'continue', data: await requestArchitect(ctx, next, false) }
}
export const inspectionStage: Stage = {
  id: 'inspection',
  enter: async (ctx) => {
    await ctx.ledger.event(`этап 1: порог раундов без вопросов – ${String(AWAY_ROUNDS)}`)
    const data: InspectionData = {
      step: 'architect',
      turn: 0,
      rounds: 0,
      contract: await contractSize(ctx),
      events: [],
      rejected: 0,
      open: []
    }
    return { kind: 'continue', data: await requestArchitect(ctx, data, true) }
  },
  onAnswer: async (ctx, data, answer) => {
    if (answer.purpose !== ARCHITECT) {
      return await researchAnswer(ctx, data as InspectionData, answer)
    }
    const action = answer.value as ArchitectAction
    return await architectAnswer(ctx, data as InspectionData, action)
  },
  onHuman: async (ctx, raw, tag, answers) => {
    const counts = await counted(ctx, raw as InspectionData, 'reset')
    const data = { ...counts, open: counts.open.filter((item) => item !== tag) }
    const none = Object.keys(answers).length === 0
      ? '; ни на один вопрос раунда ответа нет'
      : ''
    return await tell(ctx, data, `Пришли ответы пользователя на вопросы ${tag}.md – ` +
      `они записаны в decisions.md${none}.`)
  },
  form: async (ctx, raw, tag) => {
    const data = raw as InspectionData
    const ui = ctx.ui
    if (ui === undefined || !ui.hasUI) return undefined
    if (tag === 'stalled') {
      const choice = await ui.ui.select(`Все скауты отказали: ${data.stalled ?? ''}`,
        [RETRY, WITHOUT, LATER])
      if (choice === RETRY) return 'retry'
      return choice === WITHOUT ? 'return' : undefined
    }
    if (tag === 'missing') {
      const action = data.blocked?.action ?? '?'
      const choice = await ui.ui.select(`Действие ${action} архитектора не подключено ` +
        'в этой версии регламента', [RETRY, RETURN, LATER])
      if (choice === RETRY) return 'retry'
      return choice === RETURN ? 'return' : undefined
    }
    if (tag !== 'rejected') return undefined
    const choice = await ui.ui.select(`Ответ архитектора ${String(data.rejected)} раза ` +
      `подряд не прошёл проверку: ${(data.problems ?? []).join('; ')}`, [AGAIN, LATER])
    if (choice !== AGAIN) return undefined
    const comment = await ui.ui.input('Комментарий архитектору', 'можно оставить пустым')
    return { comment: comment?.trim() ?? '' }
  },
  onForm: async (ctx, raw, tag, value) => {
    const data = await counted(ctx, raw as InspectionData, 'reset')
    if (tag === 'stalled' && data.step === 'stalled' && data.blocked !== undefined) {
      // The same turn: the round starts again with its paths and asks every scout.
      const fresh = { ...data, stalled: undefined, stalledFacts: undefined }
      // The same request again: its scouts keep what they found in their sessions.
      const again = { ...data.blocked, new_topic: undefined }
      if (value === 'retry') return await startResearch(ctx, fresh, again)
      // Going on without the missing reports still hands over the ones on disk.
      const { text, facts } = await goneOn(data.stalledFacts)
      const event = `Все скауты отказали: ${data.stalled ?? ''}. ${text}`
      const next = {
        ...fresh, blocked: undefined, summary: facts, events: [...data.events, event]
      }
      return { kind: 'continue', data: await requestArchitect(ctx, next, false) }
    }
    if (tag === 'missing' && data.step === 'missing' && data.blocked !== undefined) {
      if (value === 'retry') return await startResearch(ctx, data, data.blocked)
      const { blocked, ...rest } = data
      const event = `Действие ${blocked.action} не подключено в этой версии ` +
        'регламента: продолжить без него.'
      const next = { ...rest, events: [...data.events, event] }
      return { kind: 'continue', data: await requestArchitect(ctx, next, false) }
    }
    if (tag === 'rejected' && data.step === 'rejected') {
      const comment = (value as { comment: string }).comment
      const told = comment === '' ? '' : ` Комментарий пользователя: ${comment}`
      const event = 'Ответ не прошёл проверку регламента: ' +
        `${(data.problems ?? []).join('; ')}.${told}`
      const next = {
        ...data, problems: undefined, rejected: 0, events: [event, ...data.events]
      }
      return { kind: 'continue', data: await requestArchitect(ctx, next, false) }
    }
    return { kind: 'continue', data }
  },
  onFailure: async (ctx, raw, failure) => {
    const data = raw as InspectionData
    const research = data.research
    const handler = research === undefined ? undefined : RESEARCH[research.action]
    if (failure.purpose === ARCHITECT || research === undefined ||
      handler?.onFailure === undefined) {
      return undefined
    }
    const step = await handler.onFailure(ctx, research.data, failure)
    if (step === undefined) return undefined
    return await researched(ctx, data, research.action, step)
  },
  amendContext: (ctx, raw) => ({
    architect: { model: architectModel(ctx) },
    state: `${STATES[(raw as InspectionData).step]}; новая версия спеки завершает ` +
      'этап, спеки исправлений на этапе 1 нет',
    nextSpecPath: pathsOf(ctx, (raw as InspectionData).turn).spec,
    fixSpecPath: join(ctx.state.runDir, 'fix-spec-01.md')
  }),
  onAmendAction: async (ctx, raw, action) => {
    const data = await counted(ctx, raw as InspectionData, 'reset')
    if (action.action === 'fix') {
      await ctx.ledger.event('этап 1: спека исправлений по поправке неприменима')
      return await tell(ctx, data, 'Спека исправлений на этапе 1 неприменима: учесть ' +
        'поправку в исследовании и спеке.')
    }
    const expected = pathsOf(ctx, data.turn).spec
    const sha256 = action.sha256 ?? ''
    const problems = await specProblems(action.spec_path ?? '', sha256, expected)
    // A turn of the stage is out or queued behind the amendment: an exit now would drop
    // it with its events, and its answer decides.
    if (problems.length === 0 && data.step === 'architect') {
      await ctx.ledger.event('этап 1: спека по поправке не принята – ход архитектора ' +
        'этапа ещё впереди')
      return { kind: 'continue', data }
    }
    // At step waiting the queue holds only notes of the stage: news sends a turn at once.
    const reasons = holds(data.step === 'waiting' ? { ...data, events: [] } : data)
    if (problems.length === 0 && reasons.length === 0) {
      return await finish(ctx, data, expected, sha256)
    }
    if (problems.length === 0) {
      const why = reasons.join('; ')
      await ctx.ledger.event(`этап 1: спека по поправке не принята – ${why}`)
      const note = `Спека по поправке не принята: ${why}. Учесть и ответить заново.`
      // No turn now: at step waiting it would come without the answers, at other steps a
      // turn comes anyway.
      return { kind: 'continue', data: { ...data, events: [...data.events, note] } }
    }
    await ctx.ledger.event('этап 1: спека по поправке не прошла проверку: ' +
      problems.join('; '))
    return await tell(ctx, data, 'Спека по поправке не прошла проверку регламента: ' +
      `${problems.join('; ')}; этап продолжается.`)
  }
}
