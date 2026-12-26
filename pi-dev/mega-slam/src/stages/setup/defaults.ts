// cspell:ignore luna terra astra haiku fable zai
import type { ModelChoice } from '../../core/models.ts'
import type { ModelRole } from '../../core/state.ts'
export const DEFAULT_IDLE_MINUTES = 5
function choice (id: string, thinking: string): ModelChoice {
  return { id, thinking }
}
const SONNET = 'anthropic/claude-sonnet-5-5'
const SOL = 'openai-codex/gpt-6.2-sol'
const TERRA = 'openai-codex/gpt-6.1-terra'
const LUNA = 'openai-codex/gpt-6-luna'
const HAIKU = 'anthropic/claude-haiku-5-5'
// The roles of SKILL.md of the skill variants at the source commit of trace.json; the
// variants 03, 05 and 06 share them, 04 runs the executor at high. The two more
// experts are the choice of the task of the regulation core.
const ROLES: Omit<Record<ModelRole, ModelChoice[]>, 'architect'> = {
  scout: [choice(SONNET, 'medium'), choice(SOL, 'medium'), choice(TERRA, 'max')],
  reviewer: [choice(LUNA, 'max'), choice(TERRA, 'medium'), choice(HAIKU, 'high'),
    choice('zai/glm-5.3-flash', 'low')],
  expert: [choice('anthropic/claude-fable-5-2', 'high'),
    choice('openai-codex/gpt-6.3-astra', 'high'),
    choice('openai-codex/gpt-6-astra', 'high'),
    choice('openai-codex/gpt-6.2-astra', 'high')],
  executor: [choice(SONNET, 'medium'), choice(SOL, 'medium')],
  fixer_simple: [choice(HAIKU, 'max'), choice(LUNA, 'max')],
  fixer_complex: [choice(SONNET, 'medium'), choice(SOL, 'medium')]
}
// The skill has no architect: the orchestrator was the session itself, so the model of
// the regulation session takes its place.
export function defaultModels (
  variant: string, architect: ModelChoice
): Record<ModelRole, ModelChoice[]> {
  const executor = variant === '04'
    ? ROLES.executor.map((item) => ({ ...item, thinking: 'high' }))
    : ROLES.executor
  return { architect: [architect], ...ROLES, executor }
}
