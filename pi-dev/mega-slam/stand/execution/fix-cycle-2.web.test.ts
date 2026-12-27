// The stand scenario fix-cycle 2 in pi-web, the body in ./fix-cycle-1.tui.test.ts.
import { web } from '../lib/harness.ts'
import { fixCycle } from './fix-cycle-1.tui.test.ts'
web(
  import.meta.url,
  'fix-cycle 2: a spec of fixes goes through the fixer to the accept',
  fixCycle
)
