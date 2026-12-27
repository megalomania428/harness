// The stand scenario idle 21 in pi-web, the body in ./idle-21-interrupt.rpc.test.ts.
import { web } from '../lib/harness.ts'
import { IDLE } from './helpers.ts'
import { interruptNoPause } from './idle-21-interrupt.rpc.test.ts'
web(
  import.meta.url,
  'idle 21: an interrupt of the watcher is no pause',
  interruptNoPause,
  IDLE
)
