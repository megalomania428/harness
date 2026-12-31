import type { Theme } from '@earendil-works/pi-coding-agent'
import type { Answer, Answers, Question } from './questions.ts'
import type { UiContext } from './stage.ts'
export const CUSTOM_LABEL = 'Свой ответ…'
export const SKIP_LABEL = 'Без ответа'
export const DONE_LABEL = 'Готово'
export const SUBMIT_LABEL = 'Отправить'
type Ui = UiContext['ui']
type KeyName =
  'enter' | 'escape' | 'tab' | 'shiftTab' | 'up' | 'down' | 'left' | 'right' | 'backspace'
const LEGACY: Readonly<Record<string, KeyName>> = {
  '\r': 'enter',
  '\n': 'enter',
  '\t': 'tab',
  '\x7f': 'backspace',
  '\b': 'backspace',
  '\x1b': 'escape',
  '\x1bOM': 'enter',
  '\x1bOA': 'up',
  '\x1bOB': 'down',
  '\x1bOC': 'right',
  '\x1bOD': 'left'
}
const ARROWS: Readonly<Record<string, KeyName>> = {
  A: 'up', B: 'down', C: 'right', D: 'left', Z: 'shiftTab'
}
const CODES: Readonly<Record<string, KeyName>> = {
  13: 'enter', 57414: 'enter', 27: 'escape', 9: 'tab', 127: 'backspace'
}
// eslint-disable-next-line no-control-regex
const CSI_RE = /^\x1b\[([\d;:]*)([A-Za-z~])$/
// eslint-disable-next-line no-control-regex
const PASTE_RE = /^\x1b\[200~([\s\S]*?)(?:\x1b\[201~)?$/
// A key of the form, 'none' for an escape sequence that is none of them, or undefined
// for text. The terminal speaks legacy bytes, xterm modifyOtherKeys or the kitty
// protocol with the flags 1, 2 and 4 that Pi pushes: CSI code;mods:event u, where the
// event 2 repeats a key and 3 releases it.
function keyOf (data: string): KeyName | 'none' | undefined {
  const legacy = LEGACY[data]
  if (legacy !== undefined) return legacy
  if (!data.startsWith('\x1b') || PASTE_RE.test(data)) return undefined
  const match = CSI_RE.exec(data)
  if (match === null) return 'none'
  const params = match[1].split(';')
  const [mods = '1', event = '1'] = (params[1] ?? '').split(':')
  if (event === '3') return 'none'
  const shift = ((Number.parseInt(mods, 10) - 1) & 1) === 1
  let key: KeyName | undefined
  if (match[2] === 'u') key = CODES[params[0].split(':')[0]]
  else if (match[2] === '~' && params[0] === '27') key = CODES[params[2] ?? '']
  else if (match[2] !== '~') key = ARROWS[match[2]]
  if (key === 'tab' && shift) return 'shiftTab'
  return key ?? 'none'
}
// Text the human typed or pasted, without control characters.
function typed (data: string): string {
  const text = PASTE_RE.exec(data)?.[1] ?? data
  return [...text].filter((char) => char >= ' ' && char !== '\x7f').join('')
}
function fit (text: string, width: number): string {
  const chars = [...text.replace(/\s+/g, ' ')]
  return chars.length <= width ? chars.join('') : `${chars.slice(0, width - 1).join('')}…`
}
function wrap (text: string, width: number): string[] {
  const lines: string[] = []
  for (const paragraph of text.split(/\r?\n/)) {
    let line = ''
    for (const word of paragraph.split(/\s+/)) {
      if (line !== '' && [...line].length + 1 + [...word].length > width) {
        lines.push(line)
        line = ''
      }
      line = line === '' ? word : `${line} ${word}`
    }
    lines.push(fit(line, width))
  }
  return lines
}
function summary (answer: Answer | undefined): string {
  if (answer === undefined) return SKIP_LABEL
  const custom = answer.custom === undefined ? [] : [answer.custom]
  return [...answer.values, ...custom].join(', ')
}
interface Row {
  kind: 'option' | 'custom' | 'skip'
  value?: string
  label: string
  detail?: string
}
function rowsOf (question: Question): Row[] {
  const options = (question.options ?? []).map((option): Row => ({
    kind: 'option',
    value: option.value,
    label: option.label,
    ...(option.detail === undefined ? {} : { detail: option.detail })
  }))
  return [...options, { kind: 'custom', label: CUSTOM_LABEL },
    { kind: 'skip', label: SKIP_LABEL }]
}
// The state of the TUI form: a tab per question and a last tab to submit, as the
// questionnaire example of Pi draws it, with the Custom choice and skipped questions of
// the ask_user form.
export class FormState {
  readonly questions: readonly Question[]
  tab = 0
  cursor = 0
  editing: string | undefined
  readonly answers: Answers = {}
  constructor (questions: readonly Question[]) {
    this.questions = questions
  }

  get onSubmit (): boolean {
    return this.tab === this.questions.length
  }

  move (step: number): void {
    const tabs = this.questions.length + 1
    this.tab = (this.tab + step + tabs) % tabs
    this.cursor = 0
  }

  answer (question: Question, update: Answer | undefined): void {
    if (update === undefined) {
      Reflect.deleteProperty(this.answers, question.id)
    } else {
      this.answers[question.id] = update
    }
  }

  // Returns 'submit', 'cancel' or undefined while the form stays open.
  key (data: string): 'submit' | 'cancel' | undefined {
    const key = keyOf(data)
    if (key === 'none') return undefined
    if (this.editing !== undefined) return this.editKey(key, data)
    if (key === 'escape') return 'cancel'
    if (key === 'tab' || key === 'right') this.move(1)
    if (key === 'shiftTab' || key === 'left') this.move(-1)
    if (this.onSubmit) return key === 'enter' ? 'submit' : undefined
    const question = this.questions[this.tab]
    const rows = rowsOf(question)
    if (key === 'up') this.cursor = Math.max(0, this.cursor - 1)
    if (key === 'down') this.cursor = Math.min(rows.length - 1, this.cursor + 1)
    if (key === 'enter') this.choose(question, rows[this.cursor])
    return undefined
  }

  private editKey (key: KeyName | undefined, data: string): undefined {
    const question = this.questions[this.tab]
    const text = this.editing ?? ''
    if (key === 'escape') {
      this.editing = undefined
    } else if (key === 'backspace') {
      this.editing = [...text].slice(0, -1).join('')
    } else if (key === 'enter') {
      const custom = text.trim()
      const kept = this.answers[question.id]?.values ?? []
      const values = question.multiple === true ? kept : []
      this.answer(question, custom === '' && values.length === 0
        ? undefined
        : { values, ...(custom === '' ? {} : { custom }) })
      this.editing = undefined
      if (question.multiple !== true) this.move(1)
    } else if (key === undefined) {
      this.editing = text + typed(data)
    }
    return undefined
  }

  private choose (question: Question, row: Row): void {
    if (row.kind === 'skip') {
      this.answer(question, undefined)
      this.move(1)
    } else if (row.kind === 'custom') {
      this.editing = this.answers[question.id]?.custom ?? ''
    } else if (question.multiple === true) {
      const current = this.answers[question.id] ?? { values: [] }
      const value = row.value ?? ''
      const values = current.values.includes(value)
        ? current.values.filter((item) => item !== value)
        : [...current.values, value]
      this.answer(question, values.length === 0 && current.custom === undefined
        ? undefined
        : { ...current, values })
    } else {
      this.answer(question, { values: [row.value ?? ''] })
      this.move(1)
    }
  }

  lines (theme: Theme, width: number): string[] {
    const out = [theme.fg('accent', '─'.repeat(width))]
    // Brackets mark the current tab: a plain line can be cut to the width safely.
    const tabs = this.questions.map((question, index) => {
      const mark = Object.hasOwn(this.answers, question.id) ? '■' : '□'
      return index === this.tab ? `[${mark}${index + 1}]` : ` ${mark}${index + 1} `
    })
    tabs.push(this.onSubmit ? `[✓ ${SUBMIT_LABEL}]` : ` ✓ ${SUBMIT_LABEL} `)
    out.push(fit(tabs.join(''), width), '')
    if (this.onSubmit) {
      for (const question of this.questions) {
        out.push(fit(`${question.id}: ${summary(this.answers[question.id])}`, width))
      }
    } else {
      const question = this.questions[this.tab]
      out.push(...wrap(question.question, width).map((line) => theme.bold(line)))
      if (question.detail !== undefined) {
        out.push(...wrap(question.detail, width).map((line) => theme.fg('muted', line)))
      }
      out.push('')
      const answer = this.answers[question.id]
      rowsOf(question).forEach((row, index) => {
        const values = answer?.values ?? []
        const picked = row.kind === 'option' && values.includes(row.value ?? '')
        const prefix = index === this.cursor ? '> ' : '  '
        const label = `${prefix}${picked ? '[x] ' : ''}${row.label}`
        out.push(fit(label, width))
        if (row.detail !== undefined) {
          out.push(...wrap(row.detail, Math.max(1, width - 4))
            .map((line) => theme.fg('muted', `    ${line}`)))
        }
      })
      if (this.editing !== undefined) out.push('', fit(`✎ ${this.editing}▏`, width))
    }
    out.push('', theme.fg('dim', fit('Tab/←→ вопросы • ↑↓ выбор • Enter • Esc отложить',
      width)))
    out.push(theme.fg('accent', '─'.repeat(width)))
    return out
  }
}
async function askInTui (
  ui: Ui, questions: readonly Question[], signal?: AbortSignal
): Promise<Answers | undefined> {
  if (signal?.aborted === true) return undefined
  return await ui.custom<Answers | undefined>((tui, theme, _keybindings, done) => {
    // Pi closes the form on the first done, whichever comes first.
    signal?.addEventListener('abort', () => { done(undefined) }, { once: true })
    const state = new FormState(questions)
    return {
      render: (width: number) => state.lines(theme, Math.max(10, width)),
      invalidate: () => undefined,
      handleInput: (data: string) => {
        const result = state.key(data)
        if (result === 'submit') done(state.answers)
        if (result === 'cancel') done(undefined)
        tui.requestRender()
      }
    }
  })
}
function titleOf (question: Question, index: number, total: number): string {
  const head = `${index + 1}/${total}. ${question.question}`
  return question.detail === undefined ? head : `${head}\n${question.detail}`
}
async function askCustom (
  ui: Ui, title: string, signal?: AbortSignal
): Promise<string | undefined> {
  return await ui.input(title, CUSTOM_LABEL, { signal })
}
// One question by select and input dialogs, the ones pi-web and the RPC mode show;
// undefined when the human dismissed a dialog or the signal closed it.
async function askOne (
  ui: Ui, question: Question, title: string, signal?: AbortSignal
): Promise<{ answer: Answer | undefined } | undefined> {
  const options = question.options ?? []
  if (options.length === 0) {
    const text = await ui.input(title, SKIP_LABEL, { signal })
    if (text === undefined) return undefined
    const custom = text.trim()
    return { answer: custom === '' ? undefined : { values: [], custom } }
  }
  const values: string[] = []
  for (;;) {
    const labels = options.map((option, index) =>
      `${values.includes(option.value) ? '[x] ' : ''}${index + 1}. ${option.label}` +
      (option.detail === undefined ? '' : ` – ${option.detail}`))
    const extra = question.multiple === true ? [DONE_LABEL] : []
    const choice = await ui.select(title, [...labels, ...extra, CUSTOM_LABEL, SKIP_LABEL],
      { signal })
    if (choice === undefined) return undefined
    if (choice === SKIP_LABEL) return { answer: undefined }
    if (choice === DONE_LABEL) {
      return { answer: values.length === 0 ? undefined : { values } }
    }
    if (choice === CUSTOM_LABEL) {
      const custom = await askCustom(ui, title, signal)
      if (custom === undefined) return undefined
      if (custom.trim() === '') continue
      return { answer: { values, custom: custom.trim() } }
    }
    const value = options[labels.indexOf(choice)].value
    if (question.multiple !== true) return { answer: { values: [value] } }
    if (values.includes(value)) values.splice(values.indexOf(value), 1)
    else values.push(value)
  }
}
async function askByDialogs (
  ui: Ui, questions: readonly Question[], signal?: AbortSignal
): Promise<Answers | undefined> {
  const answers: Answers = {}
  for (const [index, question] of questions.entries()) {
    const title = titleOf(question, index, questions.length)
    const result = await askOne(ui, question, title, signal)
    if (result === undefined) return undefined
    if (result.answer !== undefined) answers[question.id] = result.answer
  }
  return answers
}
// The form of a question set in the regulation session: the tabbed form in the TUI,
// select and input dialogs where custom components do not exist (pi-web, RPC mode);
// undefined when there is no UI, the human put the form off or the signal closed it.
export async function askHuman (
  ui: UiContext | undefined, questions: readonly Question[], signal?: AbortSignal
): Promise<Answers | undefined> {
  if (ui === undefined || !ui.hasUI) return undefined
  if (ui.mode === 'tui') return await askInTui(ui.ui, questions, signal)
  return await askByDialogs(ui.ui, questions, signal)
}
// The UI of a stage form: the signal closes its dialogs as those of a question set. Every
// other member keeps the UI of Pi as its receiver.
export function closedBy (ui: UiContext, signal: AbortSignal): UiContext {
  const inner = ui.ui
  const dialogs: Pick<Ui, 'select' | 'input' | 'confirm'> = {
    select: async (title, options, opts) =>
      await inner.select(title, options, { signal, ...opts }),
    input: async (title, placeholder, opts) =>
      await inner.input(title, placeholder, { signal, ...opts }),
    confirm: async (title, text, opts) =>
      await inner.confirm(title, text, { signal, ...opts })
  }
  const closing = new Proxy(inner, {
    get: (target, key): unknown => {
      if (Object.hasOwn(dialogs, key)) return Reflect.get(dialogs, key)
      const value: unknown = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    }
  })
  return { mode: ui.mode, hasUI: ui.hasUI, ui: closing }
}
// The questions as text where the session has no UI; they stay open for a session that
// has one.
export function questionsText (title: string, questions: readonly Question[]): string {
  const lines = [title]
  for (const [index, question] of questions.entries()) {
    lines.push(titleOf(question, index, questions.length))
    for (const option of question.options ?? []) {
      lines.push(`  - ${option.value}: ${option.label}` +
        (option.detail === undefined ? '' : ` – ${option.detail}`))
    }
  }
  return lines.join('\n')
}
