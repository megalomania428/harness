// cspell:ignore спеки otherlogs uncopied
import assert from 'node:assert/strict'
import { chmod, mkdir, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { checkReport, type ReportInput } from '../src/stages/execution/report.ts'
import { tempDir, write } from './helpers.ts'
const TREE = 'a'.repeat(40)
// A turn with an empty logs directory and no report yet.
async function turn (
  status: ReportInput['answer']['status'] = 'DONE'
): Promise<ReportInput> {
  const dir = await tempDir()
  const reportPath = join(dir, 'report-executor-01.md')
  const logsDir = join(dir, 'logs-executor-01')
  await mkdir(logsDir)
  return {
    answer: { status, summary: 'done', report_path: reportPath },
    reportPath,
    logsDir,
    snapshot: TREE,
    attachments: []
  }
}
void test('a report with its logs and a full check on the snapshot passes', async () => {
  const input = await turn()
  await write(input.reportPath, '# Отчёт\n- logs-executor-01/01-test.log\n' +
    '- [полная](logs-executor-01/02-full-check.log)\n')
  await write(join(input.logsDir, '01-test.log'), 'host /wt npm test\r\nok\r\nrc=0\r\n')
  await write(join(input.logsDir, '02-full-check.log'),
    `host /wt full check\ntree=${TREE}\nok\nrc=0\n`)
  await write(join(input.logsDir, 'raw', 'megalinter.txt'), '')
  await write(join(input.logsDir, 'notes.txt'), '')
  assert.deepEqual(await checkReport(input),
    { problems: [], fullCheck: join(input.logsDir, '02-full-check.log') })
})
void test('a full check on another tree or a failed one does not count', async () => {
  const input = await turn()
  await write(input.reportPath, '# Отчёт\n')
  await write(join(input.logsDir, '01-full-check.log'),
    `host /wt full check\ntree=${'b'.repeat(40)}\nrc=0\n`)
  await write(join(input.logsDir, '02-full-check.log'),
    `host /wt full check\ntree=${TREE}\nrc=1\n`)
  assert.deepEqual(await checkReport(input), { problems: [] })
})
void test('every contradiction of a turn is listed', async () => {
  const input = await turn()
  await write(input.reportPath, '# Отчёт\n- logs-executor-01/09-gone.log:3\n' +
    '- 08-bare.log, logs-executor-01/raw/04-old.log, /nowhere/07-abs.log\n' +
    '- raw/notes.log, logs-executor-00/05-prev.log, ./06-dot.log, 01-a.log.bak.\n' +
    '- logs-executor-01/notes.log, /nowhere/custom.log; npm-debug.log.\n' +
    '- **/nowhere/bold.log**, «logs-executor-01/10-quoted.log…»\n' +
    '- otherlogs-executor-01/notes.log, logs-executor-01/11-проверка.log\n' +
    '- _14-gone.log_, __logs-executor-01/15-gone.log__, node-22.10-scan.log\n' +
    '- logs-executor-01/tool.log, logs-executor-01/raw/gone.log, _01-a.log_\n' +
    '- 16-tail.log_, ٣17-digit.log, trivy/03-x.log, 03-x-try2.log, 01-stand.log\n' +
    '- _logs-executor-01/18-lint.log:3_, coder@coding:/var/tmp/x/19-full.log\n' +
    '- https://ci.example/20-build.log, logs-executor-01/raw/logs-executor-01/01-a.log\n')
  await write(join(input.logsDir, 'raw', '04-old.log'), 'host /wt old\nrc=0\n')
  await write(join(input.logsDir, 'trivy', '03-x-try2.log'), 'host /wt x\nrc=1\n')
  await write(join(input.logsDir, 'tool.log'), 'raw\n')
  await write(join(input.logsDir, '01-a.log'), '\nout\n')
  await write(join(input.logsDir, '02-b.log'), '\n\n')
  await write(join(input.logsDir, '03-full-check.log'), 'host /wt full check\nrc=0\n')
  const check = await checkReport({
    ...input,
    answer: { ...input.answer, report_path: '/elsewhere/report.md' },
    attachments: ['0123  new.txt']
  })
  const missing = (ref: string): string =>
    `отчёт ссылается на лог ${ref}, которого нет в ${input.logsDir}`
  assert.deepEqual(check.problems, [
    `report_path /elsewhere/report.md: ожидался ${input.reportPath}`,
    'лог 01-a.log: первая строка пуста, в ней хост, каталог и команда',
    'лог 01-a.log: последняя строка не rc=<код возврата>',
    'лог 02-b.log пуст',
    'лог полной проверки 03-full-check.log: вторая строка не tree=<хеш дерева>',
    missing('logs-executor-01/09-gone.log'),
    'отчёт ссылается на лог /nowhere/07-abs.log, которого нет',
    `отчёт ссылается на logs-executor-01/notes.log, которого нет в ${input.logsDir}`,
    'отчёт ссылается на лог /nowhere/custom.log, которого нет',
    'отчёт ссылается на лог /nowhere/bold.log, которого нет',
    missing('logs-executor-01/10-quoted.log'),
    missing('logs-executor-01/11-проверка.log'),
    missing('logs-executor-01/15-gone.log'),
    `отчёт ссылается на logs-executor-01/raw/gone.log, которого нет в ${input.logsDir}`,
    missing('logs-executor-01/18-lint.log'),
    'отчёт ссылается на logs-executor-01/raw/logs-executor-01/01-a.log, которого ' +
      `нет в ${input.logsDir}`,
    'вложения спеки расходятся: 0123  new.txt'
  ])
  assert.equal(check.fullCheck, undefined)
})
void test('a missing report, an empty one and a missing logs directory', async () => {
  const input = await turn()
  await rm(input.logsDir, { recursive: true })
  assert.deepEqual((await checkReport(input)).problems, [
    `нет файла отчёта ${input.reportPath}`, `нет каталога логов ${input.logsDir}`
  ])
  await write(input.reportPath, ' \n')
  await mkdir(input.logsDir)
  await write(join(input.logsDir, '01-test.log'), 'host /wt npm test\nrc=0\n')
  assert.deepEqual((await checkReport(input)).problems,
    [`файл отчёта ${input.reportPath} пуст`])
})
void test('an unreadable report, log or logs directory is a contradiction',
  { skip: process.getuid?.() === 0 }, async () => {
    const input = await turn()
    await write(input.reportPath, '# Отчёт\n')
    await write(join(input.logsDir, '01-test.log'), 'host /wt npm test\nrc=0\n')
    await write(join(input.logsDir, '02-test.log'), 'host /wt npm test\nrc=0\n')
    await chmod(input.reportPath, 0o000)
    await chmod(join(input.logsDir, '02-test.log'), 0o000)
    try {
      const problems = (await checkReport(input)).problems
      assert.equal(problems.length, 2)
      assert.ok(problems[0].startsWith(`файл отчёта ${input.reportPath} не читается: `))
      assert.ok(problems[1].startsWith('лог 02-test.log не читается: '))
      await chmod(input.logsDir, 0o000)
      const denied = (await checkReport(input)).problems
      assert.equal(denied.length, 2)
      assert.ok(denied[1].startsWith(`каталог логов ${input.logsDir} не читается: `))
    } finally {
      await chmod(input.logsDir, 0o755)
      await chmod(input.reportPath, 0o644)
      await chmod(join(input.logsDir, '02-test.log'), 0o644)
    }
  })
void test('a reference that cannot be checked is a contradiction',
  { skip: process.getuid?.() === 0 }, async () => {
    const input = await turn()
    const locked = join(dirname(input.reportPath), 'locked')
    await write(input.reportPath, '# Отчёт\n- logs-executor-01/raw/x.log\n' +
      `- ${locked}/y.log\n`)
    await write(join(input.logsDir, '01-test.log'), 'host /wt npm test\nrc=0\n')
    await write(join(input.logsDir, 'raw', 'x.log'), 'raw\n')
    await write(join(locked, 'y.log'), 'raw\n')
    await chmod(join(input.logsDir, 'raw'), 0o000)
    await chmod(locked, 0o000)
    try {
      const problems = (await checkReport(input)).problems
      assert.equal(problems.length, 2)
      assert.ok(problems[0].startsWith(
        'отчёт ссылается на logs-executor-01/raw/x.log, его не проверить: '))
      assert.ok(problems[1].startsWith(
        `отчёт ссылается на лог ${locked}/y.log, его не проверить: `))
    } finally {
      await chmod(join(input.logsDir, 'raw'), 0o755)
      await chmod(locked, 0o755)
    }
  })
const STATUSES = ['DONE', 'DONE_WITH_CONCERNS', 'NEEDS_CONTEXT', 'BLOCKED'] as const
void test('only DONE and DONE_WITH_CONCERNS need a log and the attachments', async () => {
  for (const status of STATUSES) {
    // Attachments left uncopied stop only an answer that says the work is done.
    const input = { ...await turn(status), attachments: ['0123  new.txt'] }
    await write(input.reportPath, '# Отчёт\n')
    const expected = status.startsWith('DONE')
      ? [`в каталоге логов ${input.logsDir} нет ни одного лога <NN>-<имя>.log`,
          'вложения спеки расходятся: 0123  new.txt']
      : []
    assert.deepEqual((await checkReport(input)).problems, expected, status)
  }
})
