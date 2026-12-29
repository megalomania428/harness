// cspell:ignore ревьюер ревьюера ревьюерам ревьюеры
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pad2 } from '../../core/fs.ts'
import type { AgentAnswer, AgentFailure, StageContext } from '../../core/stage.ts'
import { isFile } from '../../paths.ts'
import type { Role } from '../../templates.ts'
import type { Reviewer } from './assignments.ts'
import { DECLINED, SUBAGENTS } from './run.ts'
// A refused file goes back this many times in a row before its reviewer leaves the
// consultation, as a scout leaves its round.
const MAX_RETURNS = 3
// Not tied to stage 2: stages 1, 3 and 4 hand their own stage number, role, template
// and purpose prefix to the same code.
export interface ConsultConfig {
  stageNo: string
  role: Role
  prefix: string
  template: { stage: string, name: string }
  // Where the architect answers the arguments, for a stage without remarks to decide.
  replies?: string
}
interface Voice {
  name: string
  model: string
  path: string
  purpose: string
  state: 'working' | 'done' | 'failed'
  returns: number
  note?: string
}
export interface Consultation {
  // consultation NN on the key of the dispute, for the journal.
  title: string
  question: string
  inputs: string
  voices: Voice[]
  replies?: string
}
export type Consulted =
  | { kind: 'working', consultation: Consultation }
  | { kind: 'over', event: string }
export interface ConsultRequest {
  // The number of the consultation on the stage: the NN of its files.
  n: number
  key: string
  question: string
  inputs: string
  reviewers: readonly Reviewer[]
}
async function ask (
  ctx: StageContext, consultation: Consultation, voice: Voice, config: ConsultConfig,
  preface?: string
): Promise<void> {
  await ctx.request({
    role: config.role,
    model: voice.model,
    template: config.template,
    stageNo: config.stageNo,
    data: {
      question: consultation.question,
      inputs: consultation.inputs,
      consult_path: voice.path
    },
    purpose: voice.purpose,
    ...(preface === undefined ? {} : { preface })
  })
}
const REPLIES = 'ответ на каждый довод – в reason решения, решение против большинства ' +
  'доводов – в autonomous-decisions.md с пометкой «вопреки ревьюерам».'
function withVoice (
  consultation: Consultation, voice: Voice, patch: Partial<Voice>
): Consultation {
  const voices = consultation.voices.map((item) =>
    item.purpose === voice.purpose ? { ...item, ...patch } : item)
  return { ...consultation, voices }
}
// The arguments go to the architect, who decides by their substance, as
// review-cycle.md has it; a consultation without a single argument leaves the decision
// to the architect alone.
async function over (ctx: StageContext, consultation: Consultation): Promise<Consulted> {
  if (consultation.voices.some((item) => item.state === 'working')) {
    return { kind: 'working', consultation }
  }
  const files = consultation.voices.filter((item) => item.state === 'done')
    .map((item) => item.path)
  const silent = consultation.voices.filter((item) => item.state === 'failed')
    .map((item) => `${item.name} – ${item.note ?? ''}`).join('; ')
  await ctx.ledger.event(`${consultation.title}: доводов ${String(files.length)} из ` +
    String(consultation.voices.length))
  const tail = silent === '' ? '' : ` Без доводов: ${silent}.`
  const head = `Итог – ${consultation.title}. Вопрос: ${consultation.question}`
  if (files.length === 0) {
    return {
      kind: 'over',
      event: `${head} Доводов нет: подтвердить решение или пересмотреть его ` +
        `самому.${tail}`
    }
  }
  return {
    kind: 'over',
    event: `${head} Доводы: ${files.join(', ')}.${tail} Решить по существу доводов, ` +
      'а не по их числу: подтвердить решение или пересмотреть его; ' +
      (consultation.replies ?? REPLIES)
  }
}
export async function startConsult (
  ctx: StageContext, request: ConsultRequest, config: ConsultConfig
): Promise<Consulted> {
  const voices = request.reviewers.map((reviewer): Voice => {
    const tail = `${config.stageNo}-${pad2(request.n)}-${reviewer.name}`
    return {
      name: reviewer.name,
      model: reviewer.model,
      path: join(ctx.state.runDir, `consult-${tail}.md`),
      purpose: `${config.prefix}:consult:${tail}`,
      state: 'working',
      returns: 0
    }
  })
  const consultation: Consultation = {
    title: `консультация ${pad2(request.n)} по ${request.key}`,
    question: request.question,
    inputs: request.inputs,
    voices,
    replies: config.replies
  }
  const names = voices.map((item) => item.name).join(', ')
  await ctx.ledger.event(`${consultation.title}: ` +
    `${names === '' ? 'участников нет' : `участники ${names}`} – ${request.question}`)
  for (const voice of voices) await ask(ctx, consultation, voice, config)
  return await over(ctx, consultation)
}
export async function consultAnswer (
  ctx: StageContext, consultation: Consultation, answer: AgentAnswer,
  config: ConsultConfig
): Promise<Consulted> {
  const voice = consultation.voices.find((item) =>
    item.purpose === answer.purpose && item.state === 'working')
  if (voice === undefined) {
    await ctx.ledger.event(`${consultation.title}: ответ ${answer.agentKey} вне ` +
      'консультации – пропущен')
    return { kind: 'working', consultation }
  }
  const path = (answer.value as { path: string }).path
  const problems: string[] = []
  if (path !== voice.path) {
    problems.push(`путь ответа ${path} – не файл задания ${voice.path}`)
  }
  const text = await isFile(voice.path) ? await readFile(voice.path, 'utf8') : ''
  if (text.trim() === '') problems.push(`нет файла довода ${voice.path} или он пуст`)
  if (problems.length === 0) {
    return await over(ctx, withVoice(consultation, voice, { state: 'done', returns: 0 }))
  }
  const returns = voice.returns + 1
  const note = problems.join('; ')
  await ctx.ledger.event(`${consultation.title}, ревьюер ${voice.name}: довод не ` +
    `прошёл проверку (${String(returns)} подряд): ${note}`)
  if (returns > MAX_RETURNS) {
    const out = withVoice(consultation, voice, { state: 'failed', returns, note })
    return await over(ctx, out)
  }
  const next = withVoice(consultation, voice, { returns })
  await ask(ctx, next, voice, config, 'Регламент вернул ответ: файл довода не прошёл ' +
    `проверку.\n${problems.map((problem) => `- ${problem}\n`).join('')}\nИсправить ` +
    `в том же файле ${voice.path} и ответить заново по схеме задания. Задание ниже ` +
    'повторено для справки.')
  return { kind: 'working', consultation: next }
}
// Undefined pauses the run: a declined launch or an error of pi-subagents is no failure
// of the reviewer, and /mega-slam continue sends the same request again.
export async function consultFailure (
  ctx: StageContext, consultation: Consultation, failure: AgentFailure
): Promise<Consulted | undefined> {
  const voice = consultation.voices.find((item) =>
    item.purpose === failure.purpose && item.state === 'working')
  if (voice === undefined) return undefined
  const why = `${consultation.title}, ревьюер ${voice.name} отказал – ${failure.reason}`
  if (failure.reason === DECLINED || failure.reason.startsWith(SUBAGENTS)) {
    await ctx.ledger.event(`${why}; это не отказ ревьюера – пауза прогона`)
    return undefined
  }
  await ctx.ledger.event(`${why}; консультация идёт без него`)
  return await over(ctx, withVoice(consultation, voice, {
    state: 'failed', note: failure.reason
  }))
}
