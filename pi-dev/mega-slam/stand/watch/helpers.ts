// cspell:ignore ПРОМПТ
// The shared parts of the scenarios of the watchers, from the stands of
// 20261224-04-idle-watch (idle 17–22) and 20261224-07-moderator-escalation
// (escalation 1–4): idle episodes, the escalation to the moderator, interrupts and
// restarts. They run on the fixture stage with idle_minutes 3, the threshold the code
// allows at least; the idle ones also take the fixture watcher that interrupts by a
// mark file. The scenario files hold the scenario bodies.
import {
  ARCH_HEAD, IDLE_HEAD, RESUMED, type Call, type Options, type Session, standSetup
} from '../lib/harness.ts'
import type { Rule } from '../lib/provider.ts'
export const IDLE: Options = {
  registry: 'core', watch: true, setup: standSetup({ idle: 3 })
}
export const ESCALATION: Options = { registry: 'core', setup: standSetup({ idle: 3 }) }
export const MARK = '/tmp/stand-watch-interrupt'
export const SPEC = {
  action: 'spec', spec_path: '/tmp/stand-spec.md', sha256: '0'.repeat(64)
}
// After the stage waits, a repeated escalation of the same episode would come within
// the next periods of the watchers of 30 s.
export const QUIET_MS = 40_000
export const countOf = (text: string, pattern: RegExp): number =>
  (text.match(pattern) ?? []).length
const lines = (s: Session, part: string): string[] =>
  s.ledger().split('\n').filter((line) => line.includes(part))
export const episodeLines = (s: Session): string[] => lines(s, 'простой: architect')
export const closeLines = (s: Session): string[] =>
  lines(s, 'простой окончен: architect')
// The watcher writes the ledger line of an episode before it saves the episode.
export async function settledEpisodes (s: Session, keys: string[]): Promise<void> {
  const wanted = JSON.stringify(keys)
  await s.settled(`the episodes ${wanted} in state.json`, (state) =>
    JSON.stringify(Object.keys(state.watch?.episodes ?? {})) === wanted, 60_000)
}
export const lastUser = (s: Session, role: string): string =>
  s.calls().filter((call) => call.role === role).at(-1)?.lastUser ?? ''
// The escalation of an idle episode: the moderator answers wait every time.
export const idleWait: Rule = {
  id: 'mod-idle-wait',
  role: 'moderator',
  has: IDLE_HEAD,
  json: { decision: 'wait', reason: 'стенд: подождать' }
}
export const archHold: Rule = {
  id: 'arch-hold', role: 'architect', has: ARCH_HEAD, hold: 'arch', max: 1, json: SPEC
}
export const idleHold: Rule[] = [
  archHold,
  { id: 'arch-resumed', role: 'architect', has: RESUMED, json: SPEC },
  idleWait
]
export async function openEpisode (s: Session): Promise<void> {
  s.play(idleHold)
  await s.startRun()
  await s.held('arch')
  const heldAt = Date.now()
  await s.until('the idle episode', () => episodeLines(s).length > 0, 330_000)
  const after = String(Math.round((Date.now() - heldAt) / 1000))
  console.log(`EPISODE opened ${after} s after the hold:`, episodeLines(s)[0])
}
export const askLines = (s: Session): string[] => s.ledger().split('\n').filter((line) =>
  /эскалация: architect\S*, запуск \S+, модератору сводка 5 ходов/.test(line))
// A finished turn with a tool call and the usage of a provider with a prompt cache,
// then the hold: the summary of the moderator shows the context with the cached
// tokens.
export const CACHE_USAGE = { input: 6, output: 40, cacheRead: 20000, cacheWrite: 4994 }
const toolTurn: Rule[] = [
  {
    id: 'arch-tool',
    role: 'architect',
    has: ARCH_HEAD,
    phase: 'start',
    max: 1,
    tool: { name: 'bash', args: { command: 'true' } },
    usage: CACHE_USAGE
  },
  {
    id: 'arch-hold',
    role: 'architect',
    has: ARCH_HEAD,
    phase: 'after',
    hold: 'arch',
    max: 1,
    json: SPEC
  }
]
export const MARKER = 'ПРОМПТ-МАРКЕР'
export const REMINDER = 'Заверши прерванное задание и закончи ход ответом по его схеме.'
export const promptRule: Rule = {
  id: 'mod-prompt',
  role: 'moderator',
  has: IDLE_HEAD,
  json: { decision: 'prompt', reason: 'стенд: агент завис', prompt: MARKER }
}
export const markerAnswer: Rule = {
  id: 'arch-marker', role: 'architect', has: MARKER, json: SPEC
}
export const agentCalls = (s: Session): Call[] =>
  s.calls().filter((call) => call.role === 'architect')
export const moderatorIdle = (s: Session): Call[] => s.calls()
  .filter((call) => call.role === 'moderator' && call.lastUser.includes(IDLE_HEAD))
export async function escalate (s: Session, extra: Rule[]): Promise<void> {
  s.play([...extra, ...toolTurn, markerAnswer])
  await s.startRun()
  await s.held('arch')
  const heldAt = Date.now()
  await s.until('the escalation line', () => askLines(s).length > 0, 480_000)
  const after = String(Math.round((Date.now() - heldAt) / 1000))
  console.log(`ESCALATION ${after} s after the hold:`, askLines(s)[0])
}
