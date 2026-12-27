// The stand scenario idle 18 in pi-web, the body in ./idle-18-long-tool.rpc.test.ts.
import { web } from '../lib/harness.ts'
import { IDLE } from './helpers.ts'
import { longTool } from './idle-18-long-tool.rpc.test.ts'
web(import.meta.url, 'idle 18: a tool of 240 s opens no episode', longTool, IDLE)
