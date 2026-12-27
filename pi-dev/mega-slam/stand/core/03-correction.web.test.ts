// The stand scenario core 3 in pi-web, the body in ./03-correction.rpc.test.ts.
import { web } from '../lib/harness.ts'
import { CORE } from './helpers.ts'
import { correction } from './03-correction.rpc.test.ts'
web(
  import.meta.url,
  'core 3: an answer out of schema goes back to the moderator',
  correction,
  CORE
)
