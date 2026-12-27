// The stand scenario scouts 2 in pi-web, the body in ./scouts-1-rounds.tui.test.ts.
import { web } from '../lib/harness.ts'
import { SCOUTS } from './helpers.ts'
import { scoutRounds } from './scouts-1-rounds.tui.test.ts'
web(
  import.meta.url,
  'scouts 2: two scouts, the refused summary, the second round',
  scoutRounds,
  SCOUTS
)
