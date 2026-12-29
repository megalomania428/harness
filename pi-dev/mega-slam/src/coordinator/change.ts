// cspell:ignore subagents
import { open, readdir, realpath } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { getAgentDir } from '@earendil-works/pi-coding-agent'
import type { ChannelHost, RunController } from '../core/run.ts'
import { isRecord } from '../core/schema.ts'
import type { Coordinator } from '../core/state.ts'
import { isFile } from '../paths.ts'
import { boundCoordinator, coordinatorText, unbind } from './index.ts'
import { coordinatorQuestions, supersede, withdrawSaved } from './questions.ts'
// The first line of a session file is short: its longest part is the working directory.
const HEADER_BYTES = 65_536
const NO_FILE = 'у новой сессии файла нет до первого ответа модели'
function message (error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
// The names in a directory; a missing one and a file have none.
async function namesIn (dir: string): Promise<string[]> {
  try {
    return await readdir(dir)
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException
    if (code === 'ENOENT' || code === 'ENOTDIR') return []
    throw error
  }
}
// The header of a session file; undefined for anything else.
export async function headerOf (
  path: string
): Promise<{ id: string, parentSession?: string } | undefined> {
  if (!await isFile(path)) return undefined
  const handle = await open(path)
  try {
    const { buffer, bytesRead } =
      await handle.read(Buffer.alloc(HEADER_BYTES), 0, HEADER_BYTES, 0)
    const line = buffer.toString('utf8', 0, bytesRead).split('\n', 1)[0]
    const header: unknown = JSON.parse(line)
    if (!isRecord(header) || header.type !== 'session' ||
      typeof header.id !== 'string') return undefined
    const { id, parentSession } = header
    return typeof parentSession === 'string' && parentSession !== ''
      ? { id, parentSession }
      : { id }
  } catch (error) {
    if (error instanceof SyntaxError) return undefined
    throw error
  } finally {
    await handle.close()
  }
}

// The files of a session in the session directory of the regulation and in the common
// tree of Pi, where every project has a directory; a file seen by two paths counts once.
async function filesOf (id: string, sessionDir: string): Promise<string[]> {
  const root = join(getAgentDir(), 'sessions')
  const projects = (await namesIn(root)).map((name) => join(root, name))
  const found = new Map<string, string>()
  for (const dir of new Set([resolve(sessionDir), ...projects])) {
    for (const name of await namesIn(dir)) {
      const path = join(dir, name)
      if (!name.endsWith(`_${id}.jsonl`) || (await headerOf(path))?.id !== id) continue
      const real = await realpath(path)
      if (!found.has(real)) found.set(real, path)
    }
  }
  return [...found.values()]
}
// The session a human names by its full id or by the absolute path of its file.
export async function findSession (
  argument: string, sessionDir: string
): Promise<Coordinator> {
  if (isAbsolute(argument)) {
    const sessionFile = resolve(argument)
    const sessionId = (await headerOf(sessionFile))?.id
    if (sessionId === undefined) {
      throw new Error(`${argument} – не файл сессии Pi или его нет; ${NO_FILE}`)
    }
    return { sessionId, sessionFile }
  }
  const files = await filesOf(argument, sessionDir)
  if (files.length === 0) {
    throw new Error(`сессия ${argument} не найдена: нужен её полный id или абсолютный ` +
      `путь к файлу; ${NO_FILE}`)
  }
  if (files.length > 1) {
    throw new Error(`у сессии ${argument} несколько файлов, укажи путь: ` +
      files.join(', '))
  }
  return { sessionId: argument, sessionFile: files[0] }
}
// A card about the run in another session: no turn of its model and nothing in the
// context of it. One try: a card that fails to send is only recorded in the ledger,
// under the given name.
export async function noteSession (
  host: ChannelHost, to: string, name: string, text: string, reason: string
): Promise<void> {
  if (!host.open()) return
  let line = `${name} ${to} поставлена в очередь`
  try {
    await host.rpc.peerNote(to, `${text} ${host.state.runRel}`,
      `${reason}\nжурнал: ${host.ledger.path}`)
  } catch (error) {
    line = `${name} ${to} не отправлена: ${message(error)}`
  }
  await host.ledger.event(line)
}
// same: the run is bound to that session, or to none, already. failed: the state is not
// saved; a change is undone then, while the drop of a gone coordinator stays in memory.
// refused: allowed turned the change down.
export type Change = 'changed' | 'same' | 'refused' | 'failed'
// Binds the run to another session or, without next, to none. The new binding is saved
// first, with the requests of the former coordinator to withdraw. The same work of the
// queue then starts beside it their cancel, the card of the former coordinator with the
// reason and a send of every open question set to the new one, with its corrections
// counted anew. Called outside the queue of the controller. allowed judges the bound
// coordinator in the work that changes it, so no other change comes between.
export async function changeCoordinator (
  host: ChannelHost, next: Coordinator | undefined, reason: string,
  allowed: (former: Coordinator | undefined) => boolean | Promise<boolean> = () => true
): Promise<Change> {
  // A coordinator whose session is gone leaves by the rule of its own and gets no card.
  const { state } = host
  const dropped = state.coordinator !== undefined &&
    await boundCoordinator(host) === undefined
  let result: Change = 'failed'
  await host.queued(async () => {
    const former = state.coordinator
    const same = former?.sessionId === next?.sessionId
    if (same || !await allowed(former)) {
      // Neither a repeat of a live binding nor a refusal cancels anything. The drop of a
      // gone coordinator may have met a refused save, so it is saved before its cancels.
      if (former === undefined && dropped) {
        await host.save()
        withdrawSaved(host)
      }
      result = same ? 'same' : 'refused'
      return
    }
    const { withdrawals } = state
    const peers = state.prompts.map((prompt) => prompt.peer)
    unbind(state)
    for (const prompt of state.prompts) delete prompt.peer
    if (next !== undefined) state.coordinator = next
    const restore = supersede(state)
    try {
      await host.save()
    } catch (error) {
      state.coordinator = former
      state.withdrawals = withdrawals
      for (const [index, prompt] of state.prompts.entries()) prompt.peer = peers[index]
      restore()
      throw error
    }
    result = 'changed'
    const open = state.prompts
      .filter((prompt) => prompt.questions !== undefined && prompt.reply === undefined)
    try {
      await host.ledger.event(`координатор: ${former?.sessionId ?? 'нет'} → ` +
        `${next === undefined ? 'нет' : `${next.sessionId} (${next.sessionFile})`}; ` +
        reason)
    } finally {
      host.outcomeDue?.()
      // Started before the queue goes on, so a change that follows supersedes the sends.
      withdrawSaved(host)
      if (former !== undefined) {
        host.detached(async () => {
          await noteSession(host, former.sessionId, 'запись об отвязке координатору',
            'Сессия отвязана от прогона', reason)
        })
      }
      if (next !== undefined) {
        for (const prompt of open) {
          host.detached(async () => { await coordinatorQuestions.asked(host, prompt) })
        }
      }
    }
  })
  return result
}
// /mega-slam coordinator: the binding without an argument, off unbinds, a session is
// bound. Gives the text for the human.
export async function coordinatorCommand (
  controller: RunController, argument: string, sessionDir: string
): Promise<string> {
  const state = controller.snapshot
  if (argument === '') return coordinatorText(state)
  const next = argument === 'off' ? undefined : await findSession(argument, sessionDir)
  if (next?.sessionId === state.sessionId) {
    throw new Error('сессия регламента не может быть координатором своего прогона')
  }
  const reason = next === undefined
    ? 'снят командой'
    : `новый координатор ${next.sessionId}`
  const result = await controller.coordinate(
    async (host) => await changeCoordinator(host, next, reason))
  if (result === 'failed') {
    throw new Error('координатор не изменён: состояние прогона не записано')
  }
  if (next === undefined) {
    return result === 'same'
      ? coordinatorText(state)
      : `mega-slam: координатор прогона ${state.runRel} снят`
  }
  return result === 'same'
    ? `mega-slam: сессия ${next.sessionId} уже привязана к прогону ${state.runRel}`
    : `mega-slam: координатор прогона ${state.runRel} – ${next.sessionId}`
}
