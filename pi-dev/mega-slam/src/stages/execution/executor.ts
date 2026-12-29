// cspell:ignore спеки доработчика
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { pad2 } from '../../core/fs.ts'
import { modelArgument } from '../../core/models.ts'
import type {
  AgentAnswer, AgentFailure, StageContext, StageStep
} from '../../core/stage.ts'
import { InvalidArgumentError } from '../../errors.ts'
import { isDirectory, isFile, pathExists, pathStats } from '../../paths.ts'
import { writeReviewBundle } from '../../review-bundle.ts'
import { snapshotTree } from '../../snapshot.ts'
import { baseHashes, manifest, writeReplaceDiff } from '../../spec-files.ts'
import type { FinalData } from './final.ts'
import type { FinishState } from './finish.ts'
import type { CheckState } from './fix.ts'
// The exit of spec-review and the input of execution: the approved version of the spec.
export interface ApprovedSpec {
  path: string
  sha256: string
}
export interface WorkerAnswer {
  status: 'DONE' | 'DONE_WITH_CONCERNS' | 'NEEDS_CONTEXT' | 'BLOCKED'
  summary: string
  report_path: string
}
// A spec of fixes of the architect or of an amendment and the fixer it goes to; one of
// the final review goes to the executor, which has no complexity.
export interface FixSpec {
  path: string
  complexity?: 'simple' | 'complex'
  feedback: string
}
// A launch of the executor or the fixer and what the regulation found in the work tree
// after it.
export interface ExecutorRun {
  // The two-digit number of the report and logs of the launch.
  n: string
  model: string
  reportPath: string
  logsDir: string
  answer?: WorkerAnswer
  snapshot?: string
  diff?: string
  round?: string
  // The manifest lines of the attachments that the work tree does not hold.
  attachments?: string[]
  // Refused reports of the launch in a row and the problems of the latest one.
  returns?: number
  problems?: string[]
  // The log of the full check on the snapshot after the latest accepted answer, or of
  // the check finish.ts ordered on the same snapshot.
  fullCheck?: string
  // A run by a spec of fixes: the spec and the manifest of its attachments at the
  // launch, '' without them.
  fix?: FixSpec
  manifest?: string
  // The executor runs the spec of fixes of the final review; otherwise a fixer does.
  executor?: true
  // An amendment stopped the run before its answer.
  stopped?: boolean
  // What the architect sent the run back for, until its next check: a model that
  // replaces the failed one still has it to fix.
  returned?: string
}
export interface ExecutionData {
  // 'executor' is a turn of the executor or the fixer, 'report' an answer before its
  // check, 'rejected' waits for the human by a form. 'architect' is a turn of the check
  // by the architect; the steps after it are those of fix.ts. 'final' is the final
  // review of final.ts. The rest are the steps of finish.ts on the work it passed:
  // 'full-check' is a turn of the executor, 'check-refused' a form about it and
  // 'committing' waits for the message of the commit.
  step: 'executor' | 'report' | 'architect' | 'rejected' | 'research' | 'missing' |
  'stalled' | 'refused' | 'waiting' | 'limit' | 'stopping' | 'final' | 'full-check' |
  'check-refused' | 'committing'
  spec: ApprovedSpec & { version: string }
  t0: string
  // The snapshot the architect last checked, T0 before the first check: the start of
  // the next round bundle.
  last: string
  // The manifest of the attachments at the start, '' without them: the check after the
  // run does not depend on what the run left of the attachments directory.
  manifest: string
  // The index of the executor model in the setup.
  model: number
  executorRuns: number
  diffs: number
  run: ExecutorRun
  check?: CheckState
  final?: FinalData
  // The tree the final review passed, for the commit.
  approved?: { snapshot: string, diff: string }
  finish?: FinishState
}
export const EXECUTOR_PURPOSE = 'execution:executor'
const SPEC_RE = /^spec-v([0-9]{2})\.md$/
const SHA256_RE = /^[0-9a-f]{64}$/
const SET_PARTS = ['.md', '-files/', '-edits/', '-replace.diff']
function specPart (runDir: string, version: string, part: string): string {
  return join(runDir, `spec-v${version}${part}`)
}
async function fileSha256 (path: string): Promise<string> {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}
// The input comes from the task of another stage, so its shape is checked, not trusted.
function approvedSpec (
  runDir: string, input: unknown
): ApprovedSpec & { version: string } {
  const value = (typeof input === 'object' && input !== null ? input : {}) as
    Record<string, unknown>
  const { path, sha256 } = value
  if (typeof path !== 'string' || typeof sha256 !== 'string' || !SHA256_RE.test(sha256)) {
    throw new InvalidArgumentError(
      `not an approved spec { path, sha256 }: ${String(JSON.stringify(input))}`)
  }
  const match = SPEC_RE.exec(basename(path))
  if (match === null || dirname(path) !== runDir) {
    throw new InvalidArgumentError(`not spec-v<NN>.md of the run directory: ${path}`)
  }
  return { path, sha256, version: match[1] }
}
interface BaseCheck {
  problems: string[]
  // The binary lines of the diff: it names such files without their content, so only
  // their presence is checked.
  unverified: string[]
}
// The base of the attachments is what the reviewers saw: the diff of full replacements
// made now equals the approved one, and both are absent without replacements. A file
// to replace that changed or a new file that appeared since the review breaks this,
// unless the new file already holds the attachment and the copy changes nothing.
async function checkBase (
  wtDir: string, runDir: string, version: string
): Promise<BaseCheck> {
  const files = specPart(runDir, version, '-files')
  const approved = specPart(runDir, version, '-replace.diff')
  // writeReplaceDiff leaves an empty diff when every file to replace already equals its
  // attachment, which is no replacement either.
  const hasApproved = await isFile(approved) &&
    (await readFile(approved)).length > 0
  const result = (problems: string[], unverified: string[] = []): BaseCheck =>
    ({ problems, unverified })
  // The diffs of the labelled layout of the skill lie in a directory the regulation does
  // not compare, so its replacements would go unchecked.
  const labelled = specPart(runDir, version, '-replace')
  if (await pathExists(labelled)) {
    return result([`${labelled} of a labelled layout instead of ${approved}`])
  }
  if (!await isDirectory(files)) {
    return result(hasApproved ? [`${approved} exists without ${files}`] : [])
  }
  try {
    // A symbolic link or a file among the parents of an attachment would lead cp -a of
    // the executor out of the work tree; baseHashes refuses them.
    await baseHashes(wtDir, files)
  } catch (error) {
    if (!(error instanceof InvalidArgumentError)) throw error
    return result([error.message])
  }
  const tmp = await mkdtemp(join(tmpdir(), 'mega-slam-base-'))
  try {
    const out = join(tmp, 'replace.diff')
    const written = await writeReplaceDiff(wtDir, files, out) &&
      (await readFile(out)).length > 0
    if (written !== hasApproved) {
      return result([written
        ? `files to replace in ${wtDir} without ${approved}`
        : `${approved} without files to replace in ${wtDir}`])
    }
    if (!written) return result([])
    const diff = await readFile(out)
    if (!diff.equals(await readFile(approved))) {
      return result([`files to replace in ${wtDir} differ from ${approved}`])
    }
    return result([], diff.toString('utf8').split('\n')
      .filter((line) => line.startsWith('Binary files ')))
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
}
// The SHA256 and the path of a manifest line, with the escapes of sha256sum undone.
function manifestEntry (line: string): { sha256: string, path: string } {
  const escaped = line.startsWith('\\')
  const body = escaped ? line.slice(1) : line
  const path = body.slice(66)
  return {
    sha256: body.slice(0, 64),
    path: escaped
      ? path.replace(/\\(\\|r)/g, (_match, code: string) => code === 'r' ? '\r' : '\\')
      : path
  }
}
// A path of the work tree whose parents are real directories: a symbolic link among
// them would show a file outside the tree.
async function realFile (wtDir: string, path: string): Promise<boolean> {
  let dir = wtDir
  for (const part of path.split('/').slice(0, -1)) {
    dir = join(dir, part)
    if ((await pathStats(dir, false))?.isDirectory() !== true) return false
  }
  return (await pathStats(join(wtDir, path), false))?.isFile() === true
}
// After the run every attachment of the manifest taken at the start sits in the work
// tree byte for byte. The directory of the attachments is only compared with that
// manifest: whatever the run did to it, each path is checked on its own.
async function attachmentMismatches (
  wtDir: string, files: string, expectedManifest: string
): Promise<string[]> {
  // Without attachments at the start there is nothing to compare, but a directory of
  // them that the run made is a change of the spec set all the same.
  if (expectedManifest === '') {
    return await pathExists(files) ? [`${files} appeared in the run`] : []
  }
  const problems: string[] = []
  if (!await isDirectory(files)) {
    problems.push(`no ${files} after the run`)
  } else {
    try {
      if (await manifest(files) !== expectedManifest) {
        problems.push(`${files} changed in the run`)
      }
    } catch (error) {
      if (!(error instanceof InvalidArgumentError)) throw error
      problems.push(error.message)
    }
  }
  for (const line of expectedManifest.split('\n')) {
    if (line === '') continue
    const { sha256, path } = manifestEntry(line)
    const target = join(wtDir, path)
    // A symbolic link is not the regular file the attachment was copied as.
    if (!await realFile(wtDir, path) || await fileSha256(target) !== sha256) {
      problems.push(line)
    }
  }
  return problems
}
// The bundles after an answer: from T0 and, when the architect has checked the tree
// since, the round from the snapshot of its latest check.
export async function writeBundles (
  wtDir: string, runDir: string, from: { t0: string, last: string }, n: string, to: string
): Promise<{ diff: string, round?: string }> {
  const diff = join(runDir, `diff-${n}.patch`)
  // A bundle of a number not saved yet is left by a handler that failed after writing
  // it, so the repeat after a restart writes it again.
  await rm(diff, { force: true })
  await writeReviewBundle({ workTree: wtDir, from: from.t0, to, out: diff })
  if (from.last === from.t0) return { diff }
  const round = join(runDir, `diff-${n}-round.patch`)
  await rm(round, { force: true })
  await writeReviewBundle({ workTree: wtDir, from: from.last, to, out: round })
  return { diff, round }
}
// The set of a spec or of a spec of fixes by the path of its file without .md.
export async function stemPaths (stem: string): Promise<string[]> {
  const parts: string[] = []
  for (const part of SET_PARTS) {
    const path = `${stem}${part}`
    if (await pathExists(path)) parts.push(path)
  }
  return parts
}
export async function stemSet (stem: string): Promise<string> {
  return (await stemPaths(stem)).join(', ')
}
async function specSet (runDir: string, version: string): Promise<string> {
  return await stemSet(specPart(runDir, version, ''))
}
export function isFixer (run: ExecutorRun): boolean {
  return run.fix !== undefined && run.executor !== true
}
// The genitive name of the role of a run for the ledger.
export function whose (run: ExecutorRun): string {
  return isFixer(run) ? 'доработчика' : 'исполнителя'
}
export function executorModels (ctx: StageContext): string[] {
  return (ctx.state.setup?.models.executor ?? []).map(modelArgument)
}
export function launch (ctx: StageContext, runs: number, model: string): ExecutorRun {
  const n = pad2(runs)
  return {
    n,
    model,
    reportPath: join(ctx.state.runDir, `report-executor-${n}.md`),
    logsDir: join(ctx.state.runDir, `logs-executor-${n}`)
  }
}
// The base is checked only on entry: a replacement may find the spec half applied.
function launchNote (n: string): string {
  if (n === '01') return 'первый, базу вложений регламент сверил перед ним'
  const failed = pad2(Number(n) - 1)
  return `замена отказавшего исполнителя ${failed}: сверка базы вложений в этом ` +
    'задании относится к первому запуску, перед заменой её не повторяли, и часть ' +
    'спеки может быть уже применена'
}
// What the architect sent the run back for, put before the assignment of the same
// session or, with replaced, of the model that took the failed one's place.
export function returnPreface (
  run: ExecutorRun, feedback: string, replaced = false
): string {
  // Only the executor checks the base of the attachments before it copies them.
  const done = isFixer(run)
    ? 'Уже сделанное не переделывать.'
    : 'Уже сделанное не переделывать: сверка базы вложений теперь не совпадёт, и это ' +
      'не повод для BLOCKED.'
  const head = replaced
    ? 'Архитектор вернул работу прежней модели этого запуска, она отказала, а ' +
      'расхождение отчёта с артефактами или diff осталось.'
    : 'Архитектор вернул работу: отчёт расходится с артефактами или diff.'
  const action = replaced
    ? `написать отчёт ${run.reportPath} и логи в ${run.logsDir}`
    : `обновить тот же отчёт ${run.reportPath} и логи ${run.logsDir}`
  return `${head}\n${feedback}\n\nИсправить расхождение, ${action} и ответить ` +
    `заново по схеме. ${done} После правки кода нужна новая полная проверка. Задание ` +
    'ниже повторено для справки.'
}
export function replacedPreface (run: ExecutorRun): string | undefined {
  return run.returned === undefined
    ? undefined
    : returnPreface(run, run.returned, true)
}
// A preface sends the assignment back to the same session with what to fix; revive
// brings back a session an amendment stopped, on a decision of the architect.
export async function requestExecutor (
  ctx: StageContext, data: ExecutionData, preface?: string, revive = false
): Promise<void> {
  // A file the agent left in place of the logs directory is in the list it gets back.
  if (!await pathExists(data.run.logsDir)) {
    await mkdir(data.run.logsDir, { recursive: true })
  }
  const fix = data.run.fix
  const paths = { report_path: data.run.reportPath, logs_dir: data.run.logsDir }
  await ctx.request({
    role: 'executor',
    model: data.run.model,
    ...(fix === undefined
      ? {
          template: { stage: 'execution', name: 'executor-spec' },
          data: {
            spec_set: await specSet(ctx.state.runDir, data.spec.version),
            ...paths,
            launch_note: launchNote(data.run.n)
          }
        }
      // The spec of fixes of the final review is a turn of stage 4.
      : {
          template: { stage: 'execution', name: 'executor-fix' },
          data: {
            fix_spec_set: await stemSet(fix.path.replace(/\.md$/, '')), ...paths
          },
          stageNo: '4'
        }),
    purpose: EXECUTOR_PURPOSE,
    ...(revive ? { revive } : {}),
    ...(preface === undefined ? {} : { preface })
  })
  const spec = fix === undefined ? '' : `, ${basename(fix.path)}`
  await ctx.ledger.event(preface === undefined
    ? `запуск исполнителя ${data.run.n}: ${data.run.model}${spec}`
    : `возврат исполнителю ${data.run.n}: ${data.run.model}`)
}
// The stage cannot send the spec back to review, so a refused start waits for the
// human: the core keeps the input and /mega-slam continue enters again.
async function refuse (ctx: StageContext, reason: string): Promise<never> {
  await ctx.ledger.event(`этап execution не начат: ${reason}`)
  throw new Error(`execution cannot start: ${reason}`)
}
export async function startExecutor (
  ctx: StageContext, input: unknown
): Promise<StageStep> {
  const wtDir = ctx.state.worktree?.wtDir
  if (wtDir === undefined) return await refuse(ctx, 'the run has no worktree')
  let spec: ApprovedSpec & { version: string }
  try {
    spec = approvedSpec(ctx.state.runDir, input)
  } catch (error) {
    if (!(error instanceof InvalidArgumentError)) throw error
    return await refuse(ctx, error.message)
  }
  if (!await isFile(spec.path)) return await refuse(ctx, `no file ${spec.path}`)
  const sha256 = await fileSha256(spec.path)
  if (sha256 !== spec.sha256) {
    return await refuse(ctx,
      `SHA256 of ${spec.path} is ${sha256}, approved ${spec.sha256}`)
  }
  const base = await checkBase(wtDir, ctx.state.runDir, spec.version)
  if (base.problems.length > 0) return await refuse(ctx, base.problems.join('; '))
  const models = executorModels(ctx)
  if (models.length === 0) return await refuse(ctx, 'no executor model in the setup')
  const files = specPart(ctx.state.runDir, spec.version, '-files')
  const expected = await isDirectory(files) ? await manifest(files) : ''
  const t0 = await snapshotTree(wtDir)
  await ctx.ledger.event(`версия спеки к выполнению: ${spec.path} ${spec.sha256}, ` +
    'база вложений сверена')
  if (base.unverified.length > 0) {
    await ctx.ledger.event('база двоичных замен сверена только по наличию: ' +
      base.unverified.join('; '))
  }
  await ctx.ledger.event(`снимок T0: ${t0}, до запуска исполнителя`)
  const data: ExecutionData = {
    step: 'executor',
    spec,
    t0,
    last: t0,
    manifest: expected,
    model: 0,
    executorRuns: 1,
    diffs: 0,
    run: launch(ctx, 1, models[0])
  }
  await requestExecutor(ctx, data)
  return { kind: 'continue', data }
}
// Without an answer for a run an amendment stopped: its bundles go to the architect.
export async function finishExecutor (
  ctx: StageContext, data: ExecutionData, answer: AgentAnswer | undefined
): Promise<ExecutionData> {
  const wtDir = ctx.state.worktree?.wtDir
  if (wtDir === undefined) throw new Error('the run has no worktree')
  const snapshot = await snapshotTree(wtDir)
  const diffs = data.diffs + 1
  const runDir = ctx.state.runDir
  const bundles = await writeBundles(wtDir, runDir, data, pad2(diffs), snapshot)
  // A fixer run answers for the attachments of its spec of fixes: it may change what
  // the approved spec attached.
  const fix = data.run.fix
  const attachments = fix === undefined
    ? await attachmentMismatches(wtDir, specPart(runDir, data.spec.version, '-files'),
      data.manifest)
    : await attachmentMismatches(wtDir, fix.path.replace(/\.md$/, '-files'),
      data.run.manifest ?? '')
  const round = bundles.round === undefined ? '' : `, пакет раунда ${bundles.round}`
  await ctx.ledger.event(`снимок после ${whose(data.run)} ${data.run.n}: ${snapshot}, ` +
    `пакет ${bundles.diff}${round}`)
  const of = fix === undefined ? 'вложения спеки' : 'вложения спеки исправлений'
  await ctx.ledger.event(attachments.length === 0
    ? `${of} на месте`
    : `${of} расходятся: ${attachments.join('; ')}`)
  const value = answer?.value as WorkerAnswer | undefined
  const run = { ...data.run, answer: value, snapshot, attachments }
  // A round bundle of an earlier answer of the launch does not belong to this one.
  const turn = { ...run, diff: bundles.diff, round: bundles.round }
  return { ...data, step: 'report', diffs, run: turn }
}
// The texts of the core for failures that are no fault of the model: a launch the human
// declined and an error of pi-subagents itself. AgentFailure has no kind for them, and
// the tests of the stage run the real core, so a changed text there fails them.
const DECLINED = 'запуск отменён человеком'
const SUBAGENTS = 'pi-subagents: '
// The snapshot after a failed launch of the executor or the fixer, taken to see that the
// tree is readable. A launch that may still live or pi-subagents failing for every model
// gets no next model: undefined pauses the run with the request kept, and continue
// launches it again.
export async function failedSnapshot (
  ctx: StageContext, data: ExecutionData, failed: string, reason: string
): Promise<string | undefined> {
  const wtDir = ctx.state.worktree?.wtDir
  if (wtDir === undefined) throw new Error('the run has no worktree')
  if (reason === DECLINED || reason.startsWith(SUBAGENTS)) {
    await ctx.ledger.event(`${failed}; это не отказ модели, замены нет`)
    return undefined
  }
  // Thrown here, an error of git would pause the run with a request that continue never
  // sends again, so it pauses the run as a failure instead.
  let snapshot: string
  try {
    snapshot = await snapshotTree(wtDir)
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error)
    await ctx.ledger.event(`${failed}; снимок после отказа не сделан: ${text}`)
    return undefined
  }
  await ctx.ledger.event(`снимок после отказа ${whose(data.run)} ${data.run.n}: ` +
    snapshot)
  return snapshot
}
// The index of the model after the current one, undefined past the end of the list.
export async function reserveModel (
  ctx: StageContext, data: ExecutionData, failed: string
): Promise<number | undefined> {
  const next = data.model + 1
  if (next < executorModels(ctx).length) return next
  await ctx.ledger.event(`${failed}; резервных моделей нет`)
  return undefined
}
// The core gave up on the executor after its retries: the next model of the setup takes
// the spec in its own session, as the skill takes the reserve model on a limit error.
export async function replaceExecutor (
  ctx: StageContext, data: ExecutionData, failure: AgentFailure
): Promise<StageStep | undefined> {
  const failed = `исполнитель ${data.run.model} отказал: ${failure.reason}`
  const snapshot = await failedSnapshot(ctx, data, failed, failure.reason)
  if (snapshot === undefined) return undefined
  const next = await reserveModel(ctx, data, failed)
  if (next === undefined) return undefined
  // The failed launch may have edited the spec as well; a replacement gets only the
  // approved text, as the first launch did. A run by a spec of fixes follows the
  // approved spec already carried out, which nothing compares any more.
  const { fix, executor, manifest: attached, returned } = data.run
  const spec = data.spec.path
  // A spec the regulation cannot reach or read cannot show the approved SHA256 either;
  // no error of the check leaves the handler, so the run pauses for continue.
  const sha256 = fix !== undefined
    ? data.spec.sha256
    : await isFile(spec)
      .then(async (file) => file ? await fileSha256(spec) : '')
      .catch(() => '')
  if (sha256 !== data.spec.sha256) {
    await ctx.ledger.event(`${failed}; ${spec} изменена после одобрения, замены нет`)
    return undefined
  }
  const models = executorModels(ctx)
  const runs = data.executorRuns + 1
  const updated: ExecutionData = {
    ...data,
    model: next,
    executorRuns: runs,
    run: {
      ...launch(ctx, runs, models[next]), returned, fix, executor, manifest: attached
    }
  }
  await ctx.ledger.event(`${failed}; его заменяет ${models[next]}`)
  await requestExecutor(ctx, updated, replacedPreface(updated.run))
  return { kind: 'continue', data: updated }
}
