// cspell:ignore harn reco незакоммиченные незакоммиченных неотслеживаемые
import { join } from 'node:path'
import { writeFileAtomic } from '../../core/fs.ts'
import {
  availableModels, modelArgument, modelProblem, parseModelArgument, type ModelCatalog,
  type ModelChoice
} from '../../core/models.ts'
import { SYLLABLE_RE } from '../../core/names.ts'
import type { Answers } from '../../core/questions.ts'
import { DEFAULT_VARIANT, MAX_CORRECTIONS } from '../../core/run.ts'
import type { FormContext, Stage, StageContext, StageStep } from '../../core/stage.ts'
import { MODEL_ROLES, type ModelRole, type SetupConfig } from '../../core/state.ts'
import { DirtyWorkTreeError } from '../../errors.ts'
import { VARIANTS } from '../../templates.ts'
import { createWorktree } from '../../worktree.ts'
import { DEFAULT_IDLE_MINUTES, defaultModels } from './defaults.ts'
export interface SetupData {
  step: 'moderator' | 'confirm' | 'worktree'
  proposal?: SetupConfig
  // Proposals of the moderator the checks turned down in a row.
  rejected?: number
}
const PROPOSE = 'setup:propose'
// The least numbers of models per role, as setup/answers.ts requires them.
const MIN_MODELS: Readonly<Record<ModelRole, number>> = {
  architect: 1,
  scout: 1,
  reviewer: 2,
  expert: 1,
  executor: 2,
  fixer_simple: 2,
  fixer_complex: 2
}
export const ACTIONS = {
  confirm: 'Подтвердить',
  models: 'Изменить модели роли',
  variant: 'Изменить тип архитектора',
  syllables: 'Изменить слоги worktree',
  idle: 'Изменить порог простоя',
  remark: 'Вернуть модератору с замечанием'
} as const
function sessionChoice (ctx: Pick<StageContext, 'state'>): ModelChoice {
  const choice = parseModelArgument(ctx.state.sessionModel)
  if (choice === undefined) throw new Error(`bad session model ${ctx.state.sessionModel}`)
  return choice
}
function catalogOf (ctx: StageContext): ModelCatalog {
  const catalog = ctx.catalog()
  if (catalog === undefined) throw new Error('the model registry of Pi is not available')
  return catalog
}
// The checks the answer schema cannot make: the type exists, Pi knows every model with
// its level, the syllables fit the worktree names and no role has a model twice.
export function setupProblems (catalog: ModelCatalog, config: SetupConfig): string[] {
  const problems: string[] = []
  if (!VARIANTS.some((variant) => variant.id === config.variant)) {
    problems.push(`variant ${config.variant} is not one of ` +
      VARIANTS.map((variant) => variant.id).join(', '))
  }
  for (const role of MODEL_ROLES) {
    const models = config.models[role]
    if (models.length < MIN_MODELS[role]) {
      problems.push(`${role}: fewer than ${String(MIN_MODELS[role])} models`)
    }
    if (role === 'architect' && models.length > 1) problems.push('architect: one model')
    const ids = models.map((model) => `${model.id}:${model.thinking}`)
    if (new Set(ids).size !== ids.length) problems.push(`${role}: a model twice`)
    for (const model of models) {
      const problem = modelProblem(catalog, model)
      if (problem !== undefined) problems.push(`${role}: ${problem}`)
    }
  }
  for (const name of ['repo_syllable', 'task_syllable'] as const) {
    if (!SYLLABLE_RE.test(config[name])) {
      problems.push(`${name}: not ${SYLLABLE_RE.source}`)
    }
  }
  if (!Number.isInteger(config.idle_minutes) || config.idle_minutes < 3 ||
    config.idle_minutes > 7) {
    problems.push('idle_minutes: from 3 to 7')
  }
  return problems
}
function summary (config: SetupConfig): string {
  const lines = [`Тип архитектора: ${config.variant}`]
  for (const role of MODEL_ROLES) {
    lines.push(`${role}: ` +
      config.models[role].map((model) => `${model.id}:${model.thinking}`).join(', '))
  }
  lines.push(`Слоги worktree: ${config.repo_syllable} ${config.task_syllable}`)
  lines.push(`Порог простоя: ${String(config.idle_minutes)} мин`)
  lines.push(`Обоснование: ${config.reason}`)
  return lines.join('\n')
}
// "provider/id:level, provider/id:level" as the human types a list of models.
export function parseModelList (text: string): ModelChoice[] | undefined {
  const items = text.split(',').map((item) => item.trim()).filter((item) => item !== '')
  const parsed = items.map(parseModelArgument)
  if (parsed.length === 0 || parsed.some((item) => item === undefined)) return undefined
  return parsed as ModelChoice[]
}
async function requestModerator (ctx: StageContext, preface?: string): Promise<void> {
  const architect = sessionChoice(ctx)
  await ctx.request({
    role: 'moderator',
    model: ctx.state.sessionModel,
    template: { stage: 'setup', name: 'moderator-setup' },
    data: {
      task_path: join(ctx.state.runDir, 'task.md'),
      models: availableModels(catalogOf(ctx)),
      variants: VARIANTS.map((variant) => `- ${variant.id}: ${variant.title}`).join('\n'),
      defaults: JSON.stringify({
        variant: DEFAULT_VARIANT,
        models: defaultModels(DEFAULT_VARIANT, architect),
        idle_minutes: DEFAULT_IDLE_MINUTES
      }, null, 2)
    },
    purpose: PROPOSE,
    ...(preface === undefined ? {} : { preface })
  })
}
async function makeWorktree (
  ctx: StageContext, config: SetupConfig, allowDirty: boolean
): Promise<StageStep> {
  try {
    const worktree = await createWorktree({
      mainDir: ctx.state.mainDir,
      repoSyllable: config.repo_syllable,
      taskSyllable: config.task_syllable,
      allowDirty
    })
    const { wtDir, branch, head } = worktree
    const left = worktree.dirty.length
    const info = { wtDir, branch, head, ...(allowDirty ? { dirty: left } : {}) }
    ctx.update({ worktree: info })
    const dirty = allowDirty ? `, DIRTY=${String(left)}` : ''
    await ctx.ledger.event(
      `worktree ${info.wtDir}, ветка ${info.branch}, HEAD ${info.head}${dirty}`)
    return { kind: 'exit', result: { setup: config, worktree: info } }
  } catch (error) {
    if (!(error instanceof DirtyWorkTreeError)) throw error
    await ctx.ask('Основная рабочая копия не чиста', [{
      id: 'dirty',
      question: 'В основной рабочей копии есть незакоммиченные или неотслеживаемые ' +
        'файлы. Создать worktree от HEAD без них?',
      options: [
        { value: 'allow', label: 'Создать worktree от HEAD без этих изменений' },
        { value: 'retry', label: 'Повторить после того, как я приберусь' }
      ]
    }], 'dirty')
    return { kind: 'continue', data: { step: 'worktree', proposal: config } }
  }
}
type ConfirmValue =
  | { action: 'confirm', config: SetupConfig }
  | { action: 'remark', remark: string }
