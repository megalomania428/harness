// cspell:ignore спека спеки спеку доработчику
import { readdir, readFile } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import type { FormContext, StageContext, StageStep } from '../../core/stage.ts'
import { isDirectory, isFile } from '../../paths.ts'
import {
  isFixer, whose, type ExecutionData, type ExecutorRun, type WorkerAnswer
} from './executor.ts'
import { checkNext, requestWorker, withCheck } from './fix.ts'
// A turn of the executor or the fixer as the report check sees it.
export interface ReportInput {
  answer: WorkerAnswer
  reportPath: string
  logsDir: string
  // The snapshot of the work tree the regulation took after the turn.
  snapshot: string
  attachments: readonly string[]
}
export interface ReportCheck {
  problems: string[]
  // The log of a passed full check made on the snapshot after the turn.
  fullCheck?: string
}
// Refused reports go back to the same agent this many times in a row before the human
// decides, as refused answers of the architect do in inspection.
export const MAX_REPORT_RETURNS = 3
export const REPORT_FORM = 'report'
// Only these files directly in the logs directory are logs: raw output, stand sources
// and registries of the agent may lie beside them.
const LOG_RE = /^[0-9]{2}-.+\.log$/
const FULL_CHECK_RE = /^[0-9]{2}-full-check\.log$/
const RC_RE = /^rc=(-?[0-9]+)$/
const TREE_RE = /^tree=([0-9a-f]{40}|[0-9a-f]{64})$/
// A reference is a whole run of path characters, letters of any script included, ending
// with .log: markup and quotes around it do not stick to it, and 01-test.log.bak is
// another file. The underscores after it, as in _01-test.log_, are Markdown emphasis.
// A run after a colon is a path on another host, as in coder@coding:/var/tmp/x.log, or
// in a URL, and is no reference.
const PATH_CHARS = String.raw`\p{L}\p{N}\p{M}_~+@%=/-`
const LOG_REF_RE = new RegExp(`(?<![.:${PATH_CHARS}])[.${PATH_CHARS}]*\\.log` +
  `(?=(_*)(?![${PATH_CHARS}]|\\.[${PATH_CHARS}]))`, 'gu')
