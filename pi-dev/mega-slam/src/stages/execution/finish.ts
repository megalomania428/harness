// cspell:ignore коммита коммитов прогоне доработке спека спеки ревью проревьюенных
// cspell:ignore спекой закоммитить незакоммиченные закоммичены pathspecs unlogged
// The end of stage 4: a full check on the approved tree, the message of the moderator,
// one commit of the approved diff and the outcome of the run. Anything that moves the
// tree or the plan of the run on the way goes back to the final review of final.ts.
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pad2 } from '../../core/fs.ts'
import type { Answers } from '../../core/questions.ts'
import type {
  AgentAnswer, AgentFailure, FormContext, StageContext, StageStep
} from '../../core/stage.ts'
import type { WorktreeInfo } from '../../core/state.ts'
import { commitProject } from '../../commit.ts'
import { StepFailedError } from '../../errors.ts'
import { gitChecked, gitText, runGit } from '../../git.ts'
import { isDirectory, isFile, pathExists } from '../../paths.ts'
import { snapshotTree } from '../../snapshot.ts'
import { exitHold } from '../spec-review/limits.ts'
import {
  executorModels, failedSnapshot, launch, reserveModel, type ExecutionData,
  type ExecutorRun, type WorkerAnswer
} from './executor.ts'
import { reviewOn, treeChanged } from './final.ts'
import { MAX_REPORT_RETURNS, checkReport } from './report.ts'
export const CHECK_PURPOSE = 'execution:full-check:'
export const COMMIT_PURPOSE = 'execution:commit:'
export const CHECK_FORM = 'finish:check:'
export const BRANCH_FORM = 'finish:branch:'
export const MESSAGE_QUESTION = 'commit-4-'
const STAGE_NO = '4'
const MAX_FAILURES = 3
const MAX_REFUSED = 3
// Any trailer of a person or a model, such as Co-Authored-By or Signed-off-by.
const TRAILER_RE = /\b[\w-]+-by\s*:/i
const LOGS_RE = /^logs-(executor|fixer)-[0-9]{2}$/
const FULL_CHECK_RE = /^[0-9]{2}-full-check\.log$/
const ITEM_RE = /^(?:[-*+]|[0-9]+[.)])\s+/
const HEADING_RE = /^#+(?=\s)/
// A decision the architect numbered itself, whatever markup stands before the number.
const NUMBERED_RE = /^(?:(?:[-*+]|[0-9]+[.)])\s+|#+\s+)?(?=[*_]*A[0-9]+(?![\p{L}0-9]))/u
const ITEM_CHARS = 200
const REPEAT = 'Повторить полную проверку'
const TO_ARCHITECT = 'Передать архитектору'
const LATER = 'Отложить'
export interface FinishState {
  // Messages asked of the moderator and of the human: the number in their tags, never
  // reused, so a late answer applies to nothing.
  asks: number
  // Refused messages of the moderator in a row.
  refused: number
  // Full checks in a row that did not pass, and the tree they are counted on.
  failures: number
  failedOn?: string
  // The latest run of the executor that only makes the full check.
  check?: ExecutorRun
  // Why the form of step check-refused waits for the human.
  reason?: string
  // The failure of the model of the check whose replacement waits for the branch.
  lost?: string
}
export function finishState (asks = 0): FinishState {
  return { asks, refused: 0, failures: 0 }
}
function finishOf (data: ExecutionData): FinishState {
  return data.finish ?? finishState()
}
function withFinish (data: ExecutionData, patch: Partial<FinishState>): ExecutionData {
  return { ...data, finish: { ...finishOf(data), ...patch } }
}
function go (data: ExecutionData): StageStep {
  return { kind: 'continue', data }
}
function worktreeOf (ctx: StageContext): WorktreeInfo {
  const info = ctx.state.worktree
  if (info === undefined) throw new Error('the run has no worktree')
  return info
}
function approvedOf (data: ExecutionData): string {
  if (data.approved === undefined) throw new Error('the run has no approved tree')
  return data.approved.snapshot
}
// Both sides of a rename are names of their own, so a commit of them takes it whole.
// The flag keeps a submodule with ignore=all in the list.
async function namesBetween (
  wtDir: string, from: string, to: string, ...only: string[]
): Promise<string[]> {
  const args = ['diff-tree', '-r', '-z', '--name-only', '--no-renames',
    '--ignore-submodules=none', ...only, from, to, '--']
  const { stdout } = await gitChecked(args, { cwd: wtDir })
  const text = stdout.toString('utf8')
  if (!Buffer.from(text).equals(stdout)) {
    throw new StepFailedError(`имя изменённого файла в ${wtDir} не в UTF-8`)
  }
  return text.split('\0').filter((name) => name !== '')
}
// The mode and blob of a file of a tree; undefined without the name and for a submodule.
async function fileIn (
  wtDir: string, rev: string, name: string
): Promise<{ mode: string, blob: string } | undefined> {
  const line = await gitText(['--literal-pathspecs', 'ls-tree', '-z', rev, '--', name],
    { cwd: wtDir })
  const [mode, type, blob] = line.split(/[ \t]/)
  return type === 'blob' ? { mode, blob } : undefined
}
// The blob git would store for a content at this name. hash-object takes it from a file
// outside the work tree and filters it as the name asks.
async function storedBlob (wtDir: string, blob: string, name: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'mega-slam-filter-'))
  try {
    const path = join(dir, 'approved')
    const content = await gitChecked(['cat-file', 'blob', blob], { cwd: wtDir })
    await writeFile(path, content.stdout)
    return await gitText(['hash-object', `--path=${name}`, path], { cwd: wtDir })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
async function isAsApproved (
  wtDir: string, rev: string, approved: string, name: string
): Promise<boolean> {
  const kept = await fileIn(wtDir, rev, name)
  const wanted = await fileIn(wtDir, approved, name)
  if (kept === undefined || wanted === undefined || kept.mode !== wanted.mode) {
    return false
  }
  // git filters regular files only, never the target of a symlink.
  if (wanted.mode.startsWith('100') &&
    kept.blob === await storedBlob(wtDir, wanted.blob, name)) return true
  const options = { cwd: wtDir }
  // A required filter without smudge fails every checkout: no approved content then.
  const out = await runGit(['cat-file', '--filters', `${rev}:${name}`], options)
  if (out.code !== 0) return false
  const content = await gitChecked(['cat-file', 'blob', wanted.blob], options)
  return out.stdout.equals(content.stdout)
}
// The files of a commit that are not as approved. A filter of the user, such as git-lfs
// or core.autocrlf, stores a file otherwise than the snapshot, taken without it: such a
// file is as approved when the commit has what git stores for the approved content or
// a checkout of the commit gives that content. only narrows the check to its names.
async function differing (
  wtDir: string, rev: string, approved: string, only?: readonly string[]
): Promise<string[]> {
  const found: string[] = []
  const names = await namesBetween(wtDir, rev, approved)
  for (const name of names.filter((item) => only?.includes(item) !== false)) {
    if (!await isAsApproved(wtDir, rev, approved, name)) found.push(name)
  }
  return found
}
async function headOf ({ wtDir, branch }: WorktreeInfo): Promise<string> {
  const run = await runGit(['symbolic-ref', '--quiet', 'HEAD'], { cwd: wtDir })
  const ref = run.stdout.toString('utf8').trim()
  if (ref !== `refs/heads/${branch}`) {
    throw new StepFailedError(`HEAD в ${wtDir} – ` +
      `${ref === '' ? 'отсоединён' : ref} вместо ветки ${branch}: переключить дерево ` +
      `на ${branch} и продолжить прогон`)
  }
  return await gitText(['rev-parse', 'HEAD'], { cwd: wtDir })
}
// The commit has the files of the approved diff as the approved tree has them and every
// other file, changed before T0 or not, as the start of the run has it.
async function commitProblems (
  info: WorktreeInfo, data: ExecutionData, sha: string
): Promise<string[]> {
  const { wtDir, head } = info
  const approved = approvedOf(data)
  const paths = await namesBetween(wtDir, data.t0, approved)
  const missed = await differing(wtDir, sha, approved, paths)
  const taken = await namesBetween(wtDir, head, sha)
  return [
    ...missed,
    ...taken.filter((name) => !paths.includes(name))
  ]
}
// The files of the approved diff the commit changes: work that took a change made before
// T0 back leaves its file as the start of the run has it.
async function commitPaths (info: WorktreeInfo, data: ExecutionData): Promise<string[]> {
  const { wtDir, head } = info
  const approved = approvedOf(data)
  const paths = await namesBetween(wtDir, data.t0, approved)
  return await differing(wtDir, head, approved, paths)
}
// The commit a handler made before it failed or the process died: the only child of the
// start of the run with the approved files. The human may have mended it, so its
// message is not compared with the one asked for; the caller checks it by the rules.
async function runCommit (
  info: WorktreeInfo, data: ExecutionData
): Promise<string | undefined> {
  const { wtDir, head } = info
  const sha = await headOf(info)
  if (sha === head) return undefined
  const line = await gitText(['rev-list', '--parents', '-n', '1', sha], { cwd: wtDir })
  if (line !== `${sha} ${head}`) {
    throw new StepFailedError(`HEAD в ${wtDir} – ${sha}, это не один коммит прогона ` +
      `поверх ${head}: исправить ветку и продолжить прогон`)
  }
  const problems = await commitProblems(info, data, sha)
  if (problems.length > 0) {
    throw new StepFailedError(`коммит ${sha} в ${wtDir} расходится с одобренным ` +
      `снимком ${approvedOf(data)}: ${problems.join(', ')}; исправить коммит или ` +
      `вернуть ветку на ${head} и продолжить прогон`)
  }
  return sha
}
// Before a full check the run has no commit: HEAD is its start, on its branch.
async function requireStart (info: WorktreeInfo): Promise<void> {
  const head = await headOf(info)
  if (head !== info.head) {
    throw new StepFailedError(`HEAD в ${info.wtDir} – ${head} вместо ${info.head}, а ` +
      'коммита прогона ещё не было: вернуть ветку и продолжить прогон')
  }
}
// The next step to the commit of a tree the review has just passed or passed before.
// The caller has checked the amendments: nothing holds the end of the review.
export async function finish (
  ctx: StageContext, data: ExecutionData
): Promise<StageStep> {
  const info = worktreeOf(ctx)
  await requireStart(info)
  const tree = await snapshotTree(info.wtDir)
  if (tree !== approvedOf(data)) return await treeChanged(ctx, data, tree)
  if ((await commitPaths(info, data)).length === 0) {
    return await ended(ctx, data, undefined)
  }
  if (data.run.fullCheck === undefined) return await startCheck(ctx, data)
  return await askModerator(ctx, withFinish(data, { refused: 0 }))
}
async function earlierChecks (runDir: string): Promise<string> {
  const found: string[] = []
  const entries = await readdir(runDir, { withFileTypes: true })
  const dirs = entries.filter((item) => item.isDirectory() && LOGS_RE.test(item.name))
  for (const dir of dirs.map((item) => item.name).sort()) {
    const names = await readdir(join(runDir, dir))
    found.push(...names.filter((name) => FULL_CHECK_RE.test(name)).sort()
      .map((name) => `\`${join(runDir, dir, name)}\``))
  }
  return found.length === 0 ? 'нет' : found.join(', ')
}
async function requestCheck (
  ctx: StageContext, data: ExecutionData, run: ExecutorRun, preface?: string
): Promise<void> {
  await requireStart(worktreeOf(ctx))
  if (!await pathExists(run.logsDir)) await mkdir(run.logsDir, { recursive: true })
  const { runDir, task } = ctx.state
  const plan = task.planPath === undefined ? '' : `, план \`${task.planPath}\``
  const check = 'какая она, задают инструкции проекта (`AGENTS.md`, `CLAUDE.md` и ' +
    `подобные), задание \`${join(runDir, 'task.md')}\`${plan} и одобренная спека ` +
    `\`${data.spec.path}\`; логи прежних полных проверок: ` +
    `${await earlierChecks(runDir)}. Если полная проверка нигде не задана, она – все ` +
    'проверки одобренной спеки подряд'
  await ctx.request({
    role: 'executor',
    model: run.model,
    template: { stage: 'execution', name: 'executor-check' },
    data: { check, report_path: run.reportPath, logs_dir: run.logsDir },
    stageNo: STAGE_NO,
    purpose: `${CHECK_PURPOSE}${run.n}`,
    // An amendment may have stopped the executor; for a working session it is no change.
    revive: true,
    ...(preface === undefined ? {} : { preface })
  })
  await ctx.ledger.event(`${preface === undefined ? 'запуск' : 'возврат'} полной ` +
    `проверки перед коммитом: исполнитель ${run.n}, ${run.model}`)
}
async function startCheck (
  ctx: StageContext, data: ExecutionData, model = data.model
): Promise<StageStep> {
  let runs = data.executorRuns
  let check: ExecutorRun
  // A file in place of the logs directory, such as one an agent left, costs a number.
  do {
    check = launch(ctx, ++runs, executorModels(ctx)[model])
  } while (await pathExists(check.logsDir) && !await isDirectory(check.logsDir))
  await requestCheck(ctx, data, check)
  return go({
    ...withFinish(data, { check, reason: undefined }),
    step: 'full-check',
    model,
    executorRuns: runs
  })
}
// The run a turn of the full check answers for; undefined for a turn the stage has gone
// on without.
function currentCheck (data: ExecutionData, purpose: string): ExecutorRun | undefined {
  const check = data.finish?.check
  if (data.step !== 'full-check' || check === undefined) return undefined
  return purpose === `${CHECK_PURPOSE}${check.n}` ? check : undefined
}
async function skipped (
  ctx: StageContext, data: ExecutionData, what: string
): Promise<StageStep> {
  await ctx.ledger.event(`этап ${STAGE_NO}: ${what} – пропущен, этап ушёл дальше`)
  return go(data)
}
async function refusedCheck (
  ctx: StageContext, data: ExecutionData, reason: string
): Promise<StageStep> {
  // An amendment taken during the check must not wait for the human.
  const { queued = [], architect } = data.final ?? {}
  if (queued.length > 0 || (architect?.events.length ?? 0) > 0) {
    return await toArchitect(ctx, data, reason)
  }
  const run = finishOf(data).check
  await ctx.prompt('Полная проверка перед коммитом не пройдена',
    `${CHECK_FORM}${run?.n ?? ''}`)
  return go({ ...withFinish(data, { reason }), step: 'check-refused' })
}
// The architect decides on a failed check as on an event of the final review: a spec of
// fixes, or none for a check to repeat.
async function toArchitect (
  ctx: StageContext, data: ExecutionData, reason: string
): Promise<StageStep> {
  return await reviewOn(ctx, data, 'Полная проверка перед коммитом не пройдена: ' +
    `${reason}. Код одобрен и не менялся. Прочитать отчёт и логи: дефект исправляется ` +
    'спекой исправлений (fix), сбой сети или окружения – none, тогда регламент ' +
    'повторит проверку.')
}
export async function checkDone (
  ctx: StageContext, data: ExecutionData, answer: AgentAnswer
): Promise<StageStep> {
  const run = currentCheck(data, answer.purpose)
  if (run === undefined) {
    return await skipped(ctx, data, `ответ полной проверки ${answer.agentKey}`)
  }
  const value = answer.value as WorkerAnswer
  const snapshot = await snapshotTree(worktreeOf(ctx).wtDir)
  // The review takes a moved tree as a new version, whatever the report says.
  if (snapshot !== approvedOf(data)) {
    await ctx.ledger.event(`полная проверка ${run.n}: дерево изменилось, снимок ` +
      snapshot)
    return await reviewOn(ctx, data)
  }
  const { reportPath, logsDir } = run
  const result = await checkReport({
    answer: value, reportPath, logsDir, snapshot, attachments: []
  })
  if (result.problems.length > 0) {
    const problems = result.problems.join('; ')
    const returns = (run.returns ?? 0) + 1
    const check = { ...run, returns }
    const next = withFinish(data, { check })
    await ctx.ledger.event(`отчёт полной проверки ${run.n} не прошёл сверку ` +
      `(${String(returns)} подряд): ${problems}`)
    if (returns > MAX_REPORT_RETURNS) {
      return await refusedCheck(ctx, next, `отчёт ${reportPath} противоречит ` +
        `артефактам: ${problems}`)
    }
    await requestCheck(ctx, next, check, 'Регламент вернул ответ: отчёт противоречит ' +
      `артефактам.\n- ${result.problems.join('\n- ')}\n\nИсправить перечисленное в ` +
      `том же отчёте ${reportPath} и каталоге логов ${logsDir} и ответить заново по ` +
      'схеме. Задание ниже повторено для справки.')
    return go(next)
  }
  const done = value.status === 'DONE' || value.status === 'DONE_WITH_CONCERNS'
  if (done && result.fullCheck !== undefined) {
    await ctx.ledger.event(`полная проверка ${run.n} пройдена: снимок ${snapshot}, ` +
      result.fullCheck)
    const passed = { ...data, run: { ...data.run, fullCheck: result.fullCheck } }
    return await reviewOn(ctx, withFinish(passed, { failures: 0 }))
  }
  const { failures: before, failedOn = snapshot } = finishOf(data)
  const failures = failedOn === snapshot ? before + 1 : 1
  const unlogged = done
    ? `; нет лога \`<NN>-full-check.log\` с \`tree=${snapshot}\` и \`rc=0\``
    : ''
  const reason = `исполнитель ${run.n}, статус ${value.status}, ${value.summary}; ` +
    `отчёт \`${reportPath}\`, логи \`${logsDir}\`${unlogged}`
  await ctx.ledger.event(`полная проверка не пройдена (${String(failures)} подряд): ` +
    reason)
  const next = withFinish(data, { failures, failedOn: snapshot })
  return failures >= MAX_FAILURES
    ? await refusedCheck(ctx, next, reason)
    : await toArchitect(ctx, next, reason)
}
// The next model of the executor takes the check, as it takes a spec; undefined pauses
// the run, and continue sends the request again.
export async function checkFailed (
  ctx: StageContext, data: ExecutionData, failure: AgentFailure
): Promise<StageStep | undefined> {
  const run = currentCheck(data, failure.purpose)
  if (run === undefined) {
    return await skipped(ctx, data, `отказ полной проверки ${failure.agentKey}`)
  }
  const failed = `исполнитель ${run.model} отказал на полной проверке: ${failure.reason}`
  const snapshot = await failedSnapshot(ctx, { ...data, run }, failed, failure.reason)
  if (snapshot === undefined) return undefined
  const next = await reserveModel(ctx, data, failed)
  try {
    await requireStart(worktreeOf(ctx))
  } catch (error) {
    if (!(error instanceof StepFailedError)) throw error
    // The core never calls a failed onFailure again, but it repeats the answer of a
    // form until its handler passes: this one answers itself and pauses the run there.
    await ctx.ledger.event(`${failed}; проверка ждёт: ${error.message}`)
    await ctx.prompt('Полная проверка после отказа модели ждёт ветку прогона',
      `${BRANCH_FORM}${run.n}`)
    return go(withFinish(data, { lost: failed }))
  }
  // Without a reserve and with the approved tree the core pauses and repeats the request.
  if (next === undefined && snapshot === approvedOf(data)) return undefined
  return await replaceCheck(ctx, data, failed, snapshot, next)
}
async function replaceCheck (
  ctx: StageContext, data: ExecutionData, failed: string, snapshot: string,
  next: number | undefined
): Promise<StageStep> {
  // A tree the failed run changed is a new version at once, with or without a reserve.
  if (snapshot !== approvedOf(data)) {
    await ctx.ledger.event(`${failed}; дерево изменилось, проверка его не начинается`)
    return await reviewOn(ctx, { ...data, model: next ?? data.model })
  }
  const model = next ?? data.model
  await ctx.ledger.event(`${failed}; ` + (next === undefined
    ? 'проверка повторяется той же моделью'
    : `его заменяет ${executorModels(ctx)[model]}`))
  return await startCheck(ctx, data, model)
}
export async function branchAnswer (
  ctx: StageContext, data: ExecutionData, tag: string
): Promise<StageStep> {
  const { check, lost } = finishOf(data)
  if (data.step !== 'full-check' || lost === undefined ||
    tag !== `${BRANCH_FORM}${check?.n ?? ''}`) return go(data)
  await requireStart(worktreeOf(ctx))
  const snapshot = await snapshotTree(worktreeOf(ctx).wtDir)
  const next = await reserveModel(ctx, data, lost)
  return await replaceCheck(ctx, withFinish(data, { lost: undefined }), lost, snapshot,
    next)
}
function formOpen (data: ExecutionData, tag: string): boolean {
  return data.step === 'check-refused' &&
    tag === `${CHECK_FORM}${data.finish?.check?.n ?? ''}`
}
export async function checkRefusedForm (
  ctx: FormContext, data: ExecutionData, tag: string
): Promise<unknown> {
  if (!formOpen(data, tag)) return 'stale'
  const ui = ctx.ui
  if (ui === undefined || !ui.hasUI) return undefined
  const choice = await ui.ui.select('Полная проверка перед коммитом не пройдена: ' +
    (data.finish?.reason ?? ''), [REPEAT, TO_ARCHITECT, LATER])
  if (choice === REPEAT) return { action: 'repeat' }
  if (choice !== TO_ARCHITECT) return undefined
  const comment = await ui.ui.input('Комментарий архитектору', 'можно оставить пустым')
  return { action: 'architect', comment: comment?.trim() ?? '' }
}
export async function checkRefusedAnswer (
  ctx: StageContext, data: ExecutionData, tag: string, value: unknown
): Promise<StageStep> {
  if (!formOpen(data, tag)) return go(data)
  const { action, comment = '' } = value as { action: string, comment?: string }
  const next = withFinish(data, { failures: 0 })
  if (action === 'architect') {
    const told = comment === '' ? '' : `; комментарий пользователя: ${comment}`
    return await toArchitect(ctx, next, `${data.finish?.reason ?? ''}${told}`)
  }
  await ctx.ledger.event('полная проверка перед коммитом: пользователь повторил её')
  // The review looks at the amendments and the tree again before the check starts.
  return await reviewOn(ctx, next)
}
function messageProblems (message: string): string[] {
  const problems: string[] = []
  if (message.trim() === '') problems.push('сообщение пустое')
  if (/[\r\n]/.test(message)) problems.push('сообщение не в одну строку')
  if (TRAILER_RE.test(message)) problems.push('в сообщении трейлер вида «…-by:»')
  return problems
}
async function askModerator (
  ctx: StageContext, data: ExecutionData, preface?: string
): Promise<StageStep> {
  const { wtDir, head } = worktreeOf(ctx)
  const asks = finishOf(data).asks + 1
  const stat = await gitText(['diff-tree', '-r', '--stat=100', '--stat-count=50',
    '--no-renames', '--ignore-submodules=none', data.t0, approvedOf(data), '--'],
  { cwd: wtDir })
  const log = await gitText(
    ['log', '--no-show-signature', '--format=%s', '-15', head], { cwd: wtDir })
  await ctx.request({
    role: 'moderator',
    model: ctx.state.sessionModel,
    template: { stage: 'execution', name: 'moderator-commit' },
    data: {
      task_path: join(ctx.state.runDir, 'task.md'),
      diff_stat: stat,
      git_log: log.trim() === '' ? 'нет' : log
    },
    stageNo: STAGE_NO,
    purpose: `${COMMIT_PURPOSE}${String(asks)}`,
    ...(preface === undefined ? {} : { preface })
  })
  await ctx.ledger.event(`запрос модератору: сообщение коммита ${String(asks)}`)
  return go({ ...withFinish(data, { asks }), step: 'committing' })
}
async function askHuman (
  ctx: StageContext, data: ExecutionData, reason: string
): Promise<StageStep> {
  const asks = finishOf(data).asks + 1
  await ctx.ask('Сообщение коммита', [{
    id: 'message',
    question: 'Каким сообщением закоммитить итог прогона?',
    detail: `Одна строка без трейлеров вида «…-by:». ${reason}`.slice(0, 1000)
  }], `${MESSAGE_QUESTION}${pad2(asks)}`)
  await ctx.ledger.event(`сообщение коммита – вопрос человеку: ${reason}`)
  return go({ ...withFinish(data, { asks }), step: 'committing' })
}
export async function moderatorMessage (
  ctx: StageContext, data: ExecutionData, answer: AgentAnswer
): Promise<StageStep> {
  const state = finishOf(data)
  if (data.step !== 'committing' ||
    answer.purpose !== `${COMMIT_PURPOSE}${String(state.asks)}`) {
    return await skipped(ctx, data, 'ответ модератора с сообщением коммита')
  }
  const { message } = answer.value as { message: string }
  const problems = messageProblems(message)
  if (problems.length === 0) return await commit(ctx, data, message.trim())
  const refused = state.refused + 1
  const next = withFinish(data, { refused })
  const reason = `${problems.join('; ')}: ${JSON.stringify(message)}`
  await ctx.ledger.event(`сообщение коммита не принято (${String(refused)} подряд): ` +
    reason)
  if (refused > MAX_REFUSED) {
    return await askHuman(ctx, next, `Модератор не дал годного: ${reason}`)
  }
  return await askModerator(ctx, next, `Регламент вернул сообщение коммита: ${reason}. ` +
    'Ответить заново по схеме. Задание ниже повторено для справки.')
}
// A failed moderator has no substitute: undefined pauses the run, and continue sends
// the request again.
export async function moderatorFailed (
  ctx: StageContext, data: ExecutionData, failure: AgentFailure
): Promise<StageStep | undefined> {
  const current = `${COMMIT_PURPOSE}${String(finishOf(data).asks)}`
  if (data.step === 'committing' && failure.purpose === current) return undefined
  return await skipped(ctx, data, 'отказ модератора на сообщении коммита')
}
export async function humanMessage (
  ctx: StageContext, data: ExecutionData, tag: string, answers: Answers
): Promise<StageStep> {
  if (data.step !== 'committing' ||
    tag !== `${MESSAGE_QUESTION}${pad2(finishOf(data).asks)}`) {
    return await skipped(ctx, data, 'ответ человека с сообщением коммита')
  }
  const message = answers.message?.custom ?? ''
  const problems = messageProblems(message)
  if (problems.length > 0) return await askHuman(ctx, data, problems.join('; '))
  return await commit(ctx, data, message.trim())
}
// A failure leaves the answer with the core: the run pauses, and continue comes here
// again with the same message, to a commit made already or to a new try.
async function commit (
  ctx: StageContext, data: ExecutionData, message: string
): Promise<StageStep> {
  const info = worktreeOf(ctx)
  const { wtDir } = info
  const made = await runCommit(info, data)
  if (made !== undefined) {
    await requireGoodMessage(info, made)
    await ctx.ledger.event(`коммит прогона уже сделан: ${made}`)
    return await ended(ctx, data, made)
  }
  const hold = exitHold(ctx.state.amends, data.final?.cycle.stopped === true)
  if (hold !== undefined) {
    await ctx.ledger.event(`этап ${STAGE_NO}: сообщение коммита получено, ${hold}`)
    return go({ ...data, step: 'final' })
  }
  const approved = approvedOf(data)
  const tree = await snapshotTree(wtDir)
  if (tree !== approved) return await treeChanged(ctx, data, tree)
  const paths = await commitPaths(info, data)
  // git add fails on a deleted file whose deletion is staged already, by an agent or by
  // a try a hook refused.
  await gitText(['reset', '--quiet'], { cwd: wtDir })
  // The snapshot does not see the ignore file of the user, so git add must not either;
  // it no longer matters for a file in the index.
  const added = await namesBetween(wtDir, info.head, approved, '--diff-filter=A')
  const fresh = paths.filter((name) => added.includes(name))
  if (fresh.length > 0) {
    await gitText(['--literal-pathspecs', '-c', 'core.excludesFile=/dev/null', 'add',
      '--', ...fresh], { cwd: wtDir })
  }
  await commitProject(wtDir, message, paths)
  return await ended(ctx, data, await runCommit(info, data))
}
// Anyone with the approved files can commit them, an agent with the message of the
// regulation and its own trailer too, so a found commit has to have a message the
// regulation would take.
async function requireGoodMessage (
  { wtDir, head }: WorktreeInfo, sha: string
): Promise<void> {
  const message = await gitText(
    ['log', '-1', '--no-show-signature', '--format=%B', sha], { cwd: wtDir })
  const problems = messageProblems(message)
  if (problems.length === 0) return
  throw new StepFailedError(`коммит ${sha} в ${wtDir} не принят: ` +
    `${problems.join('; ')}; исправить сообщение коммита (если его дописывает хук – в ` +
    'обход хука: `git -c core.hooksPath=/dev/null commit --amend`) или вернуть ветку ' +
    `на ${head} и продолжить прогон`)
}
// A line for each decision. Only a numbered one takes its neighbors in: a lost decision
// is worse than an extra line. No rule looks at the rest of the file: a style guessed for
// all of it loses the records written otherwise.
async function decisions (path: string): Promise<string[]> {
  if (!await isFile(path)) return []
  const lines = (await readFile(path, 'utf8')).replace(/<!--[\s\S]*?-->/g, '')
    .split(/\r?\n/)
  const items: string[] = []
  // The lists and paragraphs below a numbered heading are part of its record.
  let section = false
  // Indented lines belong to the record of a list item, blank lines or not.
  let listed = false
  // The list under a numbered paragraph belongs to its record.
  let owns = false
  let blank = true
  for (const line of lines) {
    if (line.trim() === '') {
      blank = true
      continue
    }
    const number = NUMBERED_RE.exec(line)?.[0]
    const level = HEADING_RE.exec(line)?.[0].length ?? 0
    const indented = /^\s/.test(line)
    if (number !== undefined) {
      items.push(line.slice(number.length))
      section = level > 0
      listed = number !== ''
      owns = number === ''
    } else if (level > 0) {
      items.push(line.slice(level))
      section = false
      listed = false
      owns = false
    } else if (!section && !owns && ITEM_RE.test(line)) {
      items.push(line.replace(ITEM_RE, ''))
      listed = true
    } else if (items.length > 0 && (section || !blank || (listed && indented) ||
      (owns && (indented || ITEM_RE.test(line))))) {
      items[items.length - 1] += ` ${line}`
    } else {
      items.push(line)
      listed = false
      owns = false
    }
    blank = false
  }
  return items.map((item) => item.replace(/\s+/g, ' ').trim())
    .filter((item) => item !== '')
    .map((item) => item.length > ITEM_CHARS ? `${item.slice(0, ITEM_CHARS - 1)}…` : item)
}
// The outcome in the ledger, which the coordinator gets too, and the same text to the
// human. The line with the commit is the last of it, right before the exit line of the
// core: a long outcome keeps its tail there.
async function ended (
  ctx: StageContext, data: ExecutionData, sha: string | undefined
): Promise<StageStep> {
  const { wtDir, branch, head, dirty = 0 } = worktreeOf(ctx)
  const path = join(ctx.state.runDir, 'autonomous-decisions.md')
  const made = await decisions(path)
  const count = `записей ${String(made.length)}, ${path}`
  const notes = [`решено без тебя: ${made.length === 0 ? 'нет' : count}`,
    ...made.map((item) => `решено без тебя: ${item}`)]
  if (dirty > 0) {
    notes.push(`незакоммиченные изменения основной рабочей копии (${String(dirty)}) в ` +
      'прогон не попали')
  }
  const left = await differing(wtDir, sha ?? head, approvedOf(data))
  if (left.length > 0) {
    notes.push(`изменены до снимка T0 ${data.t0} и не закоммичены: ${left.join(', ')}`)
  }
  // Only a commit found after a restart can meet an amendment given in between.
  for (const amend of ctx.state.amends) {
    notes.push(`поправка не применена, коммит уже сделан – нужна новая задача: ${amend}`)
  }
  const result = `итог прогона: WT_DIR ${wtDir}, ветка ${branch}, ` +
    (sha === undefined ? `коммита нет: изменений нет, HEAD ${head}` : `коммит ${sha}`)
  for (const line of [...notes, result]) await ctx.ledger.event(line)
  ctx.notify(`mega-slam: ${[result, ...notes].join('\n')}`)
  // A run without changes is over too: its amendments are a new task as well.
  ctx.markCommitted()
  return { kind: 'exit', result: { wtDir, branch, commit: sha } }
}
