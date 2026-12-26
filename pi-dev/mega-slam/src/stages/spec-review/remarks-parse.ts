// cspell:ignore перепроверка ical
import { allowedMarks, type Mark, type Remark, type Severity } from './remarks.ts'
export type Verdict = 'APPROVED' | 'REVISE' | 'BLOCKED'
export interface ParsedRemark {
  n: number
  severity: Severity
  // The location and the scenario: everything before the property.
  text: string
  property: string
  scope: string
}
export interface ParsedMark {
  id: string
  mark: Mark
  text: string
}
export interface ParsedRemarks {
  // Only a review file has it; a recheck file starts with the marks.
  verdict?: Verdict
  // The first plain line before the remarks: the checked scenarios of APPROVED or what
  // BLOCKED lacks.
  note?: string
  remarks: ParsedRemark[]
  marks: ParsedMark[]
  // For the same reviewer to fix; the other fields are not to be used while any is here.
  problems: string[]
}
export interface ParseOptions {
  kind: 'review' | 'recheck'
  // The earlier remarks the assignment listed: each needs exactly one mark.
  prior: readonly Remark[]
}
const VERDICTS: readonly string[] = ['APPROVED', 'REVISE', 'BLOCKED']
const NUMBERED_RE = /^(\d+)\.\s+(.*)$/
// A line that looks like a remark must be one: a remark lost in silence costs more
// than a return to the reviewer, so a doubtful number or severity word counts.
const ORDINAL_RE = /^[^\p{L}\d]*(?:[Nn№#]\s*)?\d+\p{L}{0,2}(?![\d\p{L}]|[.,:/-]\d)/u
// A note says something: a rule like --- is not one.
const NOTE_RE = /[\p{L}\d]/u
// A severity word set off by a bracket, a code quote, emphasis or a line start is a
// tag unless a name goes on: a dotted extension, a one-word link text or an empty call.
const WORD = '(?:crit(?:ical)?|warn(?:ing)?|info)'
const WORDS = WORD + '(?:[/-]' + WORD + ')*(?![\\p{L}\\d]|_[a-z\\d]'
const CALL = '\\s*\\(\\s*\\)'
const NAME = '[\\p{L}\\p{Nd}_./-]*'
const SQUARE_TAG = WORDS + '|' + CALL + '|' + NAME + '(?:\\.[a-z]' + NAME + '\\]|\\]\\())'
const SEVERITY_WORD = WORDS + '|' + CALL +
  '|\\]\\(|/[`)]|_*(?:[./-][a-z]|[./-]?[\\p{L}\\p{Nd}_-]*\\.[a-z]))'
const TAG_RE = new RegExp('\\[[[(*_`\\s]*' + SQUARE_TAG +
  '|(?:[(`]|(?:^|[^\\p{L}\\d])[*_])[[(*_`\\s]*' + SEVERITY_WORD +
  '|^[^\\p{L}\\d]*' + SEVERITY_WORD + '\\s*[:\\])*_`]', 'iu')
const SEVERITY_RE = /^\[(CRIT|WARN|INFO)\]\s+(.+)$/
// Only ids of remark files make a mark line, so a path:line in free text stays text.
const MARK_LINE_RE = /^(?:-\s+)?((?:review|recheck)-[\w.-]+\.md:\d+)\s+(.*)$/
const MARK_RE =
  /^(ADDRESSED|NOT ADDRESSED|ACCEPTED_REJECTION|DISPUTED)(?:\s+[–—-]\s+(.+))?$/
const PROPERTY = '; свойство:'
const SCOPE = '; область:'
function clip (line: string): string {
  return line.length > 80 ? `${line.slice(0, 80)}…` : line
}
// Parses a review or recheck file by the format of review-cycle.md of the skill. Plain
// lines, such as headings and sections of checks, are skipped; a line with a number or
// a severity tag must be a whole remark.
export function parseRemarks (text: string, options: ParseOptions): ParsedRemarks {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).map((line) => line.trim())
  const result: ParsedRemarks = { remarks: [], marks: [], problems: [] }
  let start = 0
  if (options.kind === 'review') {
    const first = lines[0]
    if (VERDICTS.includes(first)) {
      result.verdict = first as Verdict
    } else {
      result.problems.push('строка 1: первая строка – ровно APPROVED, REVISE или' +
        ` BLOCKED, а не «${clip(first)}»`)
    }
    start = 1
  }
  const prior = new Map(options.prior.map((remark) => [remark.id, remark]))
  let numbered = 0
  for (let index = start; index < lines.length; index++) {
    const line = lines[index]
    const at = `строка ${index + 1}`
    if (line === '') continue
    const mark = MARK_LINE_RE.exec(line)
    if (mark !== null) {
      readMark(result, at, prior, mark[1], mark[2])
      continue
    }
    if (ORDINAL_RE.test(line) || TAG_RE.test(line)) {
      numbered++
      readRemark(result, at, numbered, line)
      continue
    }
    if (numbered === 0 && !line.startsWith('#') && NOTE_RE.test(line)) {
      result.note ??= line
    }
  }
  // A blocked reviewer could not check the changes, so it owes no marks.
  for (const id of result.verdict === 'BLOCKED' ? [] : prior.keys()) {
    if (!result.marks.some((mark) => mark.id === id)) {
      result.problems.push(`нет отметки прежнего замечания ${id}`)
    }
  }
  if (result.verdict !== undefined) checkVerdict(result, result.verdict, prior)
  return result
}
function readRemark (
  result: ParsedRemarks, at: string, expected: number, line: string
): void {
  const numbered = NUMBERED_RE.exec(line)
  if (numbered === null) {
    result.problems.push(`${at}: номер или тяжесть – только у замечания` +
      ' «N. [<тяжесть>] …»; в строках проверок и в тексте их не ставить')
    return
  }
  const n = Number(numbered[1])
  const body = numbered[2]
  if (n !== expected) {
    result.problems.push(`${at}: номер ${n} вместо ${expected}, замечания нумеруются` +
      ' подряд с 1')
  }
  const severity = SEVERITY_RE.exec(body)
  if (severity === null) {
    result.problems.push(`${at}: после номера – тяжесть [CRIT], [WARN] или [INFO]:` +
      ' номер – только у замечания, списки проверок – с «- », отметки – без номера')
    return
  }
  const rest = severity[2]
  const scopeAt = rest.lastIndexOf(SCOPE)
  const propertyAt = scopeAt < 0 ? -1 : rest.lastIndexOf(PROPERTY, scopeAt)
  if (propertyAt < 0) {
    result.problems.push(`${at}: замечание кончается «; свойство: …; область: …»`)
    return
  }
  const item: ParsedRemark = {
    n,
    severity: severity[1] as Severity,
    text: rest.slice(0, propertyAt).trim(),
    property: rest.slice(propertyAt + PROPERTY.length, scopeAt).trim(),
    scope: rest.slice(scopeAt + SCOPE.length).trim()
  }
  if (item.text === '' || item.property === '' || item.scope === '') {
    result.problems.push(`${at}: сценарий, свойство и область не пустые`)
    return
  }
  result.remarks.push(item)
}
function readMark (
  result: ParsedRemarks, at: string, prior: ReadonlyMap<string, Remark>, id: string,
  rest: string
): void {
  const remark = prior.get(id)
  if (remark === undefined) {
    result.problems.push(`${at}: ${id} нет среди прежних замечаний задания`)
    return
  }
  const parsed = MARK_RE.exec(rest)
  if (parsed === null) {
    result.problems.push(`${at}: после ${id} – ADDRESSED, NOT ADDRESSED,` +
      ' ACCEPTED_REJECTION или DISPUTED, текст – после « – »')
    return
  }
  const [, value, text = ''] = parsed
  const mark = value as Mark
  if (result.marks.some((item) => item.id === id)) {
    result.problems.push(`${at}: вторая отметка ${id}`)
  } else if (allowedMarks(remark).length === 0) {
    result.problems.push(`${at}: у ${id} ещё нет решения, отметка не ставится`)
  } else if (!allowedMarks(remark).includes(mark)) {
    result.problems.push(`${at}: ${id} (${remark.status}) принимает только` +
      ` ${allowedMarks(remark).join(', ')}`)
  } else if ((mark === 'NOT ADDRESSED' || mark === 'DISPUTED') && text === '') {
    result.problems.push(`${at}: ${mark} у ${id} – со сценарием или контраргументом`)
  } else {
    result.marks.push({ id, mark, text })
  }
}
function checkVerdict (
  result: ParsedRemarks, verdict: Verdict, prior: ReadonlyMap<string, Remark>
): void {
  // A mark that holds an earlier CRIT or WARN open is ground for REVISE as well, so
  // it bars APPROVED like a new CRIT or WARN.
  const open = result.marks.some((item) => (item.mark === 'NOT ADDRESSED' ||
    item.mark === 'DISPUTED') && prior.get(item.id)?.severity !== 'INFO')
  const blocking = result.remarks.some((remark) => remark.severity !== 'INFO')
  if (verdict === 'REVISE' && !blocking && !open) {
    result.problems.push('REVISE – только при замечании CRIT или WARN')
  } else if (verdict === 'APPROVED' && (blocking || open)) {
    result.problems.push('APPROVED – без замечаний CRIT и WARN и без отметок,' +
      ' оставляющих открытым прежний CRIT или WARN')
  } else if (verdict === 'BLOCKED' && result.remarks.length > 0) {
    // A blocked file adds no remarks, so they would be lost without a word.
    result.problems.push('BLOCKED – без замечаний: только строка о том, чего не хватает')
  }
  if (verdict !== 'REVISE' && result.note === undefined) {
    result.problems.push(verdict === 'APPROVED'
      ? 'после APPROVED – строка проверенных сценариев поломки'
      : 'после BLOCKED – строка о том, чего не хватает для проверки')
  }
}
