// The stand scenario core 9 in pi-web, the body in ./09-amend-committed.rpc.test.ts.
import { web } from '../lib/harness.ts'
import { CORE } from './helpers.ts'
import { amendCommitted } from './09-amend-committed.rpc.test.ts'
web(
  import.meta.url,
  'core 9: an amendment after the commit is refused',
  amendCommitted,
  CORE
)
