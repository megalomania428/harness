// cspell:ignore ревью
import { pad2 } from '../../core/fs.ts'
import type { Answers, Question } from '../../core/questions.ts'
import type { StageContext } from '../../core/stage.ts'
import { quorum, ROUND_LIMIT, type CycleHost, type From } from './cycle.ts'
import type { RemarkDb, RemarkDecision } from './remarks.ts'
// Not tied to stage 2: the final review keeps the same limit and checks in its cycle.
const MORE = 'more'
const STOP = 'stop'
const CRITERION_RE = /^K(\d+)$/
// The reason is parsed as a whole against the one form of the template instead of
// searched for words: «Общая причина: <причина>», for a local fix followed by
// «; локальная правка: <обоснование>»; each part has a letter, the labels stand once.
const CAUSE = 'общая причина:'
const LOCAL = 'локальная правка'
const JUSTIFIED = `; ${LOCAL}:`
const WORD_RE = /\p{L}/u
export interface Presence {
  threshold: number
  rounds: number
}
// A full round or a recheck adds one; a question to the human, the answers, the forms
// and the amendments reset the count, as on stage 1.
export async function counted (
  ctx: StageContext, stageNo: string, presence: Presence, round: 'add' | 'reset'
): Promise<Presence> {
  const { threshold } = presence
  const rounds = round === 'reset' ? 0 : presence.rounds + 1
  if (rounds >= threshold && presence.rounds < threshold) {
    await ctx.ledger.event(`этап ${stageNo}: пользователь считается ушедшим – ` +
      `${String(rounds)} раунда без вопросов подряд`)
  }
  if (rounds < threshold && presence.rounds >= threshold) {
    await ctx.ledger.event(`этап ${stageNo}: пользователь снова на месте`)
  }
  return { threshold, rounds }
}
// The next full round or recheck would pass the rounds the cycle may take.
export function overLimit (host: CycleHost): boolean {
  return host.cycle.steps >= host.cycle.limit
}
// The cycle stands until the human allows more rounds; the step it holds goes on then.
// ahead names the step held: with a quorum of the reviewers the question says it comes.
// numbered: a repeat at the same count of rounds gets a tag of its own, so the answer to
// a question taken down applies to nothing.
export async function askLimit<T extends CycleHost> (
  ctx: StageContext, stageNo: string, host: T, from: From, ahead?: string,
  numbered?: boolean
): Promise<T> {
  const steps = String(host.cycle.steps)
  const { open, ok } = quorum(host)
  const ready = ahead !== undefined && ok
  const none = ready ? 'нет, кворум редакции есть' : 'нет, кворума нет'
  const left = open.length === 0 ? none : open.join(', ')
  const before = host.cycle.limitAsk
  const n = before?.steps === host.cycle.steps ? before.n + 1 : 1
  const limitAsk = numbered === true ? { steps: host.cycle.steps, n } : undefined
  const repeat = limitAsk === undefined || n === 1 ? '' : `-${pad2(n)}`
  const tag = `limit-${stageNo}-${pad2(host.cycle.steps)}${repeat}`
  const passed = `Цикл ревью этапа ${stageNo} прошёл ${steps} раундов`
  const question: Question = {
    id: 'limit',
    question: ready
      ? `${passed}, впереди ${ahead}. Продолжать?`
      : `${passed} без кворума. Продолжать?`,
    detail: `Открытые замечания: ${left}. Свой ответ – только число раундов, ` +
      'другой текст – не продолжать.',
    options: [
      { value: MORE, label: `Продолжить – ещё ${String(ROUND_LIMIT)} раунда` },
      { value: STOP, label: 'Не продолжать: цикл ждёт' }
    ]
  }
  await ctx.ledger.event(`этап ${stageNo}: лимит ${String(host.cycle.limit)} раундов ` +
    `цикла – вопрос человеку, открытые замечания: ${left}`)
  await ctx.ask(`Лимит раундов цикла ревью, этап ${stageNo}`, [question], tag)
  const cycle = { ...host.cycle, held: from, ahead, asked: tag }
  return { ...host, cycle: limitAsk === undefined ? cycle : { ...cycle, limitAsk } }
}
// The rounds the answer allows, zero for none. The Custom text counts only as a whole
// number: digits among other words, as in a date, allow nothing.
export function allowed (answers: Answers): number {
  const answer = answers.limit
  const custom = (answer?.custom ?? '').trim()
  if (custom !== '') return /^\d+$/.test(custom) ? Number(custom) : 0
  return (answer?.values ?? []).includes(MORE) ? ROUND_LIMIT : 0
}
// Stage 4 takes the human as away and keeps no count, so data without it stays as is.
export async function recount<T extends { presence?: Presence }> (
  ctx: StageContext, stageNo: string, data: T, round: 'add' | 'reset'
): Promise<T> {
  if (data.presence === undefined) return data
  return { ...data, presence: await counted(ctx, stageNo, data.presence, round) }
}
// Why the quorum may not leave yet: an amendment in the queue may replace the version,
// and a stop of the latest one holds it until the next.
export function exitHold (
  amends: readonly string[], stopped: boolean
): string | undefined {
  if (amends.length > 0) return `выход ждёт поправку – ${amends[0]}`
  return stopped ? 'выход остановлен поправкой – ждёт следующей поправки' : undefined
}
function namesCause (reason: string): boolean {
  const text = reason.trim().toLowerCase()
  if (!text.startsWith(CAUSE) || text.split(LOCAL).length > 2) return false
  const rest = text.slice(CAUSE.length)
  const at = rest.indexOf(JUSTIFIED)
  const cause = at < 0 ? rest : rest.slice(0, at)
  if (!WORD_RE.test(cause) || cause.includes(';') || cause.includes(LOCAL)) return false
  return at < 0 || WORD_RE.test(rest.slice(at + JUSTIFIED.length))
}
// A fix of a criteria.md line is an architect turn that accepts one of its remarks; done
// only confirms a fix. After two such turns review-cycle.md wants the common cause of
// the next violation named, so the reason of the third accept has to name it, a local
// fix included.
export function causeProblems (
  db: RemarkDb, decisions: readonly RemarkDecision[], source: string
): string[] {
  const problems: string[] = []
  for (const decision of decisions) {
    if (decision.decision !== 'accept') continue
    const line = CRITERION_RE.exec(decision.property?.trim() ?? '')
    const k = line === null
      ? db.remarks.find((item) => item.id === decision.id)?.criterion
      : Number(line[1])
    if (k === undefined || namesCause(decision.reason)) continue
    const turns = new Set(db.remarks.flatMap((item) => item.history.flatMap((event) =>
      event.kind === 'decision' && event.decision.decision === 'accept' &&
        event.criterion === k && event.source !== source
        ? [event.source]
        : [])))
    if (turns.size < 2) continue
    problems.push(`${decision.id}: свойство K${pad2(k)} нарушено снова после двух ` +
      'исправлений – в reason назвать общую причину: «Общая причина: …», для ' +
      'локальной правки – «Общая причина: …; локальная правка: <обоснование>»; ' +
      'в причине нет «;» и слов «локальная правка»')
  }
  return problems
}
