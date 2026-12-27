// The stand scenario idle 17 in pi-web, the body in ./idle-17-episode.rpc.test.ts.
import { web } from '../lib/harness.ts'
import { IDLE } from './helpers.ts'
import { episodeOnce } from './idle-17-episode.rpc.test.ts'
web(import.meta.url, 'idle 17: an idle episode opens once and closes', episodeOnce, IDLE)
