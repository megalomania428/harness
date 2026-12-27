// The stand scenario executor-run 2 in pi-web, the body in ./executor-run-1.tui.test.ts.
import { web } from '../lib/harness.ts'
import { executorRun } from './executor-run-1.tui.test.ts'
web(
  import.meta.url,
  'executor-run 2: the executor launched to its checked report',
  executorRun
)
