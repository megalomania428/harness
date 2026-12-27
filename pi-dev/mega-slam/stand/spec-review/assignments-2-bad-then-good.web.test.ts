// The stand scenario assignments 2 in pi-web,
// the body in ./assignments-1-bad-then-good.tui.test.ts.
import { web } from '../lib/harness.ts'
import { badThenGood } from './assignments-1-bad-then-good.tui.test.ts'
web(import.meta.url, 'assignments 2: a bad review file goes back once', badThenGood)
