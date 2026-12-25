// cspell:ignore subagents
import type { RunActivity } from '../core/rpc.ts'
import type { WatchHost, Watcher } from '../core/run.ts'
import type { AgentRecord, IdleEpisode } from '../core/state.ts'
import { DEFAULT_IDLE_MINUTES } from '../stages/setup/defaults.ts'
export const WATCH_PERIOD_MS = 30_000
// A status slower than this counts as failed for the tick, so one hung agent delays
// the others and the queue of the controller by seconds, not by the RPC timeout.
export const PROBE_MS = 10_000
const NO_TURN = 'от агента не ждут хода'
const ACTIVITY = 'активность агента'
const PAUSE = 'пауза прогона'
// An agent is judged at the moment its status answered, not when the slowest one did.
interface Probed { activity: RunActivity, at: Date }
type Probe = Probed | { error: string }
// The run of the turn the agent owes: a request is out and nothing of the regulation
// or the human holds it – no question, pause, stop, drop or interrupt on its way.
export function owedRun (record: AgentRecord): string | undefined {
  const pending = record.pending
  if (pending?.runId === undefined || record.sessionKey === undefined ||
    record.intent !== undefined || record.retired === true) return undefined
  if (pending.asking === true || pending.held !== undefined ||
    pending.deferred !== undefined || pending.interrupted === true ||
    pending.stale === true || pending.unknownLaunch === true) return undefined
  const runId = pending.runId
  if ([pending.pauseFor, pending.dropFor, pending.watchFor].includes(runId)) {
    return undefined
  }
  return runId
}
function stamp (text: string | undefined): number {
  const value = Date.parse(text ?? '')
  return Number.isNaN(value) ? 0 : value
}
export async function within<T> (work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { // DevSkim: ignore DS172411
      reject(new Error(`нет ответа за ${String(ms)} мс`))
    }, ms)
  })
  try {
    return await Promise.race([work, late])
  } finally {
    clearTimeout(timer)
  }
}
function message (error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
function toolText (tool: string): string {
  return tool !== '' ? tool : 'нет'
}
// Why an open episode ends although its run still owes the turn.
function endReason (activity: RunActivity): string {
  if (activity.openTools > 0) return 'открыт тул'
  if (activity.state !== 'running') return `запуск ${activity.state}`
  if (activity.session === 'compacting') return 'сжатие контекста'
  return ACTIVITY
}
// The line goes to the ledger before the state: a crash between the two repeats the
// line on a later tick instead of losing it.
async function openEpisode (
  host: WatchHost, key: string, episode: IdleEpisode
): Promise<void> {
  await host.ledger.event(`простой: ${key}, запуск ${episode.runId}, без активности ` +
    `с ${episode.start}, обнаружен ${episode.detectedAt}, тул: ${toolText(episode.tool)}`)
  host.state.watch = {
    ...host.state.watch,
    episodes: { ...host.state.watch?.episodes, [key]: episode }
  }
  await host.save()
}
async function closeEpisode (
  host: WatchHost, key: string, end: string, tool: string, reason: string
): Promise<void> {
  const episodes = host.state.watch?.episodes ?? {}
  const episode = episodes[key]
  if (episode === undefined) return
  await host.ledger.event(`простой окончен: ${key}, запуск ${episode.runId}, ` +
    `${episode.start} – ${end}, тул: ${toolText(tool)}, причина: ${reason}`)
  const rest = Object.entries(episodes).filter(([name]) => name !== key)
  host.state.watch = { ...host.state.watch, episodes: Object.fromEntries(rest) }
  await host.save()
}
// The idle watch: an agent that owes a turn and shows no activity in status for
// idle_minutes opens an episode, kept in state.json across restarts; new activity, an
// open tool, the end of the turn or a pause closes it. Both go to the ledger.
export function idleWatch (periodMs = WATCH_PERIOD_MS, probeMs = PROBE_MS): Watcher {
  // When the watch first saw a run whose launch time the state lacks.
  const seen = new Map<string, number>()
  // Sessions whose status failed last time, so a lasting failure is logged once; one
  // watch serves every run of a Pi process, and their agents share keys.
  const failing = new Set<string>()
  // The agents are asked at once: a hung status holds the queue of the controller for
  // one RPC timeout, not for one per agent.
  const probe = async (
    host: WatchHost, keys: readonly string[]
  ): Promise<Map<string, Probed>> => {
    const sessions = keys.map((key) => host.state.agents[key]?.sessionKey ?? '')
    const probes = await Promise.all(sessions.map(async (session): Promise<Probe> => {
      try {
        const activity = await within(host.rpc.activity(session), probeMs)
        return { activity, at: host.now() }
      } catch (error) {
        return { error: message(error) }
      }
    }))
    const found = new Map<string, Probed>()
    for (const [index, key] of keys.entries()) {
      const result = probes[index]
      const session = sessions[index]
      if ('activity' in result) {
        failing.delete(session)
        found.set(key, result)
      } else if (!failing.has(session)) {
        failing.add(session)
        await host.ledger.event(`надзор: status ${key} не удался: ${result.error}`)
      }
    }
    return found
  }
  // An agent in a pause owes no turn: its episode ends where the pause began.
  const closeAll = async (host: WatchHost, end: string): Promise<void> => {
    // Saved with the state, as continue saves it right after the hook: a restart keeps
    // the time of the pause out of the idleness of a run its interrupt missed.
    host.state.watch = {
      ...host.state.watch,
      episodes: host.state.watch?.episodes ?? {},
      pausedAt: host.now().toISOString()
    }
    const keys = Object.keys(host.state.watch.episodes)
    const found = await probe(host, keys.filter((key) =>
      host.state.agents[key]?.sessionKey !== undefined))
    for (const key of keys) {
      const tool = found.get(key)?.activity.currentTool ?? ''
      await closeEpisode(host, key, end, tool, PAUSE)
    }
  }
  const watchAgent = async (
    host: WatchHost, record: AgentRecord, runId: string, probed: Probed,
    limitMs: number
  ): Promise<void> => {
    const { activity, at: now } = probed
    const episode = host.state.watch?.episodes[record.key]
    // Without the launch time the start of an open episode of the run, saved before a
    // restart, stands for it, then the last activity; the first sight of the run comes
    // last.
    const saved = stamp(record.pending?.launchedAt)
    const launched = saved !== 0
      ? saved
      : episode?.runId === runId ? stamp(episode.start) : 0
    if (launched === 0 && !seen.has(runId)) seen.set(runId, now.getTime())
    const pausedAt = stamp(host.state.watch?.pausedAt)
    const last = stamp(activity.lastActivityAt)
    const origin = launched !== 0 || last !== 0 ? launched : seen.get(runId)
    const since = Math.max(last, pausedAt, origin ?? now.getTime())
    const idle = activity.state === 'running' && activity.session !== 'compacting' &&
      activity.openTools === 0 && now.getTime() - since >= limitMs
    // Activity after the start ends the episode, even if the agent idles again since.
    if (episode !== undefined && (!idle || stamp(episode.start) < since)) {
      const reason = idle ? ACTIVITY : endReason(activity)
      // New activity ends the episode when it happened, anything else when it is seen.
      const end = reason === ACTIVITY
        ? new Date(Math.max(since, stamp(episode.start))).toISOString()
        : now.toISOString()
      await closeEpisode(host, record.key, end, activity.currentTool, reason)
    }
    if (idle && host.state.watch?.episodes[record.key] === undefined) {
      await openEpisode(host, record.key, {
        runId,
        start: new Date(since).toISOString(),
        detectedAt: now.toISOString(),
        tool: activity.currentTool
      })
    }
  }
  return {
    periodMs,
    tick: async (host) => {
      const paused = host.state.paused
      if (paused !== undefined) {
        await closeAll(host, paused.since)
        return
      }
      const limitMs = (host.state.setup?.idle_minutes ?? DEFAULT_IDLE_MINUTES) * 60_000
      const episodes = host.state.watch?.episodes ?? {}
      const records = Object.values(host.state.agents)
      const asked = records.filter((record) => record.sessionKey !== undefined &&
        (owedRun(record) !== undefined || episodes[record.key] !== undefined))
      const found = await probe(host, asked.map((record) => record.key))
      for (const key of Object.keys(episodes)) {
        if (host.state.agents[key] === undefined) {
          await closeEpisode(host, key, host.now().toISOString(), '', NO_TURN)
        }
      }
      const owed = new Set<string>()
      for (const record of records) {
        const runId = owedRun(record)
        const probed = found.get(record.key)
        const episode = host.state.watch?.episodes[record.key]
        if (episode !== undefined && episode.runId !== runId) {
          await closeEpisode(host, record.key, host.now().toISOString(),
            probed?.activity.currentTool ?? '',
            runId === undefined ? NO_TURN : 'новый запуск')
        }
        if (runId === undefined) continue
        owed.add(runId)
        if (probed !== undefined) {
          await watchAgent(host, record, runId, probed, limitMs)
        }
      }
      for (const runId of [...seen.keys()]) {
        if (!owed.has(runId)) seen.delete(runId)
      }
    },
    paused: async (host) => {
      const paused = host.state.paused
      if (paused !== undefined) await closeAll(host, paused.since)
    }
  }
}
