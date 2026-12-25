// cspell:ignore subagents промпт промптом тулов тулы unqueue
import type { RunActivity, RunTurns, TurnTool } from '../core/rpc.ts'
import type { WatchHost, Watcher } from '../core/run.ts'
import type { AgentRecord, Escalation, IdleEpisode } from '../core/state.ts'
import { DEFAULT_IDLE_MINUTES } from '../stages/setup/defaults.ts'
import { owedRun, PROBE_MS, WATCH_PERIOD_MS, within } from './index.ts'
// The turns of the first summary and of each answer details; details after the last
// depth counts as wait.
const DEPTHS = [5, 15, 50]
const PURPOSE = 'watch:idle:'
const REMINDER = 'Заверши прерванное задание и закончи ход ответом по его схеме.'
// The text of a turn in the summary: fifty full texts would bury its tools.
const TEXT_LIMIT = 300
const ARGS_LIMIT = 200
interface IdleAnswer {
  decision: 'wait' | 'details' | 'prompt'
  reason: string
  prompt?: string
}
function message (error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
function either (value: string, fallback: string): string {
  return value !== '' ? value : fallback
}
function oneLine (text: string, limit: number): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > limit ? `${line.slice(0, limit)}…` : line
}
function escalations (host: WatchHost): Record<string, Escalation> {
  return host.state.watch?.escalations ?? {}
}
// Changes the escalation in memory; the caller saves it.
function setEscalation (
  host: WatchHost, key: string, escalation: Escalation | undefined
): void {
  const rest = Object.entries(escalations(host)).filter(([name]) => name !== key)
  const all: Array<[string, Escalation]> =
    escalation === undefined ? rest : [...rest, [key, escalation]]
  host.state.watch = {
    ...host.state.watch,
    episodes: host.state.watch?.episodes ?? {},
    escalations: Object.fromEntries(all)
  }
}
async function dropEscalation (host: WatchHost, key: string): Promise<void> {
  setEscalation(host, key, undefined)
  await host.save()
}
// The episode asks the moderator again once it outlasts the threshold from now.
async function waitAgain (
  host: WatchHost, key: string, escalation: Escalation
): Promise<void> {
  setEscalation(host, key, {
    ...escalation, status: 'waiting', at: host.now().toISOString()
  })
  await host.save()
}
function limitOf (host: WatchHost): number {
  return (host.state.setup?.idle_minutes ?? DEFAULT_IDLE_MINUTES) * 60_000
}
// Whole minutes since the start of the episode, the threshold when the start is broken.
function idleMinutes (host: WatchHost, episode: IdleEpisode): string {
  const minutes = Math.floor((host.now().getTime() - Date.parse(episode.start)) / 60_000)
  return String(Number.isNaN(minutes) ? limitOf(host) / 60_000 : Math.max(minutes, 1))
}
function toolLine (tool: TurnTool): string {
  const time = tool.durationMs === undefined
    ? 'время неизвестно'
    : tool.approximate
      ? `не дольше ${String(tool.durationMs)} мс, приблизительно: параллельные тулы`
      : `${String(tool.durationMs)} мс`
  return `  - ${tool.name}(${oneLine(tool.args, ARGS_LIMIT)}) – ` +
    `${either(tool.outcome, 'исход неизвестен')}, ${time}`
}
// The context of a turn is its whole input: a provider with a prompt cache counts only
// the uncached part as input. Its growth from turn to turn shows the growth of the
// context.
function turnLines (turns: RunTurns): string[] {
  const shown = `${String(turns.items.length)} из ${String(turns.total)}`
  const lines = [`Ходы: последние ${shown}`]
  let context: number | undefined
  for (const turn of turns.items) {
    const { input, output, cacheRead, cacheWrite } = turn.tokens
    const size = input + cacheRead + cacheWrite
    const growth = context === undefined
      ? ''
      : ` (${size >= context ? '+' : ''}${String(size - context)})`
    context = size
    lines.push(`- ход ${String(turn.number)}, ${either(turn.startedAt, '?')} – ` +
      `${either(turn.endedAt, '?')}, ${either(turn.stopReason, 'без итога')}, ` +
      `токены: контекст ${String(size)}${growth}, из кэша ${String(cacheRead)}, ` +
      `выход ${String(output)}`)
    if (turn.text !== '') lines.push(`  текст: ${oneLine(turn.text, TEXT_LIMIT)}`)
    lines.push(...turn.tools.map(toolLine))
    if (turn.toolsTruncated) lines.push('  - список тулов обрезан')
  }
  return lines
}
type Probes = [PromiseSettledResult<RunActivity>, PromiseSettledResult<RunTurns>]
// Status and turns at once: a probe holds the queue of the controller for one limit at
// most. No depth reads the status alone.
async function probe (
  host: WatchHost, record: AgentRecord, depth?: number
): Promise<Probes> {
  const session = record.sessionKey ?? ''
  return await Promise.allSettled([
    within(host.rpc.activity(session), PROBE_MS),
    depth === undefined
      ? Promise.reject(new Error('ходы не запрошены'))
      : within(host.rpc.turns(session, depth), PROBE_MS)
  ])
}
// probes: what the caller has just read along with the turns of this depth.
async function summary (
  host: WatchHost, record: AgentRecord, episode: IdleEpisode, depth: number,
  note: string, probes?: Probes
): Promise<string> {
  const lines = [
    `Агент: ${record.key}; роль: ${record.role}; модель: ${record.model}`,
    `Задание: ${record.pending?.assignmentPath ?? 'нет'} ` +
      `(${record.pending?.purpose ?? 'нет'})`
  ]
  if (note !== '') lines.unshift(`Подробнее по запросу модератора: ${note}`)
  const [activity, turns] = probes ?? await probe(host, record, depth)
  if (activity.status === 'fulfilled') {
    const value = activity.value
    lines.push(`Состояние: запуск ${episode.runId} ${value.state}, сессия ` +
      `${either(value.session, 'нет данных')}, последняя активность ` +
      `${either(value.lastActivityAt, 'нет')}, открытых тулов ` +
      `${String(value.openTools)}, без хода с ${episode.start}`)
  } else {
    lines.push(`Состояние: status не удался: ${message(activity.reason)}; без хода с ` +
      episode.start)
  }
  if (turns.status === 'fulfilled') {
    lines.push(...turnLines(turns.value))
  } else {
    lines.push(`Ходы недоступны: ${message(turns.reason)}`)
  }
  return lines.join('\n')
}
// The line goes to the ledger before the state; the request reaches state.json with
// the escalation in one save.
async function ask (
  host: WatchHost, record: AgentRecord, episode: IdleEpisode, escalation: Escalation,
  note = '', probes?: Probes
): Promise<void> {
  const text = await summary(host, record, episode, escalation.turns, note, probes)
  await host.ledger.event(`эскалация: ${record.key}, запуск ${episode.runId}, ` +
    `модератору сводка ${String(escalation.turns)} ходов`)
  setEscalation(host, record.key, escalation)
  await host.request({
    role: 'moderator',
    model: host.state.sessionModel,
    template: { stage: 'watch', name: 'moderator-idle' },
    data: {
      idle: idleMinutes(host, episode),
      agent: `${record.key} (роль ${record.role})`,
      summary: text
    },
    purpose: `${PURPOSE}${record.key}`
  })
}
function moderatorStopped (host: WatchHost): boolean {
  return Object.values(host.state.agents).some((item) =>
    item.role === 'moderator' && (item.retired === true || item.intent === 'retire'))
}
// The request about the agent is still queued, out to the moderator or answered.
function asked (host: WatchHost, key: string): boolean {
  const purpose = `${PURPOSE}${key}`
  return (host.state.outbox ?? []).some((effect) =>
    effect.kind === 'request' && effect.spec.purpose === purpose) ||
    Object.values(host.state.agents).some((item) => item.pending?.purpose === purpose) ||
    host.state.inbox?.answer.purpose === purpose
}
// Takes the request about the agent off the queue; true when it was still there.
function unqueue (host: WatchHost, key: string): boolean {
  const purpose = `${PURPOSE}${key}`
  const outbox = host.state.outbox ?? []
  const kept = outbox.filter((effect) =>
    effect.kind !== 'request' || effect.spec.purpose !== purpose)
  if (kept.length === outbox.length) return false
  host.state.outbox = kept
  return true
}
// Activity after the start of the episode, which the watch may not have seen yet,
// means the agent went on by itself.
function wentOn (activity: RunActivity, escalation: Escalation): boolean {
  return activity.state !== 'running' ||
    Date.parse(activity.lastActivityAt) > Date.parse(escalation.start)
}
// The interrupt of a pause, not the agent, ended or is ending the idle turn; the core
// resumes it on continue, so its state alone decides, without a status.
function heldByPause (record: AgentRecord, runId: string): boolean {
  const pending = record.pending
  return pending?.runId === runId &&
    (pending.interrupted === true || pending.pauseFor === runId)
}
// The agent went on by itself. An episode the watch has not closed yet, say after a
// failed poll, keeps the escalation as a wait: dropped, it would ask again at once.
async function movedOn (
  host: WatchHost, key: string, escalation: Escalation, refused: string
): Promise<void> {
  await host.ledger.event(`эскалация: ${key}: агент продолжил сам, ${refused}`)
  const episode = host.state.watch?.episodes[key]
  if (episode?.runId === escalation.runId && episode.start === escalation.start) {
    await waitAgain(host, key, escalation)
    return
  }
  await dropEscalation(host, key)
}
// Ends the escalations their episode, answer or turn left behind; a wait past the
// threshold asks the moderator again with a fresh summary.
async function settle (
  host: WatchHost, key: string, escalation: Escalation
): Promise<void> {
  const record = host.state.agents[key]
  const episode = host.state.watch?.episodes[key]
  if (escalation.status === 'asked') {
    // A queued request of a closed episode would cost the moderator a turn on a stale
    // summary; a request already out waits for its answer.
    const open = episode?.runId === escalation.runId && episode.start === escalation.start
    if (!open && unqueue(host, key)) {
      await host.ledger.event(`эскалация: ${key}: эпизод закрыт, запрос модератору снят`)
      await dropEscalation(host, key)
      return
    }
    if (asked(host, key)) return
    if (open && moderatorStopped(host)) {
      // The stop took the queued request off: told once, as for a stop before the ask.
      await host.ledger.event(`эскалация: ${key}, запуск ${escalation.runId}: ` +
        'модератор остановлен, эскалации нет')
      setEscalation(host, key, {
        ...escalation, status: 'waiting', at: host.now().toISOString(), stopped: true
      })
      await host.save()
      return
    }
    await host.ledger.event(`эскалация: ${key}: запроса модератору нет, эскалация снята`)
    await dropEscalation(host, key)
    return
  }
  if (escalation.status === 'prompting') {
    const pending = record?.pending
    if (pending?.runId === escalation.runId && pending.watchFor === escalation.runId) {
      return
    }
    // The core resumes the turn with the prompt once the interrupt of the pause lands.
    if (record !== undefined && heldByPause(record, escalation.runId)) return
    // A crash between the save of the prompt and the intent of the interrupt: the turn
    // still owes the prompt, so the interrupt goes out now unless the agent went on.
    const owed = record !== undefined && pending?.runId === escalation.runId &&
      owedRun(record) === escalation.runId
    if (owed) {
      const [activity] = await probe(host, record)
      if (activity.status === 'rejected') {
        await host.ledger.event(`эскалация: ${key}: состояние агента неизвестно, ` +
          'промпт не отправлен, ожидание')
        await waitAgain(host, key, escalation)
        return
      }
      if (wentOn(activity.value, escalation)) {
        await movedOn(host, key, escalation, 'промпт не отправлен')
        return
      }
      if (await host.interrupt(key)) return
    }
    await host.ledger.event(`эскалация: ${key}: промпт модератора не отправлен – ` +
      `ход ${escalation.runId} не прерван`)
    if (owed) {
      await waitAgain(host, key, escalation)
      return
    }
    await dropEscalation(host, key)
    return
  }
  if (record === undefined || episode?.runId !== escalation.runId ||
    episode.start !== escalation.start || owedRun(record) !== escalation.runId) {
    await dropEscalation(host, key)
    return
  }
  if (moderatorStopped(host)) {
    // Told once per episode, also when the moderator stopped after its answer.
    if (escalation.stopped === true) return
    await host.ledger.event(`эскалация: ${key}, запуск ${escalation.runId}: ` +
      'модератор остановлен, эскалации нет')
    setEscalation(host, key, { ...escalation, stopped: true })
    await host.save()
    return
  }
  if (host.now().getTime() - Date.parse(escalation.at) < limitOf(host)) return
  await ask(host, record, episode, {
    ...escalation, status: 'asked', at: host.now().toISOString(), turns: DEPTHS[0]
  })
}
// Why the request of the agent no longer waits for its idle turn, read from the state
// alone, so an answer is refused for it before any status.
function gone (record: AgentRecord): string | undefined {
  if (record.intent === 'drop') return 'запрос агента снят'
  if (record.pending === undefined) return 'запрос агента закрыт'
  if (record.pending.asking === true) return 'агент ждёт ответов человека'
  if (record.pending.held !== undefined) return 'ход агента закончился в паузе'
  return undefined
}
async function onAnswer (
  host: WatchHost, key: string, escalation: Escalation, value: IdleAnswer
): Promise<void> {
  const record = host.state.agents[key]
  const episode = host.state.watch?.episodes[key]
  const refused = value.decision === 'prompt' ? 'промпт не отправлен' : 'эскалация снята'
  const now = host.now().toISOString()
  const deeper = DEPTHS.find((depth) => depth > escalation.turns)
  let probes: Probes | undefined
  let activity: RunActivity | undefined
  if (record?.sessionKey !== undefined) {
    // Details read the turns along with the status: one limit for both.
    probes = await probe(host, record, value.decision === 'details' ? deeper : undefined)
    const [status] = probes
    if (status.status === 'fulfilled') {
      activity = status.value
    } else {
      await host.ledger.event(`эскалация: ${key}: status не удался: ` +
        message(status.reason))
    }
  }
  if (record === undefined || record.retired === true || record.intent === 'retire' ||
    activity?.state === 'stopped') {
    await host.ledger.event(`эскалация: ${key}: агент остановлен, ${refused}`)
    await dropEscalation(host, key)
    return
  }
  const reason = gone(record)
  if (reason !== undefined || record.pending === undefined) {
    await host.ledger.event(`эскалация: ${key}: ${reason ?? 'запрос агента закрыт'}, ` +
      refused)
    await dropEscalation(host, key)
    return
  }
  // A pause interrupted the idle turn and closed its episode; continue resumes the turn,
  // with the prompt if there is one.
  if (heldByPause(record, escalation.runId)) {
    if (value.decision !== 'prompt') {
      await host.ledger.event(`эскалация: ${key}: ход прерван паузой, эскалация снята`)
      await dropEscalation(host, key)
      return
    }
    setEscalation(host, key, {
      ...escalation,
      status: 'prompting',
      at: now,
      reason: value.reason,
      prompt: value.prompt ?? ''
    })
    await host.save()
    return
  }
  // No action on an agent whose state is unknown: the episode asks again after a wait.
  if (activity === undefined) {
    const unsent = value.decision === 'prompt' ? 'промпт не отправлен, ' : ''
    await host.ledger.event(`эскалация: ${key}: состояние агента неизвестно, ` +
      `${unsent}ожидание`)
    setEscalation(host, key, { ...escalation, status: 'waiting', at: now })
    await host.save()
    return
  }
  // A pause closes the episode without a turn of the agent: the status alone tells
  // whether the agent went on.
  if (owedRun(record) !== escalation.runId || wentOn(activity, escalation)) {
    await movedOn(host, key, escalation, refused)
    return
  }
  if (value.decision === 'details' && deeper !== undefined) {
    const seen = episode ?? {
      runId: escalation.runId, start: escalation.start, detectedAt: now, tool: ''
    }
    await ask(host, record, seen, {
      ...escalation, status: 'asked', at: now, turns: deeper
    }, value.reason, probes)
    return
  }
  if (value.decision !== 'prompt') {
    if (value.decision === 'details') {
      await host.ledger.event(`эскалация: ${key}: подробнее ` +
        `${String(escalation.turns)} ходов сводки нет, ожидание`)
    }
    setEscalation(host, key, { ...escalation, status: 'waiting', at: now })
    await host.save()
    return
  }
  // Saved before the interrupt: its end after a pause or a restart still finds the
  // prompt.
  setEscalation(host, key, {
    ...escalation,
    status: 'prompting',
    at: now,
    reason: value.reason,
    prompt: value.prompt ?? ''
  })
  await host.save()
  if (await host.interrupt(key)) return
  await host.ledger.event(`эскалация: ${key}: агент не прерван, промпт не отправлен, ` +
    'ожидание')
  await waitAgain(host, key, escalation)
}
// The escalation of idle episodes to the moderator: one per episode, again only after
// a wait past the threshold. The moderator answers wait, details for more turns, or a
// prompt the agent gets in its own session after an interrupt, even one a pause or a
// restart delayed. Idleness of the moderator itself pauses the run; a stopped moderator
// gets no escalations, which would only pause the run on every continue.
export function escalationWatch (periodMs = WATCH_PERIOD_MS): Watcher {
  return {
    periodMs,
    tick: async (host) => {
      if (host.state.paused !== undefined) return
      const stopped = moderatorStopped(host)
      const settled = new Set(Object.keys(escalations(host)))
      for (const [key, escalation] of Object.entries(escalations(host))) {
        await settle(host, key, escalation)
      }
      for (const [key, episode] of Object.entries(host.state.watch?.episodes ?? {})) {
        if (host.state.paused !== undefined) return
        const record = host.state.agents[key]
        if (record === undefined || settled.has(key) ||
          escalations(host)[key] !== undefined ||
          owedRun(record) !== episode.runId) continue
        if (stopped && record.role !== 'moderator') {
          // Kept as a wait, which a stopped moderator never ends: one line per episode.
          await host.ledger.event(`эскалация: ${key}, запуск ${episode.runId}: ` +
            'модератор остановлен, эскалации нет')
          setEscalation(host, key, {
            runId: episode.runId,
            start: episode.start,
            status: 'waiting',
            at: host.now().toISOString(),
            turns: DEPTHS[0],
            stopped: true
          })
          await host.save()
          continue
        }
        if (record.role === 'moderator') {
          await host.pause(`модератор ${key} простаивает ` +
            `${idleMinutes(host, episode)} минут`)
          return
        }
        await ask(host, record, episode, {
          runId: episode.runId,
          start: episode.start,
          status: 'asked',
          at: host.now().toISOString(),
          turns: DEPTHS[0]
        })
      }
    },
    // A stop, not the interrupt of the watch, may have ended the turn: a stopped agent
    // gets no prompt, and the run waits for the human as after a Stop of the human.
    interrupted: async (host, agentKey) => {
      const escalation = escalations(host)[agentKey]
      const record = host.state.agents[agentKey]
      const pending = record?.pending
      if (escalation?.status !== 'prompting' || record === undefined ||
        pending?.runId !== escalation.runId) return false
      const [activity] = await probe(host, record)
      if (activity.status !== 'fulfilled' || activity.value.state !== 'stopped') {
        return false
      }
      await host.ledger.event(`эскалация: ${agentKey}: агент остановлен, ` +
        'промпт не отправлен')
      setEscalation(host, agentKey, undefined)
      pending.interrupted = true
      await host.save()
      await host.pause(`${agentKey}: ход остановлен (stop)`)
      return true
    },
    answered: async (host, answer) => {
      if (!answer.purpose.startsWith(PURPOSE)) return false
      const key = answer.purpose.slice(PURPOSE.length)
      const value = answer.value as IdleAnswer
      const said = value.decision === 'prompt'
        ? `${value.reason}; промпт: ${value.prompt ?? ''}`
        : value.reason
      await host.ledger.event(`эскалация: ${key}: модератор – ${value.decision}: ${said}`)
      const escalation = escalations(host)[key]
      if (escalation?.status !== 'asked') {
        await host.save()
        return true
      }
      await onAnswer(host, key, escalation, value)
      return true
    },
    resumeText: async (host, agentKey) => {
      const escalation = escalations(host)[agentKey]
      const pending = host.state.agents[agentKey]?.pending
      if (escalation?.status !== 'prompting' || pending?.runId !== escalation.runId) {
        return undefined
      }
      // Dropped in memory only: the send of the core saves it with the message, so a
      // restart repeats the prompt and never finds the escalation without it. The core
      // logs the outcome of the send.
      setEscalation(host, agentKey, undefined)
      return `${escalation.prompt ?? ''}\n\n${REMINDER}`
    }
  }
}
