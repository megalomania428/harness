// The stand scenario decisions 1 in the terminal TUI.
import { type Session, tui } from '../lib/harness.ts'
import { decisions } from './helpers.ts'
export const accept = async (s: Session): Promise<void> => await decisions(s, '')
tui(import.meta.url, 'decisions 1: the architect accepts a remark with a version', accept)
