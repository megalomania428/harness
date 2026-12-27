// The stand scenario limits 2 in pi-web, the body in ./limits-1-disputed.tui.test.ts.
import { web } from '../lib/harness.ts'
import { disputed } from './limits-1-disputed.tui.test.ts'
web(import.meta.url, 'limits 2: DISPUTED, the consultation, the exit', disputed)
