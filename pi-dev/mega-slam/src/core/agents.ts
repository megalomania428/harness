// cspell:ignore subagents
import type { EventBus } from '@earendil-works/pi-coding-agent'
import { ROLES, type Role } from '../templates.ts'
import { isRecord } from './schema.ts'
export const REGISTER_EVENT = 'pi-subagents:runtime-agent-register:v1'
// The tool of the coordinator of a run; an agent coordinates none and would be refused.
export const COORDINATOR_TOOL = 'mega_slam'
// Agents never ask the human themselves: every question of the run goes through the
// regulation, where amendments and the coordinator see it. Tools that start or watch
// other agents are removed by pi-subagents in its children already.
export const EXCLUDED_TOOLS = ['ask_user', COORDINATOR_TOOL]
export function agentName (role: Role): string {
  return `mega-slam-${role}`
}
export interface Registration {
  readonly dispose: () => void
}
interface RegisterRequest {
  version: 1
  name: string
  definition: Record<string, unknown>
  result?: unknown
}
// The definitions live in the registry of pi-subagents of this Pi object only, so every
// runtime of the regulation session registers them again; resume does not need them.
export function registerAgents (events: EventBus): Registration[] {
  const registrations: Registration[] = []
  try {
    for (const role of ROLES) {
      const request: RegisterRequest = {
        version: 1,
        name: agentName(role),
        definition: {
          description: `mega-slam ${role}`,
          systemPrompt: `You are the ${role} agent of a mega-slam run. Every message ` +
            'is an assignment of the regulation: follow it and end the turn exactly as ' +
            'it says.',
          systemPromptMode: 'append',
          excludeTools: EXCLUDED_TOOLS,
          inheritProjectContext: true,
          inheritGlobalContext: true,
          inheritSkills: false
        }
      }
      events.emit(REGISTER_EVENT, request)
      registrations.push(registrationOf(request))
    }
  } catch (error) {
    for (const registration of registrations) registration.dispose()
    throw error
  }
  return registrations
}
function registrationOf (request: RegisterRequest): Registration {
  const result = request.result
  if (result === undefined) {
    throw new Error('pi-subagents is not installed or cannot register agents')
  }
  if (isRecord(result) && result.ok === true && isRecord(result.registration) &&
    typeof result.registration.dispose === 'function') {
    return result.registration as unknown as Registration
  }
  if (isRecord(result) && result.ok === false && result.error instanceof Error) {
    throw result.error
  }
  throw new Error(`pi-subagents refused the agent ${request.name}`)
}
