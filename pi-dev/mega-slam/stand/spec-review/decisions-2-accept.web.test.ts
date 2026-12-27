// The stand scenario decisions 2 in pi-web, the body in ./decisions-1-accept.tui.test.ts.
import { web } from '../lib/harness.ts'
import { accept } from './decisions-1-accept.tui.test.ts'
web(import.meta.url, 'decisions 2: the architect accepts a remark with a version', accept)
