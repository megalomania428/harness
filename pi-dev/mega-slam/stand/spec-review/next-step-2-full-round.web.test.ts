// The stand scenario next-step 2 in pi-web,
// the body in ./next-step-1-full-round.tui.test.ts.
import { web } from '../lib/harness.ts'
import { fullRound } from './next-step-1-full-round.tui.test.ts'
web(import.meta.url, 'next-step 2: a full round, a recheck, the exit', fullRound)