// Confirmation by select and input dialogs, which every UI of Pi has; each change goes
// through the same checks as the answer of the moderator.
async function confirmForm (
  ctx: FormContext, data: SetupData
): Promise<ConfirmValue | undefined> {
  const ui = ctx.ui
  const proposal = data.proposal
  const catalog = ctx.catalog()
  if (ui === undefined || !ui.hasUI || proposal === undefined || catalog === undefined) {
    return undefined
  }
  const config: SetupConfig = structuredClone(proposal)
  for (;;) {
    const problems = setupProblems(catalog, config)
    const failed = problems.length === 0
      ? ''
      : `\nНе проходит проверку: ${problems.join('; ')}`
    const action = await ui.ui.select(`Настройка прогона\n${summary(config)}${failed}`,
      Object.values(ACTIONS))
    if (action === undefined) return undefined
    if (action === ACTIONS.confirm && problems.length > 0) {
      ui.ui.notify(`Настройка не принята: ${problems.join('; ')}`, 'warning')
      continue
    }
    if (action === ACTIONS.confirm) return { action: 'confirm', config }
    if (action === ACTIONS.remark) {
      const remark = (await ui.ui.input('Замечание модератору', 'что поправить'))?.trim()
      if (remark === undefined || remark === '') continue
      return { action: 'remark', remark }
    }
    const changed = await edit(ui.ui, action, config, catalog, sessionChoice(ctx))
    if (changed === undefined) continue
    // An edit may fix one problem at a time, so the form keeps it and shows what is left.
    Object.assign(config, changed)
  }
}
async function confirmed (
  ctx: StageContext, data: SetupData, value: ConfirmValue
): Promise<StageStep> {
  if (value.action === 'remark') {
    await ctx.ledger.event(`настройка возвращена модератору: ${value.remark}`)
    await requestModerator(ctx, `Человек вернул настройку с замечанием: ${value.remark}`)
    return { kind: 'continue', data: { step: 'moderator' } }
  }
  const config = value.config
  const problems = setupProblems(catalogOf(ctx), config)
  if (problems.length > 0) {
    await ctx.ledger.event(`настройка формы не прошла проверку: ${problems.join('; ')}`)
    await ctx.prompt('Настройка прогона', 'confirm')
    return { kind: 'continue', data }
  }
  ctx.update({ setup: config })
  await writeFileAtomic(join(ctx.state.runDir, 'setup.json'),
    `${JSON.stringify(config, null, 2)}\n`)
  const text = summary(config).replace(/\n/g, '; ')
  await ctx.ledger.event(`настройка подтверждена: ${text}`)
  return await makeWorktree(ctx, config, false)
}
type Ui = NonNullable<FormContext['ui']>['ui']
const SONNETS = ['anthropic/claude-sonnet-5-5', 'anthropic/claude-sonnet-5-6']
const OPUSES = ['anthropic/claude-opus-5-5', 'anthropic/claude-opus-5-6']
const TYPED_LIST = 'Ввести список строкой'
// The lists of models a role may get by one choice, by the label of the choice; none for
// a role without a menu. Which of two Sonnets to replace only the human knows.
function offers (
  catalog: ModelCatalog, role: ModelRole, models: readonly ModelChoice[],
  session: ModelChoice
): Map<string, ModelChoice[]> {
  const own = models.filter((model) => SONNETS.includes(model.id))
  const choices = role === 'architect'
    ? [session, ...OPUSES.map((id) => ({ ...session, id }))]
    : own.length === 1 ? SONNETS.map((id) => ({ ...own[0], id })) : []
  return new Map(choices
    .filter((choice) => modelProblem(catalog, choice) === undefined)
    .map((choice): [string, ModelChoice[]] => {
      const label = modelArgument(choice)
      const list = role === 'architect'
        ? [choice]
        : models.map((item) => item === own[0] ? choice : item)
      return [label, list]
    }))
}
async function pickModels (
  ui: Ui, role: ModelRole, models: readonly ModelChoice[], catalog: ModelCatalog,
  session: ModelChoice
): Promise<ModelChoice[] | undefined> {
  const lists = offers(catalog, role, models, session)
  if (lists.size > 0) {
    const title = role === 'architect'
      ? `Модель роли architect, модель сессии – ${modelArgument(session)}`
      : `Модель Sonnet роли ${role}`
    const picked = await ui.select(title, [...lists.keys(), TYPED_LIST])
    if (picked === undefined) return undefined
    if (picked !== TYPED_LIST) return lists.get(picked)
  }
  const text = await ui.input(`Модели роли ${role} через запятую`, 'provider/id:уровень')
  return text === undefined ? undefined : parseModelList(text)
}
async function edit (
  ui: Ui, action: string, config: SetupConfig, catalog: ModelCatalog,
  session: ModelChoice
): Promise<SetupConfig | undefined> {
  const next: SetupConfig = structuredClone(config)
  if (action === ACTIONS.models) {
    const role = await ui.select('Роль', [...MODEL_ROLES]) as ModelRole | undefined
    if (role === undefined) return undefined
    const models = await pickModels(ui, role, config.models[role], catalog, session)
    if (models === undefined) return undefined
    next.models[role] = models
  } else if (action === ACTIONS.variant) {
    const variant = await ui.select('Тип архитектора', VARIANTS.map((item) => item.id))
    if (variant === undefined) return undefined
    next.variant = variant
  } else if (action === ACTIONS.syllables) {
    const text = await ui.input('Слоги репозитория и задачи через пробел', 'harn reco')
    const parts = text?.trim().split(/\s+/) ?? []
    if (parts.length !== 2) return undefined
    next.repo_syllable = parts[0]
    next.task_syllable = parts[1]
  } else if (action === ACTIONS.idle) {
    const text = await ui.input('Порог простоя, минут', '3–7')
    if (text === undefined || !/^\d+$/.test(text.trim())) return undefined
    next.idle_minutes = Number(text.trim())
  }
  return next
}
// Setup: the moderator proposes, the code checks, the human confirms or edits, the code
// records the setup and creates the worktree of the project.
export const setupStage: Stage = {
  id: 'setup',
  enter: async (ctx) => {
    await requestModerator(ctx)
    return { kind: 'continue', data: { step: 'moderator' } satisfies SetupData }
  },
  onAnswer: async (ctx, data, answer) => {
    const config = answer.value as SetupConfig
    const problems = setupProblems(catalogOf(ctx), config)
    const rejected = ((data as SetupData).rejected ?? 0) + 1
    if (problems.length > 0 && rejected > MAX_CORRECTIONS) {
      // The human fixes what the moderator could not: the form shows the problems and
      // takes no setup that fails the checks.
      await ctx.ledger.event('настройка модератора не прошла проверку ' +
        `${String(rejected)} раз, её правит человек: ${problems.join('; ')}`)
      await ctx.prompt('Настройка прогона', 'confirm')
      return { kind: 'continue', data: { step: 'confirm', proposal: config } }
    }
    if (problems.length > 0) {
      await ctx.ledger.event(
        `настройка модератора не прошла проверку: ${problems.join('; ')}`)
      const list = problems.map((problem) => `- ${problem}`).join('\n')
      await requestModerator(ctx,
        `Предложенная настройка не прошла проверку регламента:\n${list}`)
      return { kind: 'continue', data: { step: 'moderator', rejected } }
    }
    await ctx.prompt('Настройка прогона', 'confirm')
    return { kind: 'continue', data: { step: 'confirm', proposal: config } }
  },
  form: async (ctx, data, tag) => {
    const setup = data as SetupData
    if (tag === 'confirm') return await confirmForm(ctx, setup)
    const ui = ctx.ui
    if (tag !== 'worktree' || ui === undefined || !ui.hasUI) return undefined
    const again = await ui.ui.confirm('Повторить создание worktree',
      'Основная рабочая копия прибрана?')
    return again ? true : undefined
  },
  onForm: async (ctx, data, tag, value) => {
    const setup = data as SetupData
    if (tag === 'confirm' && setup.step === 'confirm') {
      return await confirmed(ctx, setup, value as ConfirmValue)
    }
    if (tag === 'worktree' && setup.proposal !== undefined) {
      return await makeWorktree(ctx, setup.proposal, false)
    }
    return { kind: 'continue', data }
  },
  onHuman: async (ctx, data, tag, answers: Answers) => {
    const setup = data as SetupData
    if (tag !== 'dirty' || setup.proposal === undefined) return { kind: 'continue', data }
    const choice: string[] = Object.hasOwn(answers, 'dirty') ? answers.dirty.values : []
    if (choice.includes('allow')) {
      await ctx.ledger.event('согласие человека: worktree от HEAD без незакоммиченных')
      return await makeWorktree(ctx, setup.proposal, true)
    }
    await ctx.prompt('Повторить создание worktree', 'worktree')
    return { kind: 'continue', data }
  }
}
