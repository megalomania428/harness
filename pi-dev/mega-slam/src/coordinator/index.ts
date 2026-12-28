// cspell:ignore subagents
import { readFile, stat } from 'node:fs/promises'
import { RpcError, type Subagents } from '../core/rpc.ts'
import type { FinishHost } from '../core/run.ts'
import type { Coordinator, RunState } from '../core/state.ts'
// The interview type of the outcome question: the code of the coordinator tells it apart.
export const OUTCOME_TYPE = 'mega-slam.outcome'
// pi-subagents refuses a peer request over 64 KiB with its JSON escapes and the data
// around the text; a Cyrillic or wider character takes up to three bytes.
const OUTCOME_CHARS = 12_000
// pi-subagents no longer holds such a question: answered, expired or unknown to it.
const SETTLED = new Set(['not_found', 'invalid_state'])
// The entry line of the core itself: a note of the human may end with the same words.
const STAGE_ENTRY = /^- \S+ этап \S+: вход$/
function message (error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
export interface Opener {
  coordinator?: Coordinator
  // The ledger line of the start about the coordinator.
  event: string
}
// The session that opened the regulation session by peer.open of pi-subagents is the
// coordinator of the run. Only pi-web opens peers; a failed read leaves the run without
// a coordinator rather than without a start.
export async function readOpener (rpc: Subagents, web: boolean): Promise<Opener> {
  if (!web) return { event: 'координатора нет: сессия регламента не в pi-web' }
  try {
    const opener = await rpc.peerOpener()
    if (opener === undefined) {
      return { event: 'координатора нет: сессию регламента открыли не через peer.open' }
    }
    return {
      coordinator: { sessionId: opener.sessionId, sessionFile: opener.sessionFile },
      event: `координатор: ${opener.sessionId} (${opener.sessionFile})`
    }
  } catch (error) {
    return { event: `координатор не прочитан: ${message(error)}` }
  }
}
export function coordinatorText (state: Readonly<RunState>): string {
  const coordinator = state.coordinator
  if (coordinator === undefined) {
    return `mega-slam: у прогона ${state.runRel} нет координатора`
  }
  return `mega-slam: координатор прогона ${state.runRel}\n` +
    `сессия: ${coordinator.sessionId}\nфайл: ${coordinator.sessionFile}`
}
// The ids a withdrawal is on its way for, per run state: parallel calls do not cancel one
// id twice at once.
const cancelling = new WeakMap<object, Set<string>>()
// Withdraws the questions of state.withdrawals and gives the ids cancelled now. A
// question pi-subagents settled leaves the list with a ledger line; one that failed
// otherwise stays there for the next question, outcome or reopening. A question gets
// into the list with the same save that closes it, so a restart withdraws it too. The
// calls to pi-subagents run outside the queue; the list changes in it, so an id added
// meanwhile stays.
export async function withdrawPending (host: FinishHost): Promise<Set<string>> {
  const busy = cancelling.get(host.state) ?? new Set<string>()
  cancelling.set(host.state, busy)
  const mine = (host.state.withdrawals ?? []).filter((id) => !busy.has(id))
  const done = new Set<string>()
  const cancelled = new Set<string>()
  for (const requestId of mine) busy.add(requestId)
  try {
    for (const requestId of mine) {
      if (!host.open()) break
      try {
        await host.rpc.peerCancel(requestId)
        cancelled.add(requestId)
        done.add(requestId)
        await host.ledger.event(`вопрос координатору отменён (${requestId})`)
      } catch (error) {
        if (error instanceof RpcError && SETTLED.has(error.code)) done.add(requestId)
        await host.ledger.event(
          `вопрос координатору ${requestId} не отменён: ${message(error)}`)
      }
    }
    if (done.size === 0) return cancelled
    await host.queued(async () => {
      const left = (host.state.withdrawals ?? []).filter((id) => !done.has(id))
      if (left.length > 0) host.state.withdrawals = left
      else delete host.state.withdrawals
      await host.save()
    })
  } finally {
    for (const requestId of mine) busy.delete(requestId)
  }
  return cancelled
}
// Only ENOENT tells a file is gone, as in pi-subagents: a storage that fails for a moment
// must not cost the run its coordinator.
async function fileGone (path: string): Promise<boolean> {
  try {
    await stat(path)
    return false
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
    throw error
  }
}
// A coordinator whose session file is gone – removed or archived – cannot answer: the
// run drops it, puts its open questions and the outcome it has not answered into
// state.withdrawals for withdrawPending, and asks by the form alone.
export async function boundCoordinator (
  host: FinishHost
): Promise<Coordinator | undefined> {
  const coordinator = host.state.coordinator
  if (coordinator === undefined) return coordinator
  try {
    if (!await fileGone(coordinator.sessionFile)) return coordinator
  } catch (error) {
    await host.ledger.event(`файл сессии координатора ${coordinator.sessionId} не ` +
      `проверен, привязка остаётся: ${message(error)}`)
    return coordinator
  }
  await host.queued(async () => {
    // Another check may have dropped it while this one waited for the queue.
    if (host.state.coordinator !== coordinator) return
    delete host.state.coordinator
    const open = host.state.withdrawals ?? []
    if (coordinator.reported !== undefined && coordinator.settled !== true) {
      open.push(coordinator.reported)
    }
    for (const prompt of host.state.prompts) {
      const peer = prompt.peer
      if (peer?.requestId === undefined) continue
      open.push(peer.requestId)
      peer.requestId = undefined
    }
    if (open.length > 0) host.state.withdrawals = open
    await host.save()
    await host.ledger.event(`координатор ${coordinator.sessionId} пропал: нет файла ` +
      `сессии ${coordinator.sessionFile}; привязка снята, вопросы – только формой`)
  })
  return host.state.coordinator
}
// The lines of the last stage from its entry on; a long text keeps its tail, where the
// end of the run is.
function lastStageLines (ledger: string): string {
  const lines = ledger.split('\n').filter((line) => line.startsWith('- '))
  let entry = 0
  for (const [index, line] of lines.entries()) {
    if (STAGE_ENTRY.test(line)) entry = index
  }
  const text = lines.slice(entry).join('\n')
  return text.length <= OUTCOME_CHARS ? text : `…${text.slice(-OUTCOME_CHARS)}`
}
async function outcomeText (runRel: string, ledgerPath: string): Promise<string> {
  const ledger = await readFile(ledgerPath, 'utf8')
  return `mega-slam: прогон ${runRel} завершён\nжурнал: ${ledgerPath}\n\n` +
    `${lastStageLines(ledger)}\n\nПодтверди получение ответом {"ack": true}: регламент ` +
    'запишет его в журнал.'
}
// The hook of the core on a done run, also on its reopening: the outcome goes once as a
// question that wakes the coordinator, unless a crash or a close comes between the send
// and the save, and a failed send waits for the next reopening. Its answer goes to the
// ledger only.
export async function reportOutcome (host: FinishHost): Promise<void> {
  // A coordinator gone after the outcome loses it here too, not only on a reopening.
  await boundCoordinator(host)
  await withdrawPending(host)
  const bound = host.state.coordinator
  if (bound === undefined || bound.reported !== undefined) return
  const { runRel, runDir } = host.state
  let coordinator: Coordinator | undefined
  let requestId: string
  try {
    const text = await outcomeText(runRel, host.ledger.path)
    // Checked right before the request: the file may go during the cancels.
    coordinator = await boundCoordinator(host)
    if (coordinator === undefined) {
      await withdrawPending(host)
      return
    }
    // A controller closed meanwhile leaves the outcome to the reopened run.
    if (!host.open()) return
    requestId = await host.rpc.peerAsk(coordinator.sessionId, text,
      { type: OUTCOME_TYPE, version: 1, runRel, runDir })
  } catch (error) {
    await host.ledger.event('итог не отправлен координатору ' +
      `${bound.sessionId}: ${message(error)}`)
    return
  }
  await host.ledger.event(
    `итог отправлен координатору ${coordinator.sessionId} (${requestId})`)
  coordinator.reported = requestId
  await host.save()
}
