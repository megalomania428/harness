// The stand scenario core 4 in pi-web, the body in ./04-reopen-moderator.rpc.test.ts.
import { web } from '../lib/harness.ts'
import { CORE } from './helpers.ts'
import { reopenModerator } from './04-reopen-moderator.rpc.test.ts'
web(
  import.meta.url,
  'core 4: the session reopens in the turn of the moderator',
  reopenModerator,
  CORE
)
