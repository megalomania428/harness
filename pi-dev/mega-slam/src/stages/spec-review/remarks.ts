// cspell:ignore перепроверка
import { join } from 'node:path'
import { pad2, writeFileAtomic } from '../../core/fs.ts'
import type { ParsedRemarks } from './remarks-parse.ts'
export type Severity = 'CRIT' | 'WARN' | 'INFO'
export type Mark = 'ADDRESSED' | 'NOT ADDRESSED' | 'ACCEPTED_REJECTION' | 'DISPUTED'
// accepted waits for a fix, done for the author's mark on the fix, rejected for the
// author's mark on the rejection; addressed and settled are closed by the author,
// disputed waits for a consultation.
export type RemarkStatus =
  'open' | 'accepted' | 'done' | 'addressed' | 'rejected' | 'settled' | 'disputed'
// The answer of the architect by remarkDecisions of templates/common/answers.ts.
export interface RemarkDecision {
  id: string
  decision: 'accept' | 'reject' | 'done'
  reason: string
  severity?: Severity
  property?: string
  scope?: string
  rewritten?: boolean
  disputable?: boolean
}
export type RemarkEvent =
  | { kind: 'raised', source: string }
  // criterion: the criteria.md line an accept joined, kept after a reject unlinks it.
  | { kind: 'decision', source: string, decision: RemarkDecision, criterion?: number }
  | { kind: 'mark', source: string, mark: Mark, text: string }
