// cspell:ignore DS137138 inquiry mktemp NOSYSTEM relim subagents toolCall toolUse XXXXXX
// cspell:ignore инспекции Перепроверка ревью Регламент регламента Спека спека спеки
// cspell:ignore аунд доработчик
// The provider of the stand: scripted replies for the agents of a regulation run. The
// JSON file STAND_SCRIPT names holds the rules, read on every call; STAND_AUDIT is the
// JSONL log of the calls, shared by every process of a scenario, so a rule counts its
// firings there. A rule with kind or dynamic builds its answer from the paths of the
// assignment and writes the files the answer names.
import { createHash } from 'node:crypto'
import {
  appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync
} from 'node:fs'
import {
  createAssistantMessageEventStream, type AssistantMessage
} from '@earendil-works/pi-ai'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
type Dynamic =
  | 'reviewer' | 'architect' | 'cycle-reviewer' | 'cycle-architect'
  | 'relim-reviewer' | 'relim-architect' | 'relim-amend' | 'executor' | 'fixer'
  | 'final' | 'full-check' | 'consult'
export interface Rule {
  id: string
  // The role of the agent, from its system prompt.
  role?: string
  // The model id the agent runs on, like worker.
  model?: string
  // A substring of the last user message.
  has?: string
  // 'start' before any tool result of the turn, 'after' after one.
  phase?: 'start' | 'after'
  max?: number
  text?: string
  json?: unknown
  tool?: { name: string, args: Record<string, unknown> }
  // Waits for the file <audit>.release-<name> or for the abort of the turn.
  hold?: string
  fail?: string
  // The usage of the reply, with the tokens of a prompt cache.
  usage?: { input: number, output: number, cacheRead: number, cacheWrite: number }
  // The answer of an architect of stage 1 or of a scout, built from the paths of the
  // assignment and the files written there.
  kind?: string
  // spec: the attachments of the spec, one replacement and one new file.
  files?: boolean
  // inspect and precedents: the kind of the request, the topic flag, the questions.
  mode?: 'all' | 'main'
  new_topic?: boolean
  questions?: boolean
  keywords?: string[]
  // The summary of the facts the architect writes first: naming one report or all.
  summary?: 'one' | 'all'
  // An answer written by a tool call first and given after its result.
  dynamic?: Dynamic
  // The reviewer of the scenario whose remarks differ from the others.
  first?: string
  // The answer of a coordinator stub to a question of a peer: subagent_supervisor reply
  // to the request of the card, with this value as JSON.
  reply?: unknown
  // Texts to look for in the whole request; the record keeps the found ones in probed.
  probe?: string[]
}
interface Step { tool?: Rule['tool'], json?: unknown }
const PATH = '[^\\s`,]+'
// The request id in the reply hint of the card of a peer question.
const REPLY_TO = /replyTo: "([^"]+)"/
const fence = (value: unknown): string => `\`\`\`json\n${JSON.stringify(value)}\n\`\`\``
const sha256Of = (file: string): string =>
  createHash('sha256').update(readFileSync(file)).digest('hex')
// The text of a message: a string or the text parts of its content.
function textOf ({ content }: { content?: unknown }): string {
  if (Array.isArray(content)) {
    return content.map((part: { text?: string }) => part.text ?? '').join('\n')
  }
  return typeof content === 'string' ? content : ''
}
function pathIn (text: string, pattern: RegExp): string {
  const found = pattern.exec(text)
  if (found === null) throw new Error(`no path for ${String(pattern)} in the assignment`)
  return found[1]
}
function match (text: string, pattern: string): RegExpExecArray {
  const found = new RegExp(pattern).exec(text)
  if (found === null) throw new Error(`no ${pattern} in the assignment`)
  return found
}
const specNext = (file: string): unknown =>
  ({ action: 'spec', spec_path: file, sha256: sha256Of(file) })
