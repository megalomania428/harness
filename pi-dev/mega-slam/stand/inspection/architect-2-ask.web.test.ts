// The stand scenario architect 2 in pi-web, the body in ./architect-1-ask.tui.test.ts.
import { web } from '../lib/harness.ts'
import { askThenSpec } from './architect-1-ask.tui.test.ts'
web(
  import.meta.url, 'architect 2: the questions dialogs, the answer, the spec', askThenSpec
)
