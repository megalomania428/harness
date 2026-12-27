// The stand scenario limits 4 in pi-web, the body in ./limits-3-amend.tui.test.ts.
import { web } from '../lib/harness.ts'
import { amendRound } from './limits-3-amend.tui.test.ts'
web(import.meta.url, 'limits 4: an amendment in round 1, the exit on v02', amendRound)
