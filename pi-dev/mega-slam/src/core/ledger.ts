import { appendText } from './fs.ts'
// The journal of the run: one line per event, only appended, as ledger.md of the skill.
export interface Ledger {
  readonly path: string
  readonly event: (text: string) => Promise<void>
}
export function ledgerOf (path: string, now: () => Date = () => new Date()): Ledger {
  return {
    path,
    event: async (text) => {
      // A line per event keeps the journal readable by grep and by the next reader.
      const line = text.replace(/\s*\r?\n\s*/g, ' ').trim()
      await appendText(path, `- ${now().toISOString()} ${line}\n`)
    }
  }
}
export function ledgerHeader (task: string): string {
  const line = task.replace(/\s+/g, ' ').trim().slice(0, 200)
  return `# mega-slam – ${line}\n\n`
}
