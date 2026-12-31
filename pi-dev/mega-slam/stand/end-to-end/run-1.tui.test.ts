// The stand scenario end-to-end 1 in the terminal TUI.
import { tui } from '../lib/harness.ts'
import { endToEnd } from './helpers.ts'
tui(
  import.meta.url,
  'end-to-end 1: from the plan to the commit with forms and amendments',
  async (s) => { await endToEnd(s) }
)
