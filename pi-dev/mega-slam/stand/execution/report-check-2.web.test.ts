// The stand scenario report-check 2 in pi-web, the body in ./report-check-1.tui.test.ts.
import { web } from '../lib/harness.ts'
import { reportCheck } from './report-check-1.tui.test.ts'
web(import.meta.url, 'report-check 2: a report without logs goes back', reportCheck)