export interface Remark {
  // <remark file>:<number in it>, the source of a criteria.md line as well.
  id: string
  author: string
  round: number
  raised: Severity
  severity: Severity
  text: string
  property: string
  scope: string
  status: RemarkStatus
  // The K number of the criteria.md line the accepted remark belongs to.
  criterion?: number
  history: RemarkEvent[]
}
export interface Criterion {
  k: number
  property: string
  scope: string
  sources: string[]
}
export interface DeferredFix {
  spec: string
  ids: string[]
}
// A JSON value kept in the stage data and passed on in the stage result: a handler
// repeated after a restart starts from the saved base, so nothing is added twice.
export interface RemarkDb {
  files: string[]
  remarks: Remark[]
  criteria: Criterion[]
  deferred: DeferredFix[]
}
// With problems the base is the one passed in and there are no notes.
export interface RemarkChange {
  db: RemarkDb
  // Journal lines for ctx.ledger.event, written right away as setup does: a handler
  // repeated after a restart may write a line again.
  notes: string[]
  problems: string[]
}
export interface RemarkSource {
  // The base name of the review or recheck file in the run directory.
  file: string
  author: string
  round: number
}
// A full round marks every earlier remark again, closed and disputed ones too, so the
// marks follow the last decision rather than the status.
const MARKS: Readonly<Record<RemarkDecision['decision'], readonly Mark[]>> = {
  accept: ['ADDRESSED', 'NOT ADDRESSED', 'DISPUTED'],
  done: ['ADDRESSED', 'NOT ADDRESSED', 'DISPUTED'],
  reject: ['ADDRESSED', 'ACCEPTED_REJECTION', 'DISPUTED']
}
const DECISION_STATUS: Readonly<Record<RemarkDecision['decision'], RemarkStatus>> = {
  accept: 'accepted',
  reject: 'rejected',
  done: 'done'
}
const CRITERION_RE = /^K(\d+)$/
export function emptyRemarkDb (): RemarkDb {
  return { files: [], remarks: [], criteria: [], deferred: [] }
}
function lastDecision (remark: Remark): RemarkDecision['decision'] | undefined {
  for (let index = remark.history.length - 1; index >= 0; index--) {
    const event = remark.history[index]
    if (event.kind === 'decision') return event.decision.decision
  }
  return undefined
}
export function allowedMarks (remark: Remark): readonly Mark[] {
  const decision = lastDecision(remark)
  return decision === undefined ? [] : MARKS[decision]
}
// On a rejection or a lowered CRIT, ADDRESSED means the author takes the decision:
// an accepted CRIT that stands lowered still waits for its fix, which the mark after
// the done decision confirms.
function markStatus (remark: Remark, mark: Mark): RemarkStatus {
  if (mark === 'DISPUTED') return 'disputed'
  const decision = lastDecision(remark)
  if (decision === 'reject') return 'settled'
  const lowered = decision === 'accept' && remark.raised === 'CRIT' &&
    remark.severity !== 'CRIT'
  return mark === 'ADDRESSED' && !lowered ? 'addressed' : 'accepted'
}
function unchanged (db: RemarkDb, problems: string[]): RemarkChange {
  return { db, notes: [], problems }
}
// Adds the remarks and marks of a parsed file. The same file a second time adds
// nothing, so a repeated request cannot double the remarks.
export function addRemarks (
  db: RemarkDb, source: RemarkSource, parsed: ParsedRemarks
): RemarkChange {
  if (parsed.problems.length > 0) return unchanged(db, parsed.problems)
  if (parsed.verdict === 'BLOCKED') {
    // The file is renamed with -blocked and the repeated review comes under the same
    // name, so a blocked file adds no remarks and keeps the name free.
    const text = `BLOCKED ${source.author}, раунд ${pad2(source.round)}: ` +
      (parsed.note ?? '')
    return { db, notes: [text], problems: [] }
  }
  if (db.files.includes(source.file)) return unchanged(db, [])
  const next = structuredClone(db)
  const notes: string[] = []
  for (const mark of parsed.marks) {
    const remark = next.remarks.find((item) => item.id === mark.id)
    if (remark === undefined) return unchanged(db, [`${mark.id}: нет в базе замечаний`])
    remark.history.push({
      kind: 'mark', source: source.file, mark: mark.mark, text: mark.text
    })
    remark.status = markStatus(remark, mark.mark)
    const text = mark.text === '' ? '' : ` – ${mark.text}`
    // NOT ADDRESSED keeps the severity of the remark it marks, by review-cycle.md.
    const kept = mark.mark === 'NOT ADDRESSED' ? ` [${remark.severity}]` : ''
    notes.push(`отметка ${source.author} по ${remark.id}: ${mark.mark}${kept}${text}`)
  }
  const added: string[] = []
  for (const item of parsed.remarks) {
    const id = `${source.file}:${item.n}`
    next.remarks.push({
      id,
      author: source.author,
      round: source.round,
      raised: item.severity,
      severity: item.severity,
      text: item.text,
      property: item.property,
      scope: item.scope,
      status: 'open',
      history: [{ kind: 'raised', source: source.file }]
    })
    added.push(`${id} [${item.severity}]`)
  }
  next.files.push(source.file)
  const list = added.length === 0 ? 'новых замечаний нет' : added.join(', ')
  notes.unshift(`замечания ${source.author}, раунд ${pad2(source.round)}, ` +
    `${parsed.verdict ?? 'перепроверка'}: ${list}`)
  return { db: next, notes, problems: [] }
}
// Applies the decisions of the architect; whether they are allowed is checked before.
export function recordDecisions (
  db: RemarkDb, decisions: readonly RemarkDecision[], source: string
): RemarkChange {
  const next = structuredClone(db)
  const notes: string[] = []
  const problems: string[] = []
  for (const decision of decisions) {
    const remark = next.remarks.find((item) => item.id === decision.id)
    if (remark === undefined) {
      problems.push(`${decision.id}: нет в базе замечаний`)
      continue
    }
    const from = remark.severity
    remark.severity = decision.severity ?? remark.severity
    remark.status = DECISION_STATUS[decision.decision]
    const event: Extract<RemarkEvent, { kind: 'decision' }> = {
      kind: 'decision', source, decision
    }
    remark.history.push(event)
    const change = from === remark.severity
      ? ''
      : ` (тяжесть ${from} → ${remark.severity})`
    let text = `решение по ${remark.id}: ${decision.decision}${change}`
    if (decision.decision === 'accept') {
      const linked = linkCriterion(next, remark, decision)
      if (typeof linked !== 'string') {
        problems.push(linked.problem)
        continue
      }
      text += `, ${linked}`
      event.criterion = remark.criterion
    }
    if (decision.decision === 'reject') {
      text += unlinkCriterion(next, remark)
      // A rejected remark to a criteria.md line is a scenario outside its scope.
      const line = CRITERION_RE.exec(decision.property?.trim() ?? '')
      if (line !== null) text += `, criteria: K${pad2(Number(line[1]))} вне области`
    }
    if (decision.rewritten === true) text += ', механизм переписан заново'
    if (decision.disputable === true) text += ', спорное толкование'
    notes.push(`${text}; причина: ${decision.reason}`)
  }
  return problems.length > 0 ? unchanged(db, problems) : { db: next, notes, problems }
}
// A property written as K<NN> of criteria.md is a repeat inside its scope: the remark
// joins that line and the line is not widened. Any other property is a new line.
function linkCriterion (
  db: RemarkDb, remark: Remark, decision: RemarkDecision
): string | { problem: string } {
  // criteria.md keeps a record per line, so a line break of the answer is a space.
  const property = decision.property?.replace(/\s+/g, ' ').trim() ?? ''
  const scope = decision.scope?.replace(/\s+/g, ' ').trim() ?? ''
  if (property === '' || scope === '') {
    return { problem: `${remark.id}: у accept нужны property и scope` }
  }
  const reference = CRITERION_RE.exec(property)
  if (reference !== null) {
    const line = db.criteria.find((item) => item.k === Number(reference[1]))
    if (line === undefined || line.sources.length === 0) {
      return { problem: `${remark.id}: в criteria.md нет ${property}` }
    }
    // A remark stands in one line of criteria.md, the one its field names.
    if (remark.criterion !== undefined && remark.criterion !== line.k) {
      const was = `K${pad2(remark.criterion)}`
      return { problem: `${remark.id}: уже в ${was}, не в ${property}` }
    }
    if (!line.sources.includes(remark.id)) line.sources.push(remark.id)
    remark.criterion = line.k
    return `criteria: повтор K${pad2(line.k)} внутри области`
  }
  const known = db.criteria.find((item) => item.k === remark.criterion)
  if (known !== undefined) return `K${pad2(known.k)} прежнее`
  const k = db.criteria.reduce((max, item) => Math.max(max, item.k), 0) + 1
  db.criteria.push({ k, property, scope, sources: [remark.id] })
  remark.criterion = k
  return `K${pad2(k)}: ${property}; область: ${scope}`
}
// A rejected scenario is no contract, so the remark leaves its criteria.md line and
// every deferred.md entry for good: a later accept is not the fix those versions made.
// A line without sources stays in the base unwritten: its number is not given to the
// next property, so earlier journal lines keep their meaning.
function unlinkCriterion (db: RemarkDb, remark: Remark): string {
  const line = db.criteria.find((item) => item.k === remark.criterion)
  delete remark.criterion
  for (const entry of db.deferred) {
    entry.ids = entry.ids.filter((id) => id !== remark.id)
  }
  if (line === undefined) return ''
  line.sources = line.sources.filter((source) => source !== remark.id)
  return `, снято из K${pad2(line.k)}`
}
// Records the fixes that went into a spec version without a full round, for the final
// review; each must have a property in criteria.md to be checked by.
export function deferFixes (
  db: RemarkDb, spec: string, ids: readonly string[]
): RemarkChange {
  const problems: string[] = ids.length === 0 ? ['нет исправлений для deferred.md'] : []
  for (const id of ids) {
    const remark = db.remarks.find((item) => item.id === id)
    if (remark?.criterion === undefined) {
      problems.push(`${id}: нет свойства в criteria.md`)
    }
  }
  if (problems.length > 0) return unchanged(db, problems)
  const next = structuredClone(db)
  const entry: DeferredFix = { spec, ids: [...ids] }
  next.deferred.push(entry)
  const note = `deferred.md: ${deferredLine(next, entry) ?? ''}`
  return { db: next, notes: [note], problems }
}
// A remark rejected after the deferral has no criteria.md line to be checked by, so it
// leaves the entry, and an entry left empty is not written.
function deferredLine (db: RemarkDb, entry: DeferredFix): string | undefined {
  const groups = new Map<number, string[]>()
  for (const id of entry.ids) {
    const k = db.remarks.find((item) => item.id === id)?.criterion
    if (k !== undefined) groups.set(k, [...(groups.get(k) ?? []), id])
  }
  if (groups.size === 0) return undefined
  const parts = [...groups].map(([k, ids]) => `K${pad2(k)} (${ids.join(', ')})`)
  return `${entry.spec}: ${parts.join(', ')}`
}
// The files are written whole from the base, so a repeated handler writes the same text.
export async function writeRemarkFiles (runDir: string, db: RemarkDb): Promise<void> {
  if (db.criteria.length > 0) {
    const lines = db.criteria.filter((item) => item.sources.length > 0).map((item) =>
      `K${pad2(item.k)}. ${item.property}; ${item.scope}; ${item.sources.join(', ')}\n`)
    await writeFileAtomic(join(runDir, 'criteria.md'), lines.join(''))
  }
  if (db.deferred.length > 0) {
    const lines = db.deferred.flatMap((entry) => {
      const line = deferredLine(db, entry)
      return line === undefined ? [] : [`- ${line}\n`]
    })
    await writeFileAtomic(join(runDir, 'deferred.md'), lines.join(''))
  }
}
