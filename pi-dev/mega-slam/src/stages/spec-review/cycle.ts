// cspell:ignore спека спеки ревьюер ревьюера ревьюеру ревьюеров ревьюеры перепроверка
// cspell:ignore перепроверки перепроверку
import { readFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { pad2 } from '../../core/fs.ts'
import type {
  AgentAnswer, AgentFailure, FormContext, StageContext
} from '../../core/stage.ts'
import { isFile } from '../../paths.ts'
import type { Role } from '../../templates.ts'
import { nounOf, type Noun, type Reviewer } from './assignments.ts'
import type { Consultation } from './consult.ts'
import { parseRemarks, type Verdict } from './remarks-parse.ts'
import {
  addRemarks, allowedMarks, type Mark, type Remark, type RemarkDb, type RemarkDecision
} from './remarks.ts'
import { DECLINED, SUBAGENTS } from './run.ts'
// Refused recheck files go back to the same reviewer this many times in a row before
// the human decides.
const MAX_RETURNS = 3
// The quorum of review-cycle.md needs this many working reviewers.
const MIN_REVIEWERS = 2
// The author of an academy remark in the base: the role keeps it apart from a reviewer
// of the same model.
export const EXPERT = 'expert/'
// The rounds of a cycle before the human allows more, by autonomy.md.
export const ROUND_LIMIT = 33
const LATER = 'Отложить'
const SPEC_RE = /^spec-v(\d+)\.md$/
// A review file of a full round carries the whole name of its reviewer after the round.
const REVIEW_RE = /^review-\d+-\d+-(.+)\.md$/
// Not tied to stage 2: the final review hands its own stage number, role, template,
// purpose prefix and the fields of CycleHost.base its recheck template takes.
export interface CycleConfig {
  stageNo: string
  role: Role
  prefix: string
  recheck: { stage: string, name: string }
  recheckData: readonly string[]
  // The template of a recheck an expert does; without it no expert rechecks.
  expert?: { stage: string, name: string }
}
export interface CycleReviewer extends Reviewer {
  review: string
  state: string
  verdict?: Verdict
}
export interface CycleHost {
  round: number
  spec: { path: string, sha256: string }
  base: Record<string, string>
  db: RemarkDb
  // The reviewers of the latest full round.
  reviewers: CycleReviewer[]
  // The members of the finished academy pass; while it runs they are the reviewers.
  experts?: CycleReviewer[]
  // The versions of the tree under review, oldest first; stage 2 has none.
  versions?: ReadonlyArray<{ diff: string }>
  cycle: CycleState
}
export interface Dispute {
  id: string
  // The decision or the DISPUTED mark in the history, so each is taken once.
  key: string
  question: string
  // The author of a DISPUTED remark.
  author?: string
}
interface Member {
  name: string
  model: string
  path: string
  purpose: string
  // The assignment as sent, repeated on a return.
  data: Record<string, string>
  ids: string[]
  expert?: true
  // The name of the recheck in the journal.
  title: string
  // rejected: a form waits for the human.
  state: 'working' | 'done' | 'rejected' | 'failed'
  returns: number
  problems?: string[]
}
interface Batch {
  kind: 'recheck'
  members: Member[]
  // What cycle.checked was before the batch: a failed expert has checked nothing.
  checked: string
}
export type From = 'decided' | 'collected'
export interface CycleState {
  // Full rounds and recheck attempts so far: each is a round for the limit of the cycle.
  steps: number
  // The version the latest full round saw and the one the latest check saw.
  reviewed: string
  checked: string
  // The earlier remarks the current full round marks, and the history length of those
  // closed when it went out: the next full round marks them again only if it changed.
  prior: string[]
  closed: Record<string, number>
  // What a full round after the first adds to the assignment.
  repeat?: { changes_path: string, remarks: string }
  // A decision since the latest full round rewrote a mechanism.
  rewritten: boolean
  // How much of the history of each remark the cycle has taken in.
  seen: Record<string, number>
  // Disputes waiting for a consultation, one at a time.
  disputes: Dispute[]
  // Recheck attempts by round and reviewer: the K of recheck-<stage>-<NN>-<K>-<name>.md.
  attempts: Record<string, number>
  // Reviewers that failed a recheck: dropping out holds until the next full round.
  gone: string[]
  batch?: Batch
  // Consultations started on the stage: the NN of consult-<stage>-<NN>-<name>.md.
  consults: number
  consult?: { dispute: Dispute, consultation: Consultation }
  // A DISPUTED remark after its consultation or a repeat of it, by the length of its
  // history then: the next decision on it confirms the rejection or revises it.
  consulted: Record<string, number>
  // Remarks whose rejection stands confirmed after a consultation.
  confirmed: string[]
  // The rounds the cycle may take, raised by the human after the limit; held is the
  // step the limit stopped, ahead its name and asked the tag of its open question.
  limit: number
  held?: From
  ahead?: string
  asked?: string
  // The latest numbered limit question: its rounds and how many were asked at them.
  limitAsk?: { steps: number, n: number }
  // The latest amendment ended with stop: the exit waits for the next one.
  stopped?: boolean
  // INFO remarks the version applied without a check, by the path of the version.
  applied?: { spec: string, ids: string[] }
  // Remarks the expert has answered a recheck of with an accepted file.
  expertChecks?: string[]
  // By remark, the version the change an expert recheck has to show counts from, until
  // a recheck file of the remark is accepted: a full round or a batch moves checked on.
  since?: Record<string, string>
}
export interface Quorum {
  working: number
  approved: number
  open: string[]
  ok: boolean
}
export type CycleStep =
  | { kind: 'consult' }
  | { kind: 'architect' }
  | { kind: 'full' }
  | { kind: 'recheck', checks: Remark[] }
  | { kind: 'exit', quorum: Quorum }
export interface Batched<T> {
  kind: 'working' | 'over'
  host: T
}
export function cycleState (spec: string): CycleState {
  return {
    steps: 1,
    reviewed: spec,
    checked: spec,
    prior: [],
    closed: {},
    rewritten: false,
    seen: {},
    disputes: [],
    attempts: {},
    gone: [],
    consults: 0,
    consulted: {},
    confirmed: [],
    limit: ROUND_LIMIT
  }
}
// Closed for the cycle: taken by its author, or rejected and never raised as a CRIT,
// which review-cycle.md counts as decided with a reason; a rejected or lowered CRIT
// waits for its author, and only an INFO never raised as a CRIT holds nothing.
function closed (remark: Remark): boolean {
  return remark.status === 'addressed' || remark.status === 'settled' ||
    (remark.status === 'rejected' && remark.raised !== 'CRIT') ||
    (remark.severity === 'INFO' && remark.raised !== 'CRIT')
}
function decisionOf (remark: Remark): RemarkDecision | undefined {
  for (let index = remark.history.length - 1; index >= 0; index--) {
    const event = remark.history[index]
    if (event.kind === 'decision') return event.decision
  }
  return undefined
}
// The verdict of a review file after the decisions: REVISE stands while a CRIT or WARN
// the file raised or held by NOT ADDRESSED or DISPUTED is open.
export function verdictOf (
  db: RemarkDb, file: string, verdict: Verdict | undefined
): Verdict | undefined {
  if (verdict !== 'REVISE') return verdict
  const held = db.remarks.filter((remark) => remark.id.startsWith(`${file}:`) ||
    remark.history.some((event) => event.kind === 'mark' && event.source === file &&
      (event.mark === 'NOT ADDRESSED' || event.mark === 'DISPUTED')))
  const open = held.some((remark) => !closed(remark))
  return open ? 'REVISE' : 'APPROVED'
}
export function quorum (host: CycleHost): Quorum {
  const working = host.reviewers.filter((item) => item.state === 'done')
  const approved = working.filter((item) =>
    verdictOf(host.db, basename(item.review), item.verdict) === 'APPROVED').length
  const open = host.db.remarks.filter((item) => !closed(item)).map((item) => item.id)
  const ok = working.length >= MIN_REVIEWERS && approved * 2 > working.length &&
    open.length === 0
  return { working: working.length, approved, open, ok }
}
function question (
  remark: Remark, decision: RemarkDecision | undefined, tail: string
): string {
  const made = decision === undefined
    ? ''
    : ` Решение: ${decision.decision} – ${decision.reason}.`
  return `Замечание ${remark.id} [${remark.severity}]: ${remark.text}; свойство: ` +
    `${remark.property}; область: ${remark.scope}.${made} ${tail}`
}
function isExpert (remark: Remark): boolean {
  return remark.author.startsWith(EXPERT)
}
// The expert who still rechecks the remark: its author, once and for a CRIT only.
function expertTurn (host: CycleHost, remark: Remark): CycleReviewer | undefined {
  if (!isExpert(remark) || remark.raised !== 'CRIT' ||
    host.cycle.expertChecks?.includes(remark.id) === true) return undefined
  const name = remark.author.slice(EXPERT.length)
  return host.experts?.find((item) => item.name === name && item.state === 'done')
}
// A fixed academy remark no single recheck may close takes a full round of the
// reviewers.
function needsFullRound (host: CycleHost, remark: Remark): boolean {
  if (!isExpert(remark)) return false
  if (remark.severity === 'CRIT' && (expertTurn(host, remark) === undefined ||
    remark.id.startsWith('recheck-'))) return true
  return remark.raised === 'CRIT' &&
    host.cycle.expertChecks?.includes(remark.id) === true
}
// A recheck marked the remark after the first reject of the latest series of them.
function answered (remark: Remark): boolean {
  let first: number | undefined
  for (let index = remark.history.length - 1; index >= 0; index--) {
    const event = remark.history[index]
    if (event.kind !== 'decision') continue
    if (event.decision.decision !== 'reject') break
    first = index
  }
  return first !== undefined && remark.history.slice(first).some((event) =>
    event.kind === 'mark' && event.source.startsWith('recheck-'))
}
// Takes in what the decisions and marks since the previous step mean for the cycle: a
// rewritten mechanism, a disputable decision or a DISPUTED mark to consult. After a
// final answer an applied INFO is closed without a check, as stage-2.md has it. Several
// reviewers mark a remark in a full round, and the base keeps the status of the latest
// mark: DISPUTED and NOT ADDRESSED of any of them outweigh the others. A rejected or
// lowered CRIT is decided by the latest mark of its author or of a recheck since the
// latest decision, whatever the others mark; a fixed lowered one they marked waits for
// it as done.
// After a consultation on a DISPUTED remark a rejection closes it without another mark
// of its author, and a DISPUTED of a confirmed rejection is a repeat the architect
// decides without a new consultation, by review-cycle.md.
export function absorb<T extends CycleHost> (
  host: T, from: From
): { host: T, notes: string[], unchecked: string[], events: string[] } {
  const db = structuredClone(host.db)
  const cycle = structuredClone(host.cycle)
  const notes: string[] = []
  const unchecked: string[] = []
  const events: string[] = []
  for (const remark of db.remarks) {
    const seen = cycle.seen[remark.id] ?? 0
    let disputed: { index: number, text: string } | undefined
    let missed = false
    let took: Mark | undefined
    // Every mark since the latest decision, the ones taken in already too.
    let marks: Mark[] = []
    const checkedByExpert = cycle.expertChecks?.includes(remark.id) === true
    let confirmed = false
    let reopened = false
    // Several turns may decide between two steps, a question first and the final answer
    // after it: only the latest decision confirms, revises or disputes.
    let latest: { index: number, decision: RemarkDecision } | undefined
    for (const [index, event] of remark.history.entries()) {
      if (event.kind === 'decision') {
        took = undefined
        marks = []
      }
      if (event.kind === 'mark') marks.push(event.mark)
      // A full round decides a CRIT its expert has already answered about.
      const reviewed = REVIEW_RE.exec(event.kind === 'mark' ? event.source : '')?.[1]
      if (event.kind === 'mark' && (event.source.startsWith('recheck-') ||
        reviewed === remark.author || (checkedByExpert && reviewed !== undefined))) {
        took = event.mark
      }
      if (index < seen) continue
      if (event.kind === 'mark') {
        if (event.mark === 'DISPUTED') disputed ??= { index, text: event.text }
        missed ||= event.mark === 'NOT ADDRESSED'
        continue
      }
      if (event.kind !== 'decision') continue
      if (event.decision.rewritten === true) cycle.rewritten = true
      latest = { index, decision: event.decision }
    }
    if (latest !== undefined) {
      // A disputable decision goes to a consultation and waits for the decision after
      // it, which confirms the rejection or revises it.
      // A rejected academy remark is disputed by itself: its author takes no part in
      // the consultation.
      const academy = isExpert(remark) && remark.raised !== 'INFO' &&
        latest.decision.decision === 'reject' &&
        cycle.consulted[remark.id] === undefined && !cycle.confirmed.includes(remark.id)
      const open = latest.decision.disputable === true || academy
      reopened = open
      const after = cycle.consulted[remark.id]
      if (after !== undefined && latest.index >= after) {
        confirmed = !open && latest.decision.decision === 'reject'
        const rest = Object.fromEntries(Object.entries(cycle.consulted)
          .filter(([id]) => id !== remark.id))
        cycle.consulted = open ? { ...rest, [remark.id]: latest.index + 1 } : rest
        if (!confirmed) {
          cycle.confirmed = cycle.confirmed.filter((id) => id !== remark.id)
        }
      }
      if (open) {
        cycle.disputes.push({
          id: remark.id,
          key: `${remark.id}#${String(latest.index)}`,
          question: question(remark, latest.decision, academy
            ? 'Отклонено замечание академии.'
            : 'Решение отступает от инструкций проекта или опирается на спорное ' +
              'толкование.')
        })
      }
    }
    cycle.seen[remark.id] = remark.history.length
    if (from === 'decided' && remark.severity === 'INFO' && remark.raised !== 'CRIT' &&
      (remark.status === 'accepted' || remark.status === 'done')) {
      remark.status = 'addressed'
      unchecked.push(remark.id)
      notes.push(`${remark.id} [INFO] применено без проверки`)
    }
    if (missed && disputed === undefined &&
      remark.status === 'addressed') remark.status = 'accepted'
    // A full round closes no rejected CRIT of an expert before an answer to it, though
    // the rejection stands confirmed.
    if (remark.raised === 'CRIT' && remark.status === 'settled' && took === undefined &&
      (!cycle.confirmed.includes(remark.id) ||
        (isExpert(remark) && !answered(remark)))) remark.status = 'rejected'
    if (reopened && !confirmed) remark.status = 'disputed'
    if (confirmed) {
      const repeat = cycle.confirmed.includes(remark.id)
      // A rejected CRIT of the academy still waits for an answer to this rejection.
      const unanswered = isExpert(remark) && remark.raised === 'CRIT' && !answered(remark)
      remark.status = unanswered ? 'rejected' : 'settled'
      if (!repeat) cycle.confirmed.push(remark.id)
      const closing = unanswered ? 'ждёт перепроверки' : 'замечание закрыто'
      notes.push(repeat
        ? `${remark.id}: повтор отклонённого – ACCEPTED_REJECTION без разбора`
        : `${remark.id}: отклонение подтверждено после консультации – ${closing}`)
    }
    if (remark.raised === 'CRIT' && remark.severity !== 'CRIT' &&
      (remark.status === 'accepted' || remark.status === 'addressed')) {
      if (from === 'decided') {
        remark.status = took === 'ADDRESSED' && !missed ? 'addressed' : 'accepted'
      } else if (marks.includes('NOT ADDRESSED')) {
        remark.status = 'accepted'
      } else if (marks.length > 0) {
        // Without a mark nobody has checked a fix, so the remark stays accepted.
        remark.status = took === 'ADDRESSED' ? 'addressed' : 'done'
      }
    }
    if (disputed === undefined) continue
    remark.status = 'disputed'
    const kept = decisionOf(remark)?.decision === 'reject'
    if (kept && cycle.confirmed.includes(remark.id)) {
      cycle.consulted[remark.id] = remark.history.length
      notes.push(`${remark.id}: DISPUTED после подтверждённого отклонения – решает ` +
        'архитектор: без нового сценария или довода отклонение остаётся')
      events.push(`Повтор DISPUTED по ${remark.id} после отклонения, подтверждённого ` +
        'консультацией: сверить сценарий и довод с отклонением – без нового reject, ' +
        'с новым accept или reject с disputable.')
      continue
    }
    cycle.disputes.push({
      id: remark.id,
      key: `${remark.id}#${String(disputed.index)}`,
      author: remark.author,
      question: question(remark, decisionOf(remark), `Контраргумент: ${disputed.text}`)
    })
  }
  // A consultation after a final answer comes before the check of its version, which
  // fixes every accepted remark already: the turn after it decides only the disputes.
  if (from === 'decided' && cycle.disputes.length > 0) {
    for (const remark of db.remarks) {
      if (remark.status === 'accepted') remark.status = 'done'
    }
  }
  // INFO applied without a check stays so for its version: a consultation or the limit
  // between the final answer and the check of the version takes its step again.
  const kept = cycle.applied?.spec === host.spec.path ? cycle.applied.ids : []
  // An INFO a later decision rejected is no fix of the version any more.
  const before = kept.filter((id) =>
    db.remarks.some((item) => item.id === id && item.status === 'addressed'))
  const applied = [...before, ...unchecked.filter((id) => !before.includes(id))]
  cycle.applied = applied.length > 0 ? { spec: host.spec.path, ids: applied } : undefined
  return { host: { ...host, db, cycle }, notes, unchecked: applied, events }
}
// The decision after a consultation counts: it confirms the rejection or revises it.
export function consultOver<T extends CycleHost> (host: T, id: string): T {
  const length = host.db.remarks.find((item) => item.id === id)?.history.length
  if (length === undefined) return host
  const consulted = { ...host.cycle.consulted, [id]: length }
  return { ...host, cycle: { ...host.cycle, consulted } }
}
function ending (host: CycleHost): CycleStep {
  if (host.cycle.rewritten) return { kind: 'full' }
  const result = quorum(host)
  return result.ok ? { kind: 'exit', quorum: result } : { kind: 'full' }
}
// The order of the steps: a consultation, a turn of the architect, the check of the
// version – a full round after a fixed CRIT or a rewritten mechanism, otherwise the
// rechecks of the authors – and the end of the cycle by the quorum. decided follows a
// final answer of the architect, collected a full round or a recheck; events are the
// events waiting for the architect.
export function plan (
  host: CycleHost, from: From, events: number, unchecked: readonly string[]
): { step: CycleStep, deferred: string[] } {
  const remarks = host.db.remarks
  const info = [...unchecked]
  if (host.cycle.disputes.length > 0) return { step: { kind: 'consult' }, deferred: info }
  if (from === 'collected') {
    const pending = remarks.some((remark) => remark.status === 'open' ||
      remark.status === 'accepted' || remark.status === 'disputed')
    const waiting = remarks.filter((remark) => remark.status === 'done' ||
      (remark.status === 'rejected' && remark.raised === 'CRIT'))
    const full = waiting.some((remark) =>
      remark.status === 'done' && needsFullRound(host, remark))
    const step: CycleStep = events > 0 || pending
      ? { kind: 'architect' }
      : full
        ? { kind: 'full' }
        : waiting.length > 0 ? { kind: 'recheck', checks: waiting } : ending(host)
    return { step, deferred: [] }
  }
  // After a final answer every accepted remark is fixed in the current version.
  const fixed = remarks.filter((remark) =>
    remark.status === 'accepted' || remark.status === 'done')
  if (host.cycle.rewritten || fixed.some((remark) => isExpert(remark)
    ? needsFullRound(host, remark)
    : remark.severity === 'CRIT')) {
    return { step: { kind: 'full' }, deferred: [] }
  }
  // The fixes no full round checks go to deferred.md for the final review.
  const deferred = [...fixed.map((remark) => remark.id), ...unchecked]
  const checks = [...fixed, ...remarks.filter((remark) =>
    remark.status === 'rejected' && remark.raised === 'CRIT')]
  if (checks.length > 0) return { step: { kind: 'recheck', checks }, deferred }
  // An approval holds for its version: one changed by no fix a check sees or by INFO
  // alone has to pass a full round, by stage-2.md.
  const unseen = host.cycle.checked !== host.spec.path && unchecked.length === 0
  if (events === 0 && unseen) return { step: { kind: 'full' }, deferred }
  return { step: events > 0 ? { kind: 'architect' } : ending(host), deferred }
}
function remarkLines (remarks: readonly Remark[]): string {
  if (remarks.length === 0) return 'нет'
  return remarks.map((remark) => {
    const decision = decisionOf(remark)
    const severity = remark.raised === remark.severity
      ? remark.severity
      : `${remark.raised} → ${remark.severity}`
    const made = decision === undefined
      ? ''
      : `; решение: ${decision.decision} – ${decision.reason}`
    return `\n  - ${remark.id} [${severity}] ${remark.text}; свойство: ` +
      `${remark.property}; область: ${remark.scope}${made}; отметки: ` +
      allowedMarks(remark).join(', ')
  }).join('')
}
// A full round after the first: the earlier remarks with a decision that were not
// closed when the previous full round went out, one line each with the decision.
export function fullRoundState (host: CycleHost, changes: string): CycleState {
  const cycle = host.cycle
  const prior = host.db.remarks.filter((remark) =>
    allowedMarks(remark).length > 0 && cycle.closed[remark.id] !== remark.history.length)
  const shut = host.db.remarks.filter((remark) =>
    remark.status === 'addressed' || remark.status === 'settled')
  // The reviewers close no lowered CRIT of an expert, so its recheck may still follow.
  const fixed = host.db.remarks.filter((remark) => isExpert(remark) &&
    remark.raised === 'CRIT' &&
    (remark.status === 'accepted' || remark.status === 'done'))
  return {
    ...cycle,
    steps: cycle.steps + 1,
    reviewed: host.spec.path,
    checked: host.spec.path,
    prior: prior.map((remark) => remark.id),
    closed: Object.fromEntries(shut.map((remark) => [remark.id, remark.history.length])),
    repeat: { changes_path: changes, remarks: remarkLines(prior) },
    // An earlier version already kept for a remark stays.
    since: {
      ...Object.fromEntries(fixed.map((remark) => [remark.id, cycle.checked])),
      ...cycle.since
    },
    rewritten: false,
    // The full round checks the INFO the version applied without a check.
    applied: undefined,
    gone: []
  }
}
function versionOf (path: string): number {
  return Number(SPEC_RE.exec(basename(path))?.[1] ?? '0')
}
// The changes diffs of the versions after since up to the current one.
export async function changesSince (spec: string, since: string): Promise<string[]> {
  const found: string[] = []
  for (let n = versionOf(since) + 1; n <= versionOf(spec); n++) {
    const path = join(dirname(spec), `spec-v${pad2(n)}-changes.diff`)
    if (await isFile(path)) found.push(path)
  }
  return found
}
async function send (
  ctx: StageContext, member: Member, config: CycleConfig, preface?: string
): Promise<void> {
  const expert = member.expert === true ? config.expert : undefined
  await ctx.request({
    role: expert === undefined ? config.role : 'expert',
    model: member.model,
    template: expert ?? config.recheck,
    stageNo: config.stageNo,
    data: member.data,
    purpose: member.purpose,
    ...(preface === undefined ? {} : { preface })
  })
}
// The remark files of the ids: the review and recheck files the remarks come from.
function sources (runDir: string, ids: readonly string[]): string[] {
  return [...new Set(ids.map((id) => join(runDir, id.slice(0, id.lastIndexOf(':')))))]
}
// The next attempt of the reviewer in the round; cycle is the copy being built.
function recheckMember (
  ctx: StageContext, host: CycleHost, cycle: CycleState, reviewer: Reviewer,
  checks: readonly Remark[], changes: string, config: CycleConfig, expert?: true
): Member {
  const counter = `${String(host.round)}:${reviewer.name}`
  const attempt = (cycle.attempts[counter] ?? 0) + 1
  cycle.attempts[counter] = attempt
  const tail = `${config.stageNo}-${pad2(host.round)}-${pad2(attempt)}-${reviewer.name}`
  const path = join(ctx.state.runDir, `recheck-${tail}.md`)
  const ids = checks.map((remark) => remark.id)
  return {
    name: reviewer.name,
    model: reviewer.model,
    path,
    purpose: `${config.prefix}:recheck:${tail}`,
    data: {
      review_path: sources(ctx.state.runDir, ids).join(', '),
      remarks: remarkLines(checks),
      ...Object.fromEntries(config.recheckData.map((k) => [k, host.base[k]] as const)),
      changes_path: changes,
      recheck_path: path
    },
    ids,
    ...(expert === undefined ? {} : { expert }),
    title: `перепроверка ${basename(path)}`,
    state: 'working',
    returns: 0
  }
}
// The reviewers of the latest full round that worked in it and failed no recheck since.
function able (host: CycleHost): CycleReviewer[] {
  return host.reviewers.filter((item) =>
    item.state === 'done' && !host.cycle.gone.includes(item.name))
}
// The version a recheck of the remarks shows the change from: the earliest of the
// latest check and what a failed expert has left unchecked among them.
export function recheckSince (host: CycleHost, checks: readonly Remark[]): string {
  const { checked, since } = host.cycle
  const found = [checked, ...checks.map((remark) => since?.[remark.id])]
  return host.versions?.find((item) => found.includes(item.diff))?.diff ?? checked
}
// Each author rechecks its own remarks; an author that did not work in the latest full
// round or failed a recheck since is replaced by the first reviewer still able. A
// reviewer has one recheck at a time, so a failure takes all its remarks along.
export async function startRecheck<T extends CycleHost> (
  ctx: StageContext, host: T, checks: readonly Remark[], changes: string,
  config: CycleConfig
): Promise<Batched<T>> {
  const cycle = structuredClone(host.cycle)
  const taken = new Map<CycleReviewer, Remark[]>()
  // An expert and a reviewer of one model are two members, so they are told apart by
  // the object, not by the name.
  const experts = new Set<CycleReviewer>()
  // stage-4.md has one model recheck a CRIT several found: the architect joins them in
  // one line of criteria.md, and a rejection takes a remark off its line.
  const lines = new Map<number, CycleReviewer>()
  for (const remark of checks) {
    let expert = expertTurn(host, remark)
    if (expert !== undefined && remark.criterion !== undefined) {
      expert = lines.get(remark.criterion) ?? expert
      lines.set(remark.criterion, expert)
    }
    const reviewer = expert ??
      able(host).find((item) => item.name === remark.author) ?? able(host)[0]
    if (reviewer === undefined) throw new Error(`nobody rechecks ${remark.id}`)
    if (expert !== undefined) experts.add(expert)
    taken.set(reviewer, [...(taken.get(reviewer) ?? []), remark])
  }
  const members = [...taken].map(([reviewer, own]) => recheckMember(ctx, host, cycle,
    reviewer, own, changes, config, experts.has(reviewer) ? true : undefined))
  for (const member of members) {
    const ids = member.ids.join(', ')
    const instead = member.expert !== true && checks.some((remark) =>
      member.ids.includes(remark.id) && isExpert(remark))
    const who = member.expert === true
      ? `эксперт ${member.name}`
      : `${member.name}${instead ? ' вместо эксперта' : ''}`
    await ctx.ledger.event(`${member.title}: ${who} – ${ids}; изменение – ${changes}`)
    await send(ctx, member, config)
  }
  const batch: Batch = { kind: 'recheck', members, checked: host.cycle.checked }
  const state = { ...cycle, steps: cycle.steps + 1, checked: host.spec.path, batch }
  return { kind: 'working', host: { ...host, cycle: state } }
}
function withMember<T extends CycleHost> (
  host: T, member: Member, patch: Partial<Member>
): T {
  const batch = host.cycle.batch
  if (batch === undefined) return host
  const members = batch.members.map((item) =>
    item.purpose === member.purpose ? { ...item, ...patch } : item)
  const cycle: CycleState = { ...host.cycle, batch: { ...batch, members } }
  return { ...host, cycle }
}
// The recheck is over when nobody works or waits for a form.
function finish<T extends CycleHost> (host: T): Batched<T> {
  const batch = host.cycle.batch
  if (batch === undefined || batch.members.some((m) =>
    m.state === 'working' || m.state === 'rejected')) return { kind: 'working', host }
  return { kind: 'over', host: { ...host, cycle: { ...host.cycle, batch: undefined } } }
}
function returnNote (
  member: Member, problems: readonly string[], comment: string
): string {
  const told = comment === '' ? '' : `\nКомментарий пользователя: ${comment}\n`
  return 'Регламент вернул ответ: файл не прошёл проверку.\n' +
    problems.map((problem) => `- ${problem}\n`).join('') + told +
    `\nИсправить перечисленное в том же файле ${member.path} и ответить заново по ` +
    'схеме задания. Задание ниже повторено для справки.'
}
async function refused<T extends CycleHost> (
  ctx: StageContext, host: T, member: Member, problems: string[], config: CycleConfig
): Promise<Batched<T>> {
  const returns = member.returns + 1
  await ctx.ledger.event(`${member.title}: файл ${member.name} не прошёл проверку ` +
    `(${String(returns)} подряд): ${problems.join('; ')}`)
  if (returns <= MAX_RETURNS) {
    await send(ctx, member, config, returnNote(member, problems, ''))
    return { kind: 'working', host: withMember(host, member, { returns, problems }) }
  }
  await ctx.prompt(`Файл перепроверки ${noun(member).of} ${member.name} не прошёл ` +
    'проверку', `recheck:${member.purpose}`)
  const held = withMember(host, member, { state: 'rejected', returns, problems })
  return { kind: 'working', host: held }
}
export async function batchAnswer<T extends CycleHost> (
  ctx: StageContext, host: T, answer: AgentAnswer, config: CycleConfig
): Promise<Batched<T>> {
  const batch = host.cycle.batch
  const member = batch?.members.find((item) =>
    item.purpose === answer.purpose && item.state === 'working')
  if (batch === undefined || member === undefined) {
    await ctx.ledger.event(`этап ${config.stageNo}: ответ ${answer.agentKey} вне шага ` +
      'цикла – пропущен')
    return { kind: 'working', host }
  }
  const path = (answer.value as { path: string }).path
  const problems: string[] = []
  if (path !== member.path) {
    problems.push(`путь ответа ${path} – не файл задания ${member.path}`)
  }
  const text = await isFile(member.path) ? await readFile(member.path, 'utf8') : ''
  if (text.trim() === '') problems.push(`нет файла ${member.path} или он пуст`)
  let db = host.db
  if (text.trim() !== '') {
    const prior = host.db.remarks.filter((remark) => member.ids.includes(remark.id))
    const author = member.expert === true ? `${EXPERT}${member.name}` : member.name
    const source = { file: basename(member.path), author, round: host.round }
    const change = addRemarks(host.db, source,
      parseRemarks(text, { kind: 'recheck', prior }))
    problems.push(...change.problems)
    if (problems.length === 0) {
      for (const note of change.notes) await ctx.ledger.event(note)
      db = change.db
    }
  }
  if (problems.length > 0) return await refused(ctx, host, member, problems, config)
  await ctx.ledger.event(`${member.title}: ${member.name} ответил – ${member.path}`)
  const done = withMember({ ...host, db }, member, { state: 'done', returns: 0 })
  const since = Object.fromEntries(Object.entries(done.cycle.since ?? {})
    .filter(([id]) => !member.ids.includes(id)))
  const cycle: CycleState = { ...done.cycle, since }
  if (member.expert !== true) return finish({ ...done, cycle })
  const expertChecks = [...cycle.expertChecks ?? [], ...member.ids]
  return finish({ ...done, cycle: { ...cycle, expertChecks } })
}
// Undefined pauses the run: a declined launch or an error of pi-subagents is no failure
// of the reviewer, and a recheck nobody can take over waits for /mega-slam continue.
export async function batchFailure<T extends CycleHost> (
  ctx: StageContext, host: T, failure: AgentFailure, config: CycleConfig
): Promise<Batched<T> | undefined> {
  const batch = host.cycle.batch
  const member = batch?.members.find((item) =>
    item.purpose === failure.purpose && item.state === 'working')
  if (batch === undefined || member === undefined) return undefined
  const why = `${member.title}: ${member.name} отказал – ${failure.reason}`
  if (failure.reason === DECLINED || failure.reason.startsWith(SUBAGENTS)) {
    await ctx.ledger.event(`${why}; это не отказ ${noun(member).of} – пауза прогона`)
    return undefined
  }
  const marked = withMember(host, member, { state: 'failed' })
  // A failed expert has no substitute in the batch: the next step of the cycle gives
  // its fixes a full round and its rejections to a reviewer, with the change it got.
  if (member.expert === true) {
    await ctx.ledger.event(`${why}; эксперт выбывает, перепроверка ` +
      `${member.ids.join(', ')} решается следующим шагом цикла`)
    const experts = marked.experts?.map((item) =>
      item.name === member.name ? { ...item, state: 'failed' } : item)
    const remarks = marked.db.remarks.map((remark) =>
      member.ids.includes(remark.id) && remark.status === 'accepted'
        ? { ...remark, status: 'done' as const }
        : remark)
    const since = { ...marked.cycle.since }
    // A version kept by an earlier failure is older and stays.
    for (const id of member.ids) since[id] ??= batch.checked
    const cycle = { ...marked.cycle, since }
    return finish({ ...marked, cycle, experts, db: { ...marked.db, remarks } })
  }
  const failed = {
    ...marked, cycle: { ...marked.cycle, gone: [...marked.cycle.gone, member.name] }
  }
  // A reviewer still busy with its own recheck of the step does not take another.
  const substitute = able(failed).find((item) => !batch.members.some((other) =>
    other.expert !== true && other.name === item.name &&
    ['working', 'rejected'].includes(other.state)))
  if (substitute === undefined) {
    await ctx.ledger.event(`${why}; заменить некем – пауза прогона`)
    return undefined
  }
  const cycle = structuredClone(failed.cycle)
  const checks = host.db.remarks.filter((remark) => member.ids.includes(remark.id))
  const next = recheckMember(ctx, host, cycle, substitute, checks,
    member.data.changes_path, config)
  cycle.batch?.members.push(next)
  await ctx.ledger.event(`${why}; перепроверку ${member.ids.join(', ')} берёт ` +
    `${substitute.name} – ${basename(next.path)}`)
  await send(ctx, next, config)
  return { kind: 'working', host: { ...failed, cycle } }
}
function noun (member: Member): Noun {
  return nounOf(member.expert === true ? 'expert' : 'reviewer')
}
function tagged (host: CycleHost, tag: string): Member | undefined {
  const purpose = tag.slice('recheck:'.length)
  return host.cycle.batch?.members.find((item) =>
    item.purpose === purpose && item.state === 'rejected')
}
export async function batchForm (
  ctx: FormContext, host: CycleHost, tag: string
): Promise<unknown> {
  const member = tagged(host, tag)
  const ui = ctx.ui
  if (member === undefined || ui === undefined || !ui.hasUI) return undefined
  const again = `Вернуть ${noun(member).to} ещё раз`
  const choice = await ui.ui.select(`Файл перепроверки ${noun(member).of} ` +
    `${member.name} ${String(member.returns)} раза подряд не прошёл проверку: ` +
    `${(member.problems ?? []).join('; ')}`, [again, LATER])
  if (choice !== again) return undefined
  const comment = await ui.ui.input(`Комментарий ${noun(member).to}`,
    'можно оставить пустым')
  return { comment: comment?.trim() ?? '' }
}
export async function batchFormAnswer<T extends CycleHost> (
  ctx: StageContext, host: T, tag: string, value: unknown, config: CycleConfig
): Promise<Batched<T>> {
  const member = tagged(host, tag)
  if (member === undefined) return { kind: 'working', host }
  const { comment } = value as { comment: string }
  await ctx.ledger.event(`${member.title}: пользователь вернул файл ` +
    `${noun(member).to} ${member.name}`)
  await send(ctx, member, config, returnNote(member, member.problems ?? [], comment))
  const again = withMember(host, member, { state: 'working', returns: 0 })
  return { kind: 'working', host: again }
}
