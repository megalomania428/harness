import {
  createAssistantMessageEventStream, getSupportedThinkingLevels, type Api,
  type AssistantMessage, type AssistantMessageEventStream, type Model
} from '@earendil-works/pi-ai'
import type { ExtensionAPI, ModelRegistry } from '@earendil-works/pi-coding-agent'
// The model of the regulation session: Pi has no veto before a provider call, so a turn
// that slips past the input hook ends on this model without any network or provider.
export const NULL_PROVIDER = 'mega-slam'
export const NULL_MODEL = 'none'
export type ModelCatalog =
  Pick<ModelRegistry, 'find' | 'hasConfiguredAuth' | 'getAvailable'>
// A finished turn of one text, or of none, without usage: the turn of the null model
// and of the provider stub of the integration tests.
export function textTurn (model: Model<Api>, text?: string): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream()
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  const message: AssistantMessage = {
    role: 'assistant',
    content: text === undefined ? [] : [{ type: 'text', text }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } },
    stopReason: 'stop',
    timestamp: Date.now()
  }
  stream.push({ type: 'start', partial: message })
  stream.push({ type: 'done', reason: 'stop', message })
  stream.end()
  return stream
}
// pi-web accepts providers only while it loads the global extensions, so the provider is
// registered by the factory of the extension, never later.
export function registerNullProvider (pi: Pick<ExtensionAPI, 'registerProvider'>): void {
  pi.registerProvider(NULL_PROVIDER, {
    name: 'mega-slam',
    baseUrl: 'http://mega-slam.invalid', // DevSkim: ignore DS137138
    apiKey: 'mega-slam',
    api: 'mega-slam-none',
    streamSimple: (model) => textTurn(model),
    models: [{
      id: NULL_MODEL,
      name: 'mega-slam: no model turns',
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1000000,
      maxTokens: 1
    }]
  })
}
export interface ModelChoice {
  id: string
  thinking: string
}
// The model argument of pi-subagents: provider/id with the thinking level after a colon.
export function modelArgument (choice: ModelChoice): string {
  return `${choice.id}:${choice.thinking}`
}
// "provider/id:level" back into its parts; the id may hold slashes and colons, the level
// follows the last colon.
export function parseModelArgument (text: string): ModelChoice | undefined {
  const colon = text.lastIndexOf(':')
  if (colon <= 0 || !text.slice(0, colon).includes('/')) return undefined
  return { id: text.slice(0, colon), thinking: text.slice(colon + 1) }
}
function split (id: string): [string, string] | undefined {
  const slash = id.indexOf('/')
  if (slash <= 0 || slash === id.length - 1) return undefined
  return [id.slice(0, slash), id.slice(slash + 1)]
}
// A model is usable when Pi knows it, has credentials for its provider and supports the
// thinking level; returns the problem or undefined.
export function modelProblem (
  catalog: ModelCatalog, choice: ModelChoice
): string | undefined {
  const parts = split(choice.id)
  if (parts === undefined) return `${choice.id}: not provider/id`
  const model = catalog.find(parts[0], parts[1])
  if (model === undefined) return `${choice.id}: unknown to Pi`
  if (!catalog.hasConfiguredAuth(model)) return `${choice.id}: no credentials`
  const levels: string[] = getSupportedThinkingLevels(model)
  if (!levels.includes(choice.thinking)) {
    return `${choice.id}: thinking ${choice.thinking} is not one of ${levels.join(', ')}`
  }
  return undefined
}
// The models an agent may get, one line each with the levels Pi allows for it.
export function availableModels (catalog: ModelCatalog): string {
  const lines = catalog.getAvailable()
    .filter((model) => model.provider !== NULL_PROVIDER)
    .map((model) => `- ${model.provider}/${model.id}: ` +
      getSupportedThinkingLevels(model).join(', '))
  // A template refuses a blank field, and an empty list is a fact the moderator reports.
  return lines.length > 0 ? lines.join('\n') : '- (no models with credentials)'
}
