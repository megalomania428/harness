// The stand scenario core 5 in pi-web, the body in ./05-questions.tui.test.ts.
import { web } from '../lib/harness.ts'
import { CORE } from './helpers.ts'
import { questions } from './05-questions.tui.test.ts'
web(import.meta.url, 'core 5: questions of an agent as a form', questions, CORE)