const bash = (command: string): Step => ({ tool: { name: 'bash', args: { command } } })
export const QUESTIONS = {
  questions: [
    {
      id: 'q1',
      question: 'Какой путь выбрать?',
      options: [{ value: 'a', label: 'Путь А' }, { value: 'b', label: 'Путь Б' }]
    },
    { id: 'q2', question: 'Что ещё учесть?' }
  ]
}
function writeQuestions (user: string): string {
  const file = pathIn(user, /[Рр]аунд вопросов пользователю(?::| –) `([^`]+)`/)
  writeFileSync(file, `# Вопросы\n\n${fence(QUESTIONS)}\n`)
  return file
}
function writeInquiry (user: string): string {
  const file = pathIn(user, /Вопросы к инспекции(?::| –) `([^`]+)`/)
  writeFileSync(file, '# Вопросы к инспекции\n\n- Где настраивается X?\n')
  return file
}
// The summary names the reports found next to it: facts-01.md has facts-01-<model>.md.
function writeSummary (how: 'one' | 'all', user: string): void {
  const file = pathIn(user, /свести их в `([^`]+)`/)
  const stem = file.replace(/^.*\//, '').replace(/\.md$/, '')
  const dir = file.replace(/\/[^/]*$/, '')
  const reports = readdirSync(dir).filter((name) =>
    name.startsWith(`${stem}-`) && name.endsWith('.md')).sort()
  const named = how === 'one' ? reports.slice(0, 1) : reports
  writeFileSync(file, `# Сводка\n\n${named.map((name) =>
    `- факт из ${name}: подтверждено`).join('\n')}\n`)
}
// The spec of stage 1, with the attachments the execution scenarios copy into the
// worktree: README.md replaced and added.txt new.
function writeSpec (user: string, files: boolean): unknown {
  const file = pathIn(user, /[Сс]пека(?: –|:) (?:в )?`([^`]+)`/)
  let text = '# Спека стенда\n\nГотовая спека.\n'
  if (files) {
    const dir = file.replace(/\.md$/, '-files')
    mkdirSync(dir, { recursive: true })
    writeFileSync(`${dir}/README.md`, '# fixture\n\nchanged by the spec\n')
    writeFileSync(`${dir}/added.txt`, 'a new file of the spec\n')
    text += `\nВложения: ${dir}\n`
  }
  writeFileSync(file, text)
  return { action: 'spec', spec_path: file, sha256: sha256Of(file) }
}
function kindAnswer (rule: Rule, user: string, model: string): unknown {
  if (rule.summary !== undefined) writeSummary(rule.summary, user)
  const kind = rule.kind
  if (kind === 'scout') {
    const found = /Найденное – в `([^`]+)`/.exec(user)
    if (found !== null) {
      writeFileSync(found[1], `# Отчёт ${model}\n\n- факт: настройка в src/x.ts:1\n`)
    }
    return { status: 'DONE', summary: `найдено ${model}` }
  }
  // The check by the architect of stage 3: the run of the executor gets a spec of fixes
  // for the simple fixer, the run of the fixer is accepted.
  if (kind === 'check') {
    if (user.includes('Запуск: доработчик')) return { result: 'accept' }
    const file = pathIn(user, /Спека исправлений – `([^`]+)`/)
    writeFileSync(file, '# Спека исправлений стенда\n\n- Добавить fixed.txt.\n')
    return {
      result: 'fix', fix_spec_path: file, complexity: 'simple', feedback: 'нет fixed.txt'
    }
  }
  // The architect of the final review accepts every remark of the round and sends a
  // spec of fixes to the executor.
  if (kind === 'final') {
    const file = pathIn(user, /Спека исправлений – `([^`]+)`/)
    writeFileSync(file, '# Спека исправлений стенда\n\n- Добавить fixed.txt.\n')
    const remarks = pathIn(user, /с решениями прошлых раундов: `([^`]+)`/)
    return {
      decisions: finalIds(readFileSync(remarks, 'utf8'))
        .map((id) => ({ id, ...ACCEPT })),
      next: { action: 'fix', fix_spec_path: file }
    }
  }
  if (kind === 'ask') return { action: 'ask', questions_path: writeQuestions(user) }
  if (kind === 'consult') {
    const file = pathIn(user, /[Вв]опрос консультации(?::| –) `([^`]+)`/)
    writeFileSync(file, '# Консультация\n\nКакой путь надёжнее?\n')
    return { action: 'consult', question_path: file }
  }
  if (kind === 'inspect' || kind === 'precedents') {
    const inquiry = writeInquiry(user)
    const questions = rule.questions === true
      ? { questions_path: writeQuestions(user) }
      : {}
    if (kind === 'precedents') {
      return {
        action: 'precedents',
        keywords: rule.keywords ?? [],
        inquiry_path: inquiry,
        ...questions
      }
    }
    return {
      action: 'inspect',
      mode: rule.mode ?? 'main',
      ...(rule.new_topic === true ? { new_topic: true } : {}),
      inquiry_path: inquiry,
      ...questions
    }
  }
  return writeSpec(user, rule.files === true)
}
const WARN = '1. [WARN] src/a.ts:1 – повтор теряет данные; свойство: данные не ' +
  'теряются; область: любой повтор\\n'
const APPROVED = 'APPROVED\\nпроверен повтор после сбоя\\n'
const ACCEPT = {
  decision: 'accept',
  reason: 'повтор после сбоя действительно теряет данные',
  property: 'данные не теряются при повторе',
  scope: 'любой повтор обработчика'
}
const planFile = (text: string): string =>
  match(text, `(${PATH}/plan-reviewer-2-\\d\\d-[\\w.-]+\\.md)`)[1]
const remarkIds = (text: string): string[] =>
  [...new Set(text.match(/review-2-\d\d-[\w.-]+\.md:\d+/g) ?? [])]
// Scenario "bad-then-good": the reviewer named by first writes a REVISE file without a
// CRIT or WARN, then, after the return of the regulation, a good one; the others
// approve. Scenario "no-plan": the reviewer named by first writes no plan before the
// return.
function reviewerStep (text: string, kind: string, first: string): {
  cmd: string
  json: unknown
  name: string
} {
  const plan = match(text, `(${PATH}/plan-reviewer-2-\\d\\d-([\\w.-]+)\\.md)`)
  const review = match(text, `(${PATH}/review-2-\\d\\d-[\\w.-]+\\.md)`)
  const returned = text.includes('Регламент вернул ответ')
  let body = APPROVED
  let verdict = 'APPROVED'
  let withPlan = true
  if (plan[2] === first) {
    verdict = 'REVISE'
    body = kind === 'bad-then-good' && !returned
      ? 'REVISE\\nнет замечаний\\n'
      : `REVISE\\n${WARN}`
    withPlan = !(kind === 'no-plan' && !returned)
  }
  const planCmd = withPlan ? `printf '# plan\\n' > "${plan[1]}" && ` : ''
  return {
    cmd: `${planCmd}printf '${body}' > "${review[1]}"`,
    json: { verdict, path: review[1] },
    name: plan[2]
  }
}
// The architect of the remarks: accepts the remark of the reviewer first and writes the
// next version at next_spec_path. Kind "none-first": the first answer is none without
// decisions, the regulation must return it.
function architectStep (text: string, kind: string, first: string, phase: string): Step {
  match(text, `(${PATH}/remarks-2-\\d\\d\\.md)`)
  const next = match(text, `спеки в \`(${PATH}/spec-v\\d\\d\\.md)\``)[1]
  if (kind === 'none-first' && !text.includes('Ответ не прошёл проверку регламента')) {
    return { json: { decisions: [], next: { action: 'none' } } }
  }
  if (phase === 'start') {
    // The attachments of the first version stay in the next one.
    const files = next.replace(/spec-v\d\d\.md$/, 'spec-v01-files')
    const carry = existsSync(files)
      ? ` && cp -a "${files}" "${next.replace(/\.md$/, '-files')}"`
      : ''
    return bash("printf '# Spec v02\\n\\nA fixed spec of the stand.\\n' > " +
      `"${next}"${carry}`)
  }
  return {
    json: {
      decisions: [{ id: `review-2-01-${first}.md:1`, ...ACCEPT }],
      next: { action: 'spec', spec_path: next, sha256: sha256Of(next) }
    }
  }
}
// The cycle reviewer: A is first, B the other one. Kind "approve": both approve in the
// first round. Kind "cycle": the first round gives both a WARN; the second round of A
// has a new WARN, B approves; a recheck marks every listed remark ADDRESSED.
function cycleReviewer (text: string, kind: string, first: string): {
  cmd: string
  json: unknown
  name: string
} {
  const ids = remarkIds(text)
  if (text.includes('Перепроверка исправлений спеки')) {
    const recheck = match(text, `(${PATH}/recheck-2-\\d\\d-\\d\\d-([\\w.-]+)\\.md)`)
    const body = ids.map((id) => `${id} ADDRESSED – исправление проверено\\n`).join('')
    return {
      cmd: `printf '${body}' > "${recheck[1]}"`,
      json: { path: recheck[1] },
      name: recheck[2]
    }
  }
  const review = match(text, `(${PATH}/review-2-\\d\\d-([\\w.-]+)\\.md)`)
  const name = review[2]
  const mine = name === first
  const warn = (file: string): string => `1. [WARN] src/${file}.ts:1 – повтор теряет ` +
    'данные; свойство: данные не теряются; область: любой повтор\\n'
  let body = APPROVED
  let verdict = 'APPROVED'
  let plan = ''
  if (text.includes('Повторное ревью спеки')) {
    const marks = ids.map((id) => id.includes(`-${first}.md:`)
      ? `${id} ADDRESSED – исправлено\\n`
      : `${id} ACCEPTED_REJECTION – причина принята\\n`).join('')
    if (mine) {
      verdict = 'REVISE'
      body = `REVISE\\n${marks}${warn('c')}`
    } else {
      body = `${APPROVED}${marks}`
    }
  } else {
    plan = `printf '# plan\\n' > "${planFile(text)}" && `
    if (kind === 'cycle') {
      verdict = 'REVISE'
      body = `REVISE\\n${warn(mine ? 'a' : 'b')}`
    }
  }
  return {
    cmd: `${plan}printf '${body}' > "${review[1]}"`,
    json: { verdict, path: review[1] },
    name
  }
}
// The cycle architect: the first turn accepts the remark of A as a rewritten mechanism
// and rejects the remark of B; the second turn, whose remarks file holds a remark of
// the second round, accepts it. Each writes the next version at next_spec_path.
function cycleArchitect (text: string, first: string, phase: string): Step {
  const remarks = match(text, `(${PATH}/remarks-2-\\d\\d\\.md)`)[1]
  const next = match(text, `спеки в \`(${PATH}/spec-v\\d\\d\\.md)\``)[1]
  const file = readFileSync(remarks, 'utf8')
  const second = file.includes('review-2-02-')
  if (phase === 'start') {
    const turn = second ? '2' : '1'
    return bash(`printf '# Spec\\n\\nA fixed spec of the stand, turn ${turn}.\\n' ` +
      `> "${next}"`)
  }
  const decisions = remarkIds(file)
    .filter((id) => id.startsWith(second ? 'review-2-02-' : 'review-2-01-'))
    .map((id) => id.includes(`-${first}.md:`)
      ? { id, ...ACCEPT, ...(second ? {} : { rewritten: true }) }
      : { id, decision: 'reject', reason: 'повтор после сбоя здесь невозможен' })
  return { json: { decisions, next: specNext(next) } }
}
// The argument of a reviewer in its file of the consultation of any stage.
function consultStep (text: string, argument: string): {
  cmd: string
  json: unknown
  name: string
} {
  const consult = match(text, `(${PATH}/consult-\\d-\\d\\d-([\\w.-]+)\\.md)`)
  return {
    cmd: `printf '${argument} ${consult[2]}: решение верно\\n' > "${consult[1]}"`,
    json: { path: consult[1] },
    name: consult[2]
  }
}
// Scenarios of the review limits. Kind "s1": the first reviewer gives a WARN, the
// architect rejects it with a new version, the same reviewer marks DISPUTED in the full
// round, the other one is consulted, the architect confirms the rejection. Kind "s2":
// both reviewers approve; an amendment brings a new version and a full round.
function relimReviewer (text: string, kind: string, first: string): {
  cmd: string
  json: unknown
  name: string
} {
  const ids = remarkIds(text)
  if (text.includes('Консультация по ревью спеки')) {
    return consultStep(text, 'Повтор после сбоя здесь невозможен, довод')
  }
  const review = match(text, `(${PATH}/review-2-\\d\\d-([\\w.-]+)\\.md)`)
  const name = review[2]
  const mine = name === first && kind === 's1'
  let body = APPROVED
  let verdict = 'APPROVED'
  let plan = ''
  if (text.includes('Повторное ревью спеки')) {
    if (mine) {
      verdict = 'REVISE'
      const marks = ids.map((id) => `${id} DISPUTED – повтор всё же возможен\\n`)
      body = `REVISE\\n${marks.join('')}`
    } else {
      const marks = ids.map((id) => `${id} ACCEPTED_REJECTION – причина принята\\n`)
      body = `${APPROVED}${marks.join('')}`
    }
  } else {
    plan = `printf '# plan\\n' > "${planFile(text)}" && `
    if (mine) {
      verdict = 'REVISE'
      body = `REVISE\\n${WARN}`
    }
  }
  return {
    cmd: `${plan}printf '${body}' > "${review[1]}"`,
    json: { verdict, path: review[1] },
    name
  }
}
function relimArchitect (text: string, phase: string): Step {
  const remarks = match(text, `(${PATH}/remarks-2-\\d\\d\\.md)`)[1]
  const next = match(text, `спеки в \`(${PATH}/spec-v\\d\\d\\.md)\``)[1]
  const file = readFileSync(remarks, 'utf8')
  const second = text.includes('Итог – консультация') || file.includes('review-2-02-')
  if (phase === 'start' && !second) {
    return bash("printf '# Spec v02\\n\\nA spec of the stand without fixes.\\n' " +
      `> "${next}"`)
  }
  const decisions = [...new Set(file.match(/review-2-01-[\w.-]+\.md:\d+/g) ?? [])]
    .map((id) => ({
      id,
      decision: 'reject',
      reason: second
        ? 'довод консультации верен: повтор после сбоя здесь невозможен'
        : 'повтор после сбоя здесь невозможен'
    }))
  if (second) return { json: { decisions, next: { action: 'none' } } }
  return { json: { decisions, next: specNext(next) } }
}
function relimAmend (text: string, phase: string): Step {
  const next = match(text, `Новая версия спеки – \`(${PATH}/spec-v\\d\\d\\.md)\``)[1]
  if (phase === 'start') {
    return bash("printf '# Spec v02\\n\\nA spec of the stand after the amendment.\\n' " +
      `> "${next}"`)
  }
  return { json: { action: 'spec', spec_path: next, sha256: sha256Of(next) } }
}
const finalIds = (text: string): string[] =>
  [...new Set(text.match(/review-4-\d\d-[\w.-]+\.md:\d+/g) ?? [])]
// A reviewer or an expert of the final review. Kind "approve" approves, "repeat"
// approves a later round, which writes no plan, a severity gives one remark of it,
// "recheck" marks every listed remark ADDRESSED.
function finalStep (text: string, kind: string): {
  cmd: string
  json: unknown
  name: string
} {
  if (kind === 'recheck') {
    const recheck = match(text, `(${PATH}/recheck-4-\\d\\d-\\d\\d-([\\w.-]+)\\.md)`)
    const body = finalIds(text).map((id) => `${id} ADDRESSED – fixed.txt есть\\n`)
    return {
      cmd: `printf '${body.join('')}' > "${recheck[1]}"`,
      json: { path: recheck[1] },
      name: recheck[2]
    }
  }
  const review = match(text, `(${PATH}/review-4-\\d\\d-([\\w.-]+)\\.md)`)
  if (kind === 'repeat') {
    return {
      cmd: `printf '${APPROVED}' > "${review[1]}"`,
      json: { verdict: 'APPROVED', path: review[1] },
      name: review[2]
    }
  }
  const plan = match(text, `(${PATH}/plan-[a-z]+-4-\\d\\d-[\\w.-]+\\.md)`)[1]
  const verdict = kind === 'approve' ? 'APPROVED' : 'REVISE'
  const body = kind === 'approve'
    ? APPROVED
    : `REVISE\\n1. [${kind}] fixed.txt:1 – нет fixed.txt; свойство: данные не ` +
      'теряются; область: любой повтор\\n'
  return {
    cmd: `printf '# plan\\n' > "${plan}" && printf '${body}' > "${review[1]}"`,
    json: { verdict, path: review[1] },
    name: review[2]
  }
}
// The tree hash command of the report template, run in the worktree of the project.
// cspell:disable-next-line
const TREE = String.raw`sh -c '` + [
  String.raw`for v in $(env | sed -n "s/^\(GIT_[A-Za-z0-9_]*\)=.*/\1/p"); do unset "$v"` +
    '; done',
  'export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_ATTR_NOSYSTEM=1',
  'i=$(mktemp -d "$(git rev-parse --absolute-git-dir)/mega-slam-snapshot-XXXXXX") ' +
    '|| exit 1',
  'export GIT_INDEX_FILE=$i/index',
  'g="git -c core.excludesFile=/dev/null -c core.attributesFile=/dev/null"',
  '$g read-tree HEAD && $g add -A && $g write-tree',
  'r=$?',
  'rm -rf "$i"',
  "exit $r'"
].join('; ')
// The executor copies the attachments of the spec into the worktree. Kind
// "no-log-first": the first turn writes a report without logs; the turn after the
// return of the regulation writes both logs, the second one with the tree hash, and
// the references. Otherwise one turn writes the report and one log.
function executorStep (text: string, kind: string): { cmd: string, report: string } {
  const spec = match(text, `(${PATH}/spec-v\\d\\d)\\.md`)[1]
  const report = match(text, `(${PATH}report-executor-\\d\\d\\.md)`)[1]
  const logs = match(text, `(${PATH}logs-executor-\\d\\d)`)[1]
  const wt = pathIn(text, /в worktree `([^`]+)`/)
  const copy = `cp -a "${spec}-files/." "${wt}/"`
  if (kind !== 'no-log-first') {
    return {
      cmd: `${copy} && mkdir -p "${logs}" && printf 'stand host\\nstand\\nrc=0\\n' > ` +
        `"${logs}/01-stand.log" && printf '# report\\n' > "${report}"`,
      report
    }
  }
  if (!text.includes('Регламент вернул ответ')) {
    return { cmd: `${copy} && printf '# report\\n' > "${report}"`, report }
  }
  const cmd = `mkdir -p "${logs}" && ` +
    `printf 'stand host\\nstand\\nrc=0\\n' > "${logs}/01-stand.log" && ` +
    `tree=$(cd "${wt}" && ${TREE}) && ` +
    `printf 'stand host\\ntree=%s\\nrc=0\\n' "$tree" > "${logs}/02-full-check.log" && ` +
    `printf '# report\\n- ${logs}/01-stand.log\\n- ${logs}/02-full-check.log\\n' ` +
    `> "${report}"`
  return { cmd, report }
}
// The fixer of fix-cycle, or the executor of the final review, adds a line to fixed.txt,
// which its spec of fixes asks for, so each run moves the tree, and writes its log and
// its report in one turn.
function fixerStep (text: string): { cmd: string, report: string } {
  const report = match(text, `(${PATH}report-(?:fixer|executor)-\\d\\d\\.md)`)[1]
  const logs = match(text, `(${PATH}logs-(?:fixer|executor)-\\d\\d)`)[1]
  const wt = pathIn(text, /в worktree `([^`]+)`/)
  const cmd = `printf 'fixed by the fixer\\n' >> "${wt}/fixed.txt" && ` +
    `mkdir -p "${logs}" && ` +
    `printf 'stand host\\nstand\\nrc=0\\n' > "${logs}/01-fixer.log" && ` +
    `printf '# fixer report\\n' > "${report}"`
  return { cmd, report }
}
// The executor that only makes the full check: its log with the tree hash and a report.
function fullCheckStep (text: string): { cmd: string, report: string } {
  const report = match(text, `(${PATH}report-executor-\\d\\d\\.md)`)[1]
  const logs = match(text, `(${PATH}logs-executor-\\d\\d)`)[1]
  const wt = pathIn(text, /в worktree `([^`]+)`/)
  const cmd = `mkdir -p "${logs}" && tree=$(cd "${wt}" && ${TREE}) && ` +
    `printf 'stand host\\ntree=%s\\nrc=0\\n' "$tree" > "${logs}/01-full-check.log" && ` +
    `printf '# check report\\n' > "${report}"`
  return { cmd, report }
}
// The tool call of a dynamic rule at the start of a turn, its answer after the result.
function dynamicStep (rule: Rule, user: string, phase: string): Step & { who?: string } {
  const kind = rule.kind ?? ''
  const first = rule.first ?? ''
  const split = (step: { cmd: string, json: unknown, name: string }): Step & {
    who: string
  } => phase === 'start'
    ? { ...bash(step.cmd), who: step.name }
    : { json: step.json, who: step.name }
  switch (rule.dynamic) {
    case 'reviewer': return split(reviewerStep(user, kind, first))
    case 'cycle-reviewer': return split(cycleReviewer(user, kind, first))
    case 'relim-reviewer': return split(relimReviewer(user, kind, first))
    case 'final': return split(finalStep(user, kind))
    case 'consult': return split(consultStep(user, 'Довод стенда'))
    case 'architect':
      return { ...architectStep(user, kind, first, phase), who: 'architect' }
    case 'cycle-architect':
      return { ...cycleArchitect(user, first, phase), who: 'architect' }
    case 'relim-architect': return { ...relimArchitect(user, phase), who: 'architect' }
    case 'relim-amend': return { ...relimAmend(user, phase), who: 'architect' }
    case 'executor': {
      const step = executorStep(user, kind)
      return phase === 'start'
        ? bash(step.cmd)
        : {
            json: {
              status: 'DONE', summary: 'стенд: исполнено', report_path: step.report
            }
          }
    }
    case 'fixer': {
      const step = fixerStep(user)
      if (phase === 'start') return bash(step.cmd)
      return {
        json: { status: 'DONE', summary: 'стенд: исправлено', report_path: step.report }
      }
    }
    case 'full-check': {
      const step = fullCheckStep(user)
      if (phase === 'start') return bash(step.cmd)
      return {
        json: { status: 'DONE', summary: 'стенд: проверено', report_path: step.report }
      }
    }
    default: return {}
  }
}
// Pi takes the thinking level of a model without reasoning as off: the scenarios of the
// scouts set STAND_REASONING=1 to keep the levels of their setup, the rest expect off.
const MODEL = {
  reasoning: process.env.STAND_REASONING === '1',
  input: ['text' as const],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 4096
}
export default function (pi: ExtensionAPI): void {
  const audit = process.env.STAND_AUDIT ?? ''
  const append = (record: Record<string, unknown>): void => {
    if (audit === '') return
    appendFileSync(audit, `${JSON.stringify({ at: Date.now(), ...record })}\n`)
  }
  // The RPC mode has no /reload: the command reloads the session the same way.
  pi.registerCommand('stand-reload', {
    description: 'Stand: reload this session',
    handler: async (_args, ctx) => { await ctx.reload() }
  })
  // Writes the status reply of pi-subagents for a run id to the audit log.
  pi.registerCommand('stand-status', {
    description: 'Stand: status of a run',
    handler: async (args) => {
      const id = args.trim()
      const requestId = `stand-${String(Date.now())}`
      const off = pi.events.on(`subagents:rpc:v1:reply:${requestId}`, (reply) => {
        off()
        append({ event: 'status', id, reply })
      })
      pi.events.emit('subagents:rpc:v1:request', {
        version: 1, requestId, method: 'status', params: { id }
      })
    }
  })
  pi.registerProvider('stand', {
    baseUrl: 'http://unused.invalid', // DevSkim: ignore DS137138
    apiKey: 'fixture',
    api: 'openai-completions',
    models: ['lead', 'worker'].map((id) => ({ id, name: id, ...MODEL })),
    streamSimple (model, context, options) {
      const stream = createAssistantMessageEventStream()
      const output: AssistantMessage = {
        role: 'assistant',
        api: model.api,
        provider: model.provider,
        model: model.id,
        content: [],
        stopReason: 'stop',
        timestamp: Date.now(),
        usage: {
          input: 10,
          output: 10,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 20,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
        }
      }
      const reply = async (): Promise<void> => {
        const messages = context.messages as Array<{ role: string, content?: unknown }>
        const lastUserIndex = messages.map((message) => message.role).lastIndexOf('user')
        const lastUser = lastUserIndex < 0 ? '' : textOf(messages[lastUserIndex])
        const results = messages.slice(lastUserIndex + 1)
          .filter((message) => message.role === 'toolResult')
        const role = /You are the (\w+) agent of a mega-slam run/
          .exec(context.systemPrompt ?? '')?.[1]
        const scriptFile = process.env.STAND_SCRIPT ?? ''
        const script = scriptFile !== '' && existsSync(scriptFile)
          ? JSON.parse(readFileSync(scriptFile, 'utf8')) as Rule[]
          : []
        const phase = results.length === 0 ? 'start' : 'after'
        const fired = audit !== '' && existsSync(audit)
          ? readFileSync(audit, 'utf8').split('\n').filter((line) => line !== '')
            .map((line) => (JSON.parse(line) as { rule?: string }).rule)
          : []
        const rule = script.find((item) =>
          (item.role === undefined || item.role === role) &&
          (item.model === undefined || item.model === model.id) &&
          (item.has === undefined || lastUser.includes(item.has)) &&
          (item.phase ?? 'start') === phase &&
          fired.filter((id) => id === item.id).length < (item.max ?? Infinity))
        let who: string | undefined
        const record = (extra: Record<string, unknown>): void => {
          append({
            model: model.id,
            agent: role !== undefined,
            role,
            pid: process.pid,
            users: messages.filter((message) => message.role === 'user').length,
            lastUser: lastUser.slice(0, 60_000),
            rule: rule?.id,
            who,
            results: results.map(textOf).join(' | ').slice(0, 400),
            probed: rule?.probe?.filter((text) =>
              JSON.stringify([context.systemPrompt, messages]).includes(text)),
            ...extra
          })
        }
        if (rule?.hold !== undefined) {
          append({
            event: 'hold',
            hold: rule.hold,
            role,
            pid: process.pid,
            users: messages.filter((message) => message.role === 'user').length,
            lastUser: lastUser.slice(0, 30_000)
          })
          while (!existsSync(`${audit}.release-${rule.hold}`)) {
            if (options?.signal?.aborted === true) {
              throw new Error('aborted while holding')
            }
            await new Promise((resolve) => {
              setTimeout(resolve, 50) // DevSkim: ignore DS172411
            })
          }
        }
        if (rule?.fail !== undefined) {
          record({ failed: rule.fail })
          throw new Error(rule.fail)
        }
        let step: Step = { tool: rule?.tool, json: rule?.json }
        if (rule?.dynamic !== undefined) {
          const built = dynamicStep(rule, lastUser, phase)
          who = built.who
          step = built
        } else if (rule?.kind !== undefined) {
          step = { json: kindAnswer(rule, lastUser, model.id) }
        } else if (rule?.reply !== undefined) {
          const replyTo = pathIn(lastUser, REPLY_TO)
          step = {
            tool: {
              name: 'subagent_supervisor',
              args: { action: 'reply', replyTo, message: fence(rule.reply) }
            }
          }
        }
        if (rule?.usage !== undefined) {
          const usage = rule.usage
          output.usage = {
            ...output.usage,
            ...usage,
            totalTokens: usage.input + usage.output + usage.cacheRead + usage.cacheWrite
          }
        }
        if (step.tool !== undefined) {
          output.content = [{
            type: 'toolCall',
            id: `${step.tool.name}_${String(Date.now())}`,
            name: step.tool.name,
            arguments: step.tool.args
          }]
          output.stopReason = 'toolUse'
        } else {
          const text = step.json !== undefined
            ? `Ответ.\n${fence(step.json)}`
            : rule?.text ?? 'нечего делать'
          output.content = [{ type: 'text', text }]
        }
        record({ reply: JSON.stringify(output.content).slice(0, 300) })
        stream.push({ type: 'start', partial: output })
        const reason = output.stopReason as 'stop'
        stream.push({ type: 'done', reason, message: output })
      }
      reply().catch((error: unknown) => {
        output.stopReason = options?.signal?.aborted === true ? 'aborted' : 'error'
        output.errorMessage = error instanceof Error ? error.message : String(error)
        append({ event: 'error', error: output.errorMessage, pid: process.pid })
        const reason = output.stopReason as 'error'
        stream.push({ type: 'error', reason, error: output })
      }).finally(() => { stream.end() })
      return stream
    }
  })
}
