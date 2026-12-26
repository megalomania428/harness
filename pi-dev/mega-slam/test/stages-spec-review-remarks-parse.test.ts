// cspell:ignore перепроверка
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseRemarks } from '../src/stages/spec-review/remarks-parse.ts'
import {
  addRemarks, emptyRemarkDb, recordDecisions, type Remark, type Severity
} from '../src/stages/spec-review/remarks.ts'
const FILE = 'review-2-01-model.md'
function review (text: string): string[] {
  return parseRemarks(text, { kind: 'review', prior: [] }).problems
}
// An accepted remark 1 and a rejected remark 2, as a recheck assignment lists them.
function priorRemarks (): Remark[] {
  const parsed = parseRemarks('REVISE\n1. [WARN] a; свойство: b; область: c\n' +
    '2. [CRIT] d; свойство: e; область: f', { kind: 'review', prior: [] })
  const source = { file: FILE, author: 'model', round: 1 }
  const added = addRemarks(emptyRemarkDb(), source, parsed)
  return recordDecisions(added.db, [
    { id: `${FILE}:1`, decision: 'accept', reason: 'r', property: 'b', scope: 'c' },
    { id: `${FILE}:2`, decision: 'reject', reason: 'r' }
  ], 'architect').db.remarks
}
void test('a review with sections, BOM and CRLF gives its verdict and remarks', () => {
  const text = [
    '\uFEFFREVISE',
    '1. [WARN] src/a.ts:3 – пустой файл роняет разбор; свойство: пустой файл даёт' +
      ' проблему; область: любой вход',
    '',
    '## Проверки',
    '- src/b.ts:4 прочитан',
    '2. [INFO] опечатка; в тексте; свойство: текст без опечаток; область: README.md'
  ].join('\r\n')
  const parsed = parseRemarks(text, { kind: 'review', prior: [] })
  assert.deepEqual(parsed.problems, [])
  assert.equal(parsed.verdict, 'REVISE')
  assert.deepEqual(parsed.remarks.map((item) => [item.n, item.severity, item.property,
    item.scope]), [
    [1, 'WARN', 'пустой файл даёт проблему', 'любой вход'],
    [2, 'INFO', 'текст без опечаток', 'README.md']
  ])
  assert.equal(parsed.remarks[1].text, 'опечатка; в тексте')
  assert.equal(parsed.note, undefined)
})
void test('format errors become problems with their lines', () => {
  const problems = review([
    'REVISE.',
    '1. [APPROVED] проверено всё',
    '3. [INFO] опечатка; свойство: x; область: y',
    '4. [WARN] нет области; свойство: x',
    'N1. [WARN] a; свойство: b; область: c',
    '1.[WARN] a; свойство: b; область: c',
    '- [CRIT] a; свойство: b; область: c',
    '- 1. ошибка без тяжести',
    '1) потеря данных',
    '> **2.** потеря данных',
    '(3) потеря данных',
    '- [warn] d; свойство: e; область: f',
    '- **Critical**: потеря данных',
    '(4): потеря данных',
    '- **Critical:** потеря данных',
    '[WARN:] потеря данных',
    '## 5. потеря данных',
    '- 4 файла потеряны',
    '1й: потеря данных'
  ].join('\n'))
  assert.deepEqual(problems.map((problem) => problem.split(':')[0]), [
    'строка 1', 'строка 2', 'строка 3', 'строка 4', 'строка 4', 'строка 5', 'строка 6',
    'строка 7', 'строка 8', 'строка 9', 'строка 10', 'строка 11', 'строка 12',
    'строка 13', 'строка 14', 'строка 15', 'строка 16', 'строка 17', 'строка 18',
    'строка 19'
  ])
  // A line that only looks numbered is told so, not asked for a severity.
  for (const n of [9, 18]) {
    assert.match(problems.find((problem) => problem.startsWith(`строка ${n}:`)) ?? '',
      /номер или тяжесть – только у замечания/)
  }
})
void test('the verdict must agree with the remarks and have its line', () => {
  assert.equal(review('REVISE\n1. [INFO] a; свойство: b; область: c').length, 1)
  assert.equal(review('APPROVED\nок\n1. [CRIT] a; свойство: b; область: c').length, 1)
  assert.equal(review('BLOCKED\n## Нет').length, 1)
  assert.equal(review('APPROVED\n---').length, 1)
  assert.equal(review('APPROVED\n1. [INFO] a; свойство: b; область: c\nок').length, 1)
  const blocked = 'BLOCKED\nнет спеки\n1. [CRIT] a; свойство: b; область: c'
  assert.equal(review(blocked).length, 1)
  const text = [
    'APPROVED', 'проверены K01/K11; CRIT/WARN нет', '- 2.5 сек на прогон',
    '- 10:30 старт', '- вызов log_info()', '- v24.22.3', '- 2026-12-24 запуск',
    '- 201/201 тестов', '- K01 проверено'
  ].join('\n')
  assert.deepEqual(review(text), [])
  assert.deepEqual(review('APPROVED\nпроверены пустой вход и CRLF'), [])
})
void test('a recheck file gives a mark for each listed remark', () => {
  const prior = priorRemarks()
  const parsed = parseRemarks([
    '# Перепроверка',
    `${FILE}:1 NOT ADDRESSED – пустой вход всё ещё падает`,
    `- ${FILE}:2 DISPUTED – сценарий реален`,
    '1. [WARN] новый; свойство: g; область: h'
  ].join('\n'), { kind: 'recheck', prior })
  assert.deepEqual(parsed.problems, [])
  assert.equal(parsed.verdict, undefined)
  assert.deepEqual(parsed.marks.map((mark) => mark.mark), ['NOT ADDRESSED', 'DISPUTED'])
  assert.equal(parsed.remarks.length, 1)
})
void test('wrong, unknown, repeated and missing marks become problems', () => {
  const prior = priorRemarks()
  const wrong = parseRemarks([
    `${FILE}:1 ACCEPTED_REJECTION`,
    `${FILE}:2 DISPUTED`,
    `${FILE}:2 ADDRESSED: ок`,
    `${FILE}:9 ADDRESSED`
  ].join('\n'), { kind: 'recheck', prior })
  assert.equal(wrong.problems.length, 6)
  assert.deepEqual(wrong.problems.slice(0, 4).map((problem) => problem.split(':')[0]),
    ['строка 1', 'строка 2', 'строка 3', 'строка 4'])
  const repeated = parseRemarks(`${FILE}:1 ADDRESSED\n${FILE}:1 ADDRESSED`,
    { kind: 'recheck', prior })
  assert.equal(repeated.problems.length, 2)
  assert.ok(repeated.problems[0].startsWith('строка 2:'))
  // A remark with no decision yet takes no mark, and the problem says why.
  const raised = parseRemarks('REVISE\n1. [WARN] a; свойство: b; область: c',
    { kind: 'review', prior: [] })
  const source = { file: FILE, author: 'model', round: 1 }
  const open = addRemarks(emptyRemarkDb(), source, raised).db.remarks
  const early = parseRemarks(`${FILE}:1 ADDRESSED`, { kind: 'recheck', prior: open })
  assert.match(early.problems[0], /^строка 1: .*ещё нет решения/)
  assert.equal(early.problems.length, 2)
  assert.match(early.problems[1], /нет отметки прежнего замечания/)
})
void test('a blocked review owes no marks of the earlier remarks', () => {
  const prior = priorRemarks()
  const parsed = parseRemarks('BLOCKED\nнет спеки', { kind: 'review', prior })
  assert.deepEqual(parsed.problems, [])
})
void test('an earlier CRIT or WARN held open by a mark is ground for REVISE', () => {
  const marks = (prior: Remark[], first: string, second: string,
    verdict = 'REVISE'): string[] =>
    parseRemarks(`${verdict}\n${FILE}:1 ${first}\n${FILE}:2 ${second}\nпроверено всё`,
      { kind: 'review', prior }).problems
  // Remark 1 is accepted and remark 2 rejected, each at the severity given.
  const rated = (first: Severity, second: Severity): Remark[] =>
    priorRemarks().map((remark, index) =>
      ({ ...remark, severity: index === 0 ? first : second }))
  const held = 'NOT ADDRESSED – вход падает'
  const disputed = 'DISPUTED – сценарий реален'
  for (const [first, second] of [['WARN', 'CRIT'], ['CRIT', 'WARN']] as const) {
    const prior = rated(first, second)
    assert.deepEqual(marks(prior, held, 'ACCEPTED_REJECTION'), [], first)
    assert.deepEqual(marks(prior, 'ADDRESSED', disputed), [], second)
    assert.equal(marks(prior, 'ADDRESSED', 'ACCEPTED_REJECTION').length, 1)
    // Such a mark bars APPROVED.
    assert.equal(marks(prior, held, 'ACCEPTED_REJECTION', 'APPROVED').length, 1, first)
    assert.equal(marks(prior, 'ADDRESSED', disputed, 'APPROVED').length, 1, second)
    assert.deepEqual(marks(prior, 'ADDRESSED', 'ACCEPTED_REJECTION', 'APPROVED'), [])
  }
  // An INFO held open is no ground: REVISE needs a CRIT or a WARN, APPROVED stands.
  const info = rated('INFO', 'INFO')
  assert.equal(marks(info, held, 'ACCEPTED_REJECTION').length, 1)
  assert.equal(marks(info, 'ADDRESSED', disputed).length, 1)
  assert.deepEqual(marks(info, held, 'ACCEPTED_REJECTION', 'APPROVED'), [])
  assert.deepEqual(marks(info, 'ADDRESSED', disputed, 'APPROVED'), [])
})
void test('a severity word set off by marks is a tag in both kinds of file', () => {
  const lines = [
    '1. [WARN] a; свойство: b; область: c',
    '- [`CRIT`] потеря данных',
    '- `CRIT`: потеря данных',
    '`WARN` потеря данных',
    '- src/db.ts:42`CRIT` – потеря данных',
    '- src/db.ts:42[CRIT] потеря данных',
    '- [WARNING] потеря данных',
    '- `Critical`: потеря данных',
    '- [CRIT/WARN] потеря данных',
    '- [warn-crit] потеря данных',
    '- [CRIT-потеря данных]',
    '- [CRIT/ошибка] потеря данных',
    '- [CRIT/5] потеря данных',
    '- (CRIT-потеря данных)',
    '- `CRIT/WARN`: потеря данных',
    '- `CRIT/5`: потеря данных',
    '- CRIT/WARN: потеря данных',
    '- [CRIT/error] потеря данных',
    '- _CRIT_ потеря данных',
    '- __WARN__ потеря данных',
    '- _CRIT_потеря данных',
    '- src/db.ts:42 [WARN: потеря, см. [doc](x)]',
    '- src/db.ts:42 [WARN: потеря данных](details.md)',
    '- __WARN__потеря данных',
    '- __CRIT__loss данных',
    '- [warn.log: потеря](x)',
    '- [WARN-١.md потеря данных](details.md)',
    '- [info.json потеря](x)'
  ]
  for (const kind of ['review', 'recheck'] as const) {
    const text = (kind === 'review' ? ['REVISE', ...lines] : lines).join('\n')
    const problems = parseRemarks(text, { kind, prior: [] }).problems
    const shift = kind === 'review' ? 1 : 0
    assert.deepEqual(problems.map((problem) => problem.split(':')[0]),
      lines.slice(1).map((_, n) => `строка ${n + 2 + shift}`), kind)
  }
  // A severity word that is the start of a longer word or a name is no tag.
  const names = 'проверены настройки\n' +
    '- Без `info.json` действуют настройки по умолчанию\n- вызов warn_once()\n' +
    '- Проверены `warning.json`, `criteria.md` и `infos.json`\n' +
    '- вызов `warnOnce()` (warnings отключены)\n' +
    '- Проверены `info-criteria.md`, `warn-info.log`, `info.warning.json`\n' +
    '- Путь (critical-path.md) и `warn/info.json` прочитаны\n' +
    '- Проверен [info.json](../info.json)\n' +
    '- Прочитаны `info.warn-info.log`, `warn-info-path.md` и [warn-info-path.md](x)\n' +
    '- Прочитаны [warn/info](../warn/info), `info-2.json`, `warn-1.log`, `info()`\n' +
    '- Вызваны [info()] и `info ( )`, прочитаны `__warn__.py`, `info/` и `warn/`\n' +
    '- [Info](info.md)\n' +
    '- Прочитаны [warn-потеря](x), [info.файл](x), [WARN-ошибка](details.md)\n' +
    '- info__init__.py и `info__init__.py` проверены\n' +
    '- Прочитаны [WARN-١](details.md), `info-файл.json`, `warn-потеря.md`\n' +
    '- Прочитан (info-файл.json)'
  for (const kind of ['review', 'recheck'] as const) {
    const text = kind === 'review' ? `APPROVED\n${names}` : names
    assert.deepEqual(parseRemarks(text, { kind, prior: [] }).problems, [], kind)
  }
})
