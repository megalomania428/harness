// The stand scenario decisions 3 in the terminal RPC mode.
import { rpc, type Session } from '../lib/harness.ts'
import { decisions } from './helpers.ts'
const noneFirst = async (s: Session): Promise<void> =>
  await decisions(s, 'none-first')
rpc(
  import.meta.url, 'decisions 3: the answer none without decisions goes back', noneFirst
)
