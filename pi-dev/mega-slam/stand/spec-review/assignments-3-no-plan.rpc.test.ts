// The stand scenario assignments 3 in the terminal RPC mode.
import { rpc, type Session } from '../lib/harness.ts'
import { reviewRound } from './helpers.ts'
const noPlan = async (s: Session): Promise<void> => await reviewRound(s, 'no-plan')
rpc(import.meta.url, 'assignments 3: an answer without a plan goes back', noPlan)
