// The stand scenario assignments 1 in the terminal TUI.
import { type Session, tui } from '../lib/harness.ts'
import { reviewRound } from './helpers.ts'
export const badThenGood = async (s: Session): Promise<void> =>
  await reviewRound(s, 'bad-then-good')
tui(import.meta.url, 'assignments 1: a bad review file goes back once', badThenGood)
