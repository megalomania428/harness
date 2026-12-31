import type { PeerItem, RunState } from '../core/state.ts'
// The interview type of a stall: the code of the coordinator tells it apart.
export const STALL_TYPE = 'mega-slam.stall'
// The reason of a pause may hold the whole output of a failed command.
const TITLE_CHARS = 2000
// Every run opens this form at its start, before the human has left: it is no stall.
export function isSetupForm (item: PeerItem): boolean {
  const target = item.target
  return item.questions === undefined && target?.kind === 'stage' &&
    target.stage === 'setup' && target.tag === 'confirm'
}
function titleOf (item: PeerItem): string {
  return [...item.title].slice(0, TITLE_CHARS).join('')
}
export function stallInterview (
  state: Readonly<RunState>, item: PeerItem
): Record<string, unknown> {
  const { runRel, runDir } = state
  const stall = item.target === undefined ? 'pause' : 'form'
  return { type: STALL_TYPE, version: 1, runRel, runDir, stall, title: titleOf(item) }
}
export function stallText (
  state: Readonly<RunState>, item: PeerItem, ledgerPath: string
): string {
  const paused = item.target === undefined
  const what = paused ? titleOf(item) : `форма этапа «${titleOf(item)}» ждёт ответа`
  const advice = paused
    ? 'Причина – в журнале. Паузу снимает тул mega_slam, action "continue"; если ' +
      'решать должен человек, передай ему.'
    : `Ответить на форму может только человек в сессии регламента ${state.sessionId}, ` +
      'отложенную форму открывает /mega-slam answer: передай ему.'
  return `mega-slam: прогон ${state.runRel} стоит\n${what}\nжурнал: ${ledgerPath}\n\n` +
    `${advice}\n\nПодтверди получение ответом {"ack": true}. Когда стоянка кончится, ` +
    'регламент отзовёт неотвеченный вопрос сам.'
}
