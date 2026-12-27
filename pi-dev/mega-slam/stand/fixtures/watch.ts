// The fixture watcher of the watch scenarios: the mark file names the agent to
// interrupt; "exit" after the key kills the process once the interrupt is out, before
// its completion is handled, so the restart finds the interrupted turn by status. The
// stand copies it into a copy of the package and adds it to the watchers.
import { existsSync, readFileSync, rmSync } from 'node:fs'
import type { Watcher } from '../../src/core/run.ts'
export const STAND_MARK = '/tmp/stand-watch-interrupt'
export function standWatch (): Watcher {
  return {
    periodMs: 2000,
    tick: async (host) => {
      if (!existsSync(STAND_MARK)) return
      const [key, mode] = readFileSync(STAND_MARK, 'utf8').trim().split(/\s+/)
      rmSync(STAND_MARK)
      const done = await host.interrupt(key)
      await host.ledger.event(`стенд: interrupt ${key}: ${String(done)}`)
      if (done && mode === 'exit') process.kill(process.pid, 'SIGKILL')
    }
  }
}
