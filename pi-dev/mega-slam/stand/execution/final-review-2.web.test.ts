// The stand scenario final-review 2 in pi-web, the body in ./final-review-1.tui.test.ts.
import { web } from '../lib/harness.ts'
import { finalReview } from './final-review-1.tui.test.ts'
web(
  import.meta.url,
  'final-review 2: a WARN of the academy is fixed and rechecked by a reviewer',
  async (s) => { await finalReview(s, 'WARN') }
)
