// cspell:ignore subagents
import { stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { PeerMessage, Subagents } from '../core/rpc.ts'
import type { ChannelHost } from '../core/run.ts'
import { loadState, type Coordinator, type RunState } from '../core/state.ts'
import { envDefault } from '../paths.ts'
import { DEFAULT_SPECS_REPO } from '../run-dir.ts'
import { changeCoordinator, headerOf, noteSession, type Change } from './change.ts'

// The type of the message a fork sends to the code of the regulation session.
export const ATTACH_TYPE = 'mega-slam.attach'

function message (error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// /mega-slam attach in a session without a run: asks the regulation session of the run
// to bind this one. Gives the text for the human; the decision comes later as a card.
export async function attachCommand (rpc: Subagents, argument: string): Promise<string> {
  if (argument === '') {
    throw new Error('укажи прогон: /mega-slam attach <путь прогона от каталога спек ' +
      'или абсолютный>')
  }
  const runDir = resolve(envDefault('SPECS_REPO', DEFAULT_SPECS_REPO), argument)
  let state: RunState
  try {
    state = await loadState(runDir)
  } catch (error) {
    throw new Error(`прогон ${argument} не прочитан: ${message(error)}`, { cause: error })
  }
  const { runRel, sessionId } = state
  await rpc.peerMessage(sessionId, `Привязать сессию к прогону ${runRel}`,
    { type: ATTACH_TYPE, version: 1, runRel, runDir })
  return `mega-slam: запрос привязки к прогону ${runRel} отправлен, ответ придёт ` +
    'карточкой; закрытая сессия регламента ответит, когда её откроют'
}

// Why pi-subagents read the chain of parents no further.
const CHAIN_BREAKS: Record<string, string> = {
  limit: 'она длиннее 32 звеньев',
  missing: 'файла предка нет',
  unreadable: 'файл предка не читается',
  cycle: 'она замкнута'
}

// pi-subagents reads no more parents either.
const MAX_PARENTS = 32

interface Chain {
  parents: string[]
  chainBreak?: string
}

async function isGone (path: string): Promise<boolean> {
  try {
    await stat(path)
    return false
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
    throw error
  }
}

// The chain as the session files name it now: a session may be detached while its
// request waits. undefined: the sender has no file.
async function chainOf (sessionFile: string): Promise<Chain | undefined> {
  if (await isGone(sessionFile)) return undefined
  let header = await headerOf(sessionFile)
  if (header === undefined) {
    throw new Error(`${sessionFile} не читается как файл сессии Pi`)
  }
  const parents: string[] = []
  const seen = new Set([sessionFile])
  while (header.parentSession !== undefined) {
    const path: string = header.parentSession
    if (parents.length === MAX_PARENTS) return { parents, chainBreak: 'limit' }
    if (seen.has(path)) return { parents, chainBreak: 'cycle' }
    seen.add(path)
    try {
      if (await isGone(path)) return { parents, chainBreak: 'missing' }
      header = await headerOf(path)
    } catch {
      return { parents, chainBreak: 'unreadable' }
    }
    if (header === undefined) return { parents, chainBreak: 'unreadable' }
    parents.push(header.id)
  }
  return { parents }
}

function refusalOf (
  former: Coordinator | undefined, sessionId: string, chainBreak: string | undefined
): string {
  if (former === undefined) {
    return 'у прогона нет координатора; привязать сессию можно командой ' +
      `/mega-slam coordinator ${sessionId} в сессии регламента`
  }
  if (chainBreak === undefined) {
    return `сессия не потомок координатора ${former.sessionId}`
  }
  return `родство с координатором ${former.sessionId} не проверено, цепочка родителей ` +
    `оборвана: ${CHAIN_BREAKS[chainBreak] ?? chainBreak}; ` +
    (chainBreak === 'unreadable' ? 'повтори команду или ' : '') + 'привяжи сессию ' +
    `командой /mega-slam coordinator ${sessionId} в сессии регламента`
}

// A message to the code of the regulation session. Only a descendant of the coordinator
// is bound: the parents come from the session files, so the words of the sender decide
// nothing. Called outside the queue of the controller. A request a close
// cut short is handled again by the next controller, so every step bears a repeat.
export async function attachRequested (
  host: ChannelHost, request: PeerMessage
): Promise<void> {
  const { state } = host
  const { data, sender } = request
  if (data.type !== ATTACH_TYPE || data.version !== 1 ||
    data.runDir !== state.runDir) return
  const { sessionId, sessionFile } = sender
  let refusal = 'состояние прогона не записано'
  let result: Change = 'failed'
  // Runs in the work of the queue, so a session detached while its request waited is
  // seen. A thrown error would pause the run there, so it is a refusal too.
  const descends = async (former: Coordinator | undefined): Promise<boolean> => {
    try {
      const now = await chainOf(sessionFile)
      // The coordinator has to be in the chain of now and in that of the delivery.
      const lacking = [now, sender].find((chain) => chain !== undefined &&
        former !== undefined && !chain.parents.includes(former.sessionId))
      if (former !== undefined && lacking === undefined) return true
      refusal = refusalOf(former, sessionId, lacking?.chainBreak)
    } catch (error) {
      refusal = `запрос не обработан: ${message(error)}`
    }
    return false
  }
  // Whatever fails here, the fork gets an answer.
  try {
    result = await changeCoordinator(host, { sessionId, sessionFile },
      `новый координатор ${sessionId} привязан командой attach`, descends)
  } catch (error) {
    refusal = `запрос не обработан: ${message(error)}`
  }
  if (!host.open()) return
  // A refusal and a repeat leave the run as it is, so a ledger the disk refuses must
  // not pause it over them.
  const record = async (write: Promise<void>): Promise<void> => {
    await write.catch((error: unknown) => {
      if (result !== 'refused' && result !== 'same') throw error
    })
  }
  const card = async (text: string, reason: string): Promise<void> => {
    await record(noteSession(host, sessionId, 'запись о привязке сессии', text, reason))
  }
  if (result === 'changed') {
    await card('Сессия привязана к прогону', 'вопросы и итог прогона приходят сюда')
  } else if (result === 'same') {
    await card('Сессия уже привязана к прогону', 'ничего не изменилось')
  } else {
    try {
      await record(host.ledger.event(
        `сессия ${sessionId} (${sessionFile}) не привязана командой attach: ${refusal}`))
    } finally {
      await card('Сессия не привязана к прогону', refusal)
    }
  }
}