const LATER = 'Отложить'
// The dative name of the role of a run for the form.
function whom (run: ExecutorRun): string {
  return isFixer(run) ? 'доработчику' : 'исполнителю'
}
// What the agent left unreadable is its contradiction, not a failure of the stage.
async function attempt<T> (action: () => Promise<T>): Promise<T | Error> {
  try {
    return await action()
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error))
  }
}
function linesOf (text: string): string[] {
  const lines = text.split('\n').map((line) => line.replace(/\r$/, '').trim())
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}
function checkLog (
  name: string, text: string, snapshot: string
): { problems: string[], fullCheck: boolean } {
  const lines = linesOf(text)
  if (lines.length === 0) return { problems: [`лог ${name} пуст`], fullCheck: false }
  const problems: string[] = []
  if (lines[0] === '') {
    problems.push(`лог ${name}: первая строка пуста, в ней хост, каталог и команда`)
  }
  const rc = RC_RE.exec(lines[lines.length - 1])
  if (rc === null) problems.push(`лог ${name}: последняя строка не rc=<код возврата>`)
  if (!FULL_CHECK_RE.test(name)) return { problems, fullCheck: false }
  const tree = TREE_RE.exec(lines.length > 1 ? lines[1] : '')
  if (tree === null) {
    problems.push(`лог полной проверки ${name}: вторая строка не tree=<хеш дерева>`)
    return { problems, fullCheck: false }
  }
  const passed = problems.length === 0 && rc?.[1] === '0' && tree[1] === snapshot
  return { problems, fullCheck: passed }
}
// The references of a report to .log files without the Markdown emphasis around them.
function logReferences (report: string): Set<string> {
  const refs = new Set<string>()
  for (const match of report.matchAll(LOG_REF_RE)) {
    // Underscores at the start open the emphasis, which may close after :<line>;
    // more of them after a name than before it make another file name.
    const lead = /^_*/.exec(match[0])?.[0].length ?? 0
    if (match[1].length <= lead) refs.add(match[0].slice(lead))
  }
  return refs
}
// A .log the report names in the logs directory – by an absolute path or after the name
// of the directory as a path segment – must be there: <NN>-<name>.log directly in it
// among the logs, any other path as a file. An absolute path elsewhere must exist too.
// Other relative paths and bare names have no known base: a report also names files of
// subdirectories after their path and files of a stand, so they are left alone.
async function checkReferences (
  report: string, logsDir: string, names: readonly string[]
): Promise<string[]> {
  const base = basename(logsDir)
  const problems: string[] = []
  for (const ref of logReferences(report)) {
    let rel: string[] | undefined
    if (ref.startsWith(`${logsDir}/`)) {
      rel = ref.slice(logsDir.length + 1).split('/')
    } else if (isAbsolute(ref)) {
      const found = await attempt(async () => await isFile(ref))
      if (found instanceof Error) {
        problems.push(`отчёт ссылается на лог ${ref}, его не проверить: ${found.message}`)
      } else if (!found) {
        problems.push(`отчёт ссылается на лог ${ref}, которого нет`)
      }
    } else {
      // The first segment: a copy of the directory inside it is one more subdirectory.
      const parts = ref.split('/')
      const at = parts.indexOf(base)
      if (at >= 0) rel = parts.slice(at + 1)
    }
    if (rel === undefined) continue
    if (rel.length === 1 && LOG_RE.test(rel[0])) {
      if (!names.includes(rel[0])) {
        problems.push(`отчёт ссылается на лог ${ref}, которого нет в ${logsDir}`)
      }
      continue
    }
    const other = join(logsDir, ...rel)
    const found = await attempt(async () => await isFile(other))
    if (found instanceof Error) {
      problems.push(`отчёт ссылается на ${ref}, его не проверить: ${found.message}`)
    } else if (!found) {
      problems.push(`отчёт ссылается на ${ref}, которого нет в ${logsDir}`)
    }
  }
  return problems
}
// The logs of a turn: the problems of each and the passed full check on the snapshot.
async function checkLogs (
  input: ReportInput, report: string
): Promise<ReportCheck> {
  const { answer, logsDir } = input
  const entries = await attempt(async () =>
    await readdir(logsDir, { withFileTypes: true }))
  if (entries instanceof Error) {
    return { problems: [`каталог логов ${logsDir} не читается: ${entries.message}`] }
  }
  const names = entries
    .filter((entry) => entry.isFile() && LOG_RE.test(entry.name))
    .map((entry) => entry.name)
    .sort()
  const problems: string[] = []
  const done = answer.status === 'DONE' || answer.status === 'DONE_WITH_CONCERNS'
  if (done && names.length === 0) {
    problems.push(`в каталоге логов ${logsDir} нет ни одного лога <NN>-<имя>.log`)
  }
  let fullCheck: string | undefined
  for (const name of names) {
    const text = await attempt(async () => await readFile(join(logsDir, name), 'utf8'))
    if (text instanceof Error) {
      problems.push(`лог ${name} не читается: ${text.message}`)
      continue
    }
    const log = checkLog(name, text, input.snapshot)
    problems.push(...log.problems)
    if (log.fullCheck) fullCheck = join(logsDir, name)
  }
  problems.push(...await checkReferences(report, logsDir, names))
  return fullCheck === undefined ? { problems } : { problems, fullCheck }
}
// The check shared by the executor and the fixer: what the report and the logs of a turn
// say against the files, the given paths and the snapshot after the turn.
export async function checkReport (input: ReportInput): Promise<ReportCheck> {
  const { answer, reportPath, logsDir } = input
  const problems: string[] = []
  if (answer.report_path !== reportPath) {
    problems.push(`report_path ${answer.report_path}: ожидался ${reportPath}`)
  }
  let report = ''
  const isReport = await attempt(async () => await isFile(reportPath))
  const text = isReport === true
    ? await attempt(async () => await readFile(reportPath, 'utf8'))
    : isReport
  if (text instanceof Error) {
    problems.push(`файл отчёта ${reportPath} не читается: ${text.message}`)
  } else if (text === false) {
    problems.push(`нет файла отчёта ${reportPath}`)
  } else {
    report = text
    if (report.trim() === '') problems.push(`файл отчёта ${reportPath} пуст`)
  }
  let fullCheck: string | undefined
  const isLogs = await attempt(async () => await isDirectory(logsDir))
  if (isLogs instanceof Error) {
    problems.push(`каталог логов ${logsDir} не читается: ${isLogs.message}`)
  } else if (isLogs) {
    const logs = await checkLogs(input, report)
    problems.push(...logs.problems)
    fullCheck = logs.fullCheck
  } else {
    problems.push(`нет каталога логов ${logsDir}`)
  }
  // NEEDS_CONTEXT and BLOCKED go on with their status: the spec may be left unapplied.
  const done = answer.status === 'DONE' || answer.status === 'DONE_WITH_CONCERNS'
  if (done) {
    problems.push(...input.attachments.map((line) =>
      `вложения спеки расходятся: ${line}`))
  }
  return fullCheck === undefined ? { problems } : { problems, fullCheck }
}
function returnNote (
  data: ExecutionData, problems: readonly string[], comment: string
): string {
  const told = comment === '' ? '' : `\nКомментарий пользователя: ${comment}\n`
  return 'Регламент вернул ответ: отчёт противоречит артефактам.\n' +
    problems.map((problem) => `- ${problem}\n`).join('') + told +
    `\nИсправить перечисленное в том же отчёте ${data.run.reportPath} и каталоге ` +
    `логов ${data.run.logsDir} и ответить заново по схеме задания. Задание ниже ` +
    'повторено для справки. Если спека уже применена, уже сделанное не переделывать: ' +
    'сверка её базы теперь не совпадёт, и это не повод для BLOCKED, а шаги задания ' +
    'выполнять только ради перечисленного, например копирование вложений при их ' +
    'расхождении. Если спека не применялась, выполнить задание целиком. После правки ' +
    'кода нужна новая полная проверка.'
}
async function returnReport (
  ctx: StageContext, data: ExecutionData, problems: readonly string[], comment: string
): Promise<StageStep> {
  await requestWorker(ctx, data, returnNote(data, problems, comment))
  return { kind: 'continue', data }
}
// A spec of fixes of an amendment in the queue replaces the check of the architect, so a
// status other than DONE would never reach it: the next turn gets it as an event.
function withStatus (data: ExecutionData): ExecutionData {
  const { run } = data
  const status = run.answer?.status
  if (status === undefined || status === 'DONE') return data
  if ((data.check?.queued ?? []).length === 0) return data
  const event = `Запуск ${whose(run)} ${run.n} закончил со статусом ${status}, отчёт ` +
    `${run.reportPath}: его проверку архитектором заменила спека исправлений по ` +
    'поправке из очереди.'
  return withCheck(data, { events: [...(data.check?.events ?? []), event] })
}
export async function checkExecutorReport (
  ctx: StageContext, data: ExecutionData
): Promise<StageStep> {
  const run = data.run
  if (run.answer === undefined || run.snapshot === undefined) {
    throw new Error(`the run ${run.n} of the ${whom(run)} has no answer`)
  }
  const check = await checkReport({
    answer: run.answer,
    reportPath: run.reportPath,
    logsDir: run.logsDir,
    snapshot: run.snapshot,
    attachments: run.attachments ?? []
  })
  if (check.problems.length === 0) {
    await ctx.ledger.event(`отчёт ${whose(run)} ${run.n} прошёл проверку: статус ` +
      `${run.answer.status}, полная проверка на итоговом снимке – ` +
      `${check.fullCheck ?? 'нет'}`)
    const passed: ExecutionData = {
      ...data,
      step: 'architect',
      run: { ...run, returns: 0, problems: undefined, fullCheck: check.fullCheck }
    }
    return await checkNext(ctx, withStatus(passed))
  }
  const returns = (run.returns ?? 0) + 1
  await ctx.ledger.event(`отчёт ${whose(run)} ${run.n} не прошёл проверку ` +
    `(${String(returns)} подряд): ${check.problems.join('; ')}`)
  const held = { ...run, returns, problems: check.problems, fullCheck: undefined }
  if (returns > MAX_REPORT_RETURNS) {
    await ctx.prompt(`Отчёт ${whose(run)} не прошёл проверку`, REPORT_FORM)
    const rejected: ExecutionData = { ...data, step: 'rejected', run: held }
    return { kind: 'continue', data: rejected }
  }
  const back: ExecutionData = { ...data, step: 'executor', run: held }
  return await returnReport(ctx, back, check.problems, '')
}
export async function reportForm (
  ctx: FormContext, data: ExecutionData
): Promise<unknown> {
  // An amendment fix took the place of the rejected report: the form closes, and its
  // value finds no step rejected.
  if (data.step !== 'rejected') return 'stale'
  const ui = ctx.ui
  if (ui === undefined || !ui.hasUI) return undefined
  const again = `Вернуть ${whom(data.run)} ещё раз`
  const choice = await ui.ui.select(`Отчёт ${whose(data.run)} ${data.run.n} ` +
    `${String(data.run.returns ?? 0)} раза подряд не прошёл проверку: ` +
    `${(data.run.problems ?? []).join('; ')}`, [again, LATER])
  if (choice !== again) return undefined
  const comment = await ui.ui.input(`Комментарий ${whom(data.run)}`,
    'можно оставить пустым')
  return { comment: comment?.trim() ?? '', run: `${whose(data.run)} ${data.run.n}` }
}
export async function reportFormAnswer (
  ctx: StageContext, data: ExecutionData, value: unknown
): Promise<StageStep> {
  // A late value of the form of an earlier rejected run finds another run.
  const given = value as { comment: string, run?: string }
  if (data.step !== 'rejected' || given.run !== `${whose(data.run)} ${data.run.n}`) {
    return { kind: 'continue', data }
  }
  const comment = given.comment
  await ctx.ledger.event(`отчёт ${whose(data.run)} ${data.run.n}: пользователь вернул ` +
    `его ${whom(data.run)}`)
  const run = { ...data.run, returns: 0 }
  const back: ExecutionData = { ...data, step: 'executor', run }
  return await returnReport(ctx, back, data.run.problems ?? [], comment)
}
