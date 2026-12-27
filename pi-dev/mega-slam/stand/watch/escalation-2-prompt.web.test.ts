// The stand scenario escalation 2 in pi-web,
// the body in ./escalation-1-prompt.rpc.test.ts.
import { web } from '../lib/harness.ts'
import { ESCALATION } from './helpers.ts'
import { promptFlow } from './escalation-1-prompt.rpc.test.ts'
web(
  import.meta.url,
  'escalation 2: the prompt of the moderator resumes the agent',
  promptFlow,
  ESCALATION
)
