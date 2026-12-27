// The stand scenario core 7 in pi-web, the body in ./07-amend-waiting.rpc.test.ts.
import { web } from '../lib/harness.ts'
import { CORE } from './helpers.ts'
import { amendWaiting } from './07-amend-waiting.rpc.test.ts'
web(import.meta.url, 'core 7: an amendment while the architect waits', amendWaiting, CORE)
