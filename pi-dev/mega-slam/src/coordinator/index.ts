// cspell:ignore subagents
import { readFile } from 'node:fs/promises'
import type { Subagents } from '../core/rpc.ts'
import type { FinishHost } from '../core/run.ts'
import type { Coordinator, RunState } from '../core/state.ts'
// The data type of the outcome message: the code of the coordinator tells it apart.
export const OUTCOME_TYPE = 'mega-slam.outcome'
// pi-subagents refuses a peer request over 64 KiB with its JSON escapes and the data
// around the text; a Cyrillic or wider character takes up to three bytes.
const OUTCOME_CHARS = 12_000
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
    lastStageLines(ledger)
}
// The hook of the core on a done run, also on its reopening: the outcome goes once,
// unless a crash or a close comes between the send and the save, and a failed send
// waits for the next reopening. pi-subagents only queues the message: the coordinator
// takes it when its session is open.
export async function reportOutcome (host: FinishHost): Promise<void> {
  const coordinator = host.state.coordinator
  if (coordinator === undefined || coordinator.reported !== undefined) return
  const { runRel, runDir } = host.state
  let requestId: string
  try {
    const text = await outcomeText(runRel, host.ledger.path)
    // A controller closed meanwhile leaves the outcome to the reopened run.
    if (!host.open()) return
    requestId = await host.rpc.peerMessage(coordinator.sessionId, text,
      { type: OUTCOME_TYPE, version: 1, runRel, runDir })
  } catch (error) {
    await host.ledger.event('итог не поставлен в очередь координатору ' +
      `${coordinator.sessionId}: ${message(error)}`)
    return
  }
  await host.ledger.event('итог поставлен в очередь координатору ' +
    `${coordinator.sessionId} (${requestId})`)
  coordinator.reported = requestId
  await host.save()
}
