// cspell:ignore inquiry reglament
// The shared parts of the scenarios of the core of a run, from the stand of
// 20261223-01-reglament-core: the setup, questions and forms, amendments, notes, pause,
// Stop and restarts. They run on the fixture stage of stand/fixtures/stage.ts, so the
// run waits after it. The scenario files hold the scenario bodies.
import {
  ANSWERS, ARCH_HEAD, RESUMED, SCOUT_HEAD, type Call, type Options, type Rpc,
  type Session, type Web
} from '../lib/harness.ts'
import type { Rule } from '../lib/provider.ts'
export const CORE: Options = { registry: 'core' }
// The fixture stage leaves on any spec action.
export const SPEC = {
  action: 'spec', spec_path: '/tmp/stand-spec.md', sha256: '0'.repeat(64)
}
export const architectSpec: Rule = {
  id: 'arch-spec', role: 'architect', has: ARCH_HEAD, json: SPEC
}
export const FIRST_QUESTION = {
  id: 'q1',
  question: 'Какой путь выбрать?',
  options: [{ value: 'a', label: 'Путь А' }, { value: 'b', label: 'Путь Б' }]
}
export const askFirst: Rule = {
  id: 'arch-ask', role: 'architect', has: ARCH_HEAD, json: { questions: [FIRST_QUESTION] }
}
export const moderators = (s: Session): number =>
  s.calls().filter((call) => call.role === 'moderator').length
export const architect = (s: Session): Call[] =>
  s.calls().filter((call) => call.role === 'architect')
export function lastArchitect (s: Session): string {
  const calls = architect(s)
  return calls.length === 0 ? '' : calls[calls.length - 1].lastUser
}
export const inspectAfterAnswers: Rule = {
  id: 'arch-inspect',
  role: 'architect',
  has: ANSWERS,
  json: { action: 'inspect', mode: 'main', inquiry_path: '/tmp/inquiry.md' }
}
export const scoutHold: Rule = {
  id: 'scout-hold',
  role: 'scout',
  has: SCOUT_HEAD,
  hold: 'scout',
  max: 1,
  json: { status: 'DONE', summary: 'найдено' }
}
export async function amendAnswer (s: Rpc | Web): Promise<void> {
  await s.send('/mega-slam amend')
  await s.answer((dialog) => dialog.title.startsWith('Поправка прогона'),
    'Новый ответ на вопрос')
  await s.answer((dialog) => dialog.title === 'Вопрос', (dialog) => dialog.options[0])
  await s.answer((dialog) => dialog.title === 'Новый ответ', 'Путь Б')
}
export const architectHold: Rule[] = [
  {
    id: 'arch-hold', role: 'architect', has: ARCH_HEAD, hold: 'arch', max: 1, json: SPEC
  },
  { id: 'arch-resumed', role: 'architect', has: RESUMED, json: SPEC }
]
const secondTurn: Rule[] = [
  askFirst,
  {
    id: 'arch-second', role: 'architect', has: ANSWERS, hold: 'second', max: 1, json: SPEC
  },
  { id: 'arch-continued', role: 'architect', has: RESUMED, json: SPEC }
]
export async function toSecondTurn (s: Rpc): Promise<void> {
  s.play(secondTurn)
  await s.startRun()
  await s.pick('Какой путь выбрать?', 'Путь А')
  await s.held('second')
}
