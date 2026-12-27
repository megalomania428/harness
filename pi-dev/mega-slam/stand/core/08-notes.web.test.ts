// The stand scenario core 8 in pi-web, the body in ./08-notes.rpc.test.ts.
import { web } from '../lib/harness.ts'
import { CORE } from './helpers.ts'
import { notes } from './08-notes.rpc.test.ts'
web(import.meta.url, 'core 8: notes by steer and with the next request', notes, CORE)
