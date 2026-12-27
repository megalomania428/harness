// The plan of a stand run for scripts/stand.sh, inside the stand image:
//   select <k>/<n>|all [<path>…] – prints «<seconds>\t<path>» of the scenarios to run,
//     the longest first; paths under stand/ select files or directories, a batch takes
//     the k-th of n batches balanced by the durations;
//   record <file> – writes the «<path>\t<seconds>» lines of the file into the durations.
// A batch runs MS_STAND_JOBS scenarios at once, so the balance simulates it: each next
// scenario goes to the batch whose estimated end grows the least.
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
const STAND = dirname(dirname(fileURLToPath(import.meta.url)))
const DURATIONS = join(STAND, 'durations.json')
// A scenario without a measured duration counts as an average light one.
const UNKNOWN_SECONDS = 60
function scenarios (dir = STAND): string[] {
  const found: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!['lib', 'fixtures'].includes(entry.name)) found.push(...scenarios(full))
    } else if (entry.name.endsWith('.test.ts')) {
      found.push(relative(STAND, full))
    }
  }
  return found.sort()
}
function durations (): Record<string, number> {
  if (!existsSync(DURATIONS)) return {}
  return JSON.parse(readFileSync(DURATIONS, 'utf8')) as Record<string, number>
}
interface Item { path: string, seconds: number }
const byPath = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0
function selected (selectors: string[]): Item[] {
  const all = scenarios()
  const known = durations()
  let paths = all
  if (selectors.length > 0) {
    const keys = selectors.map((selector) => selector.replace(/\/+$/, ''))
    for (const key of keys) {
      if (!all.some((path) => path === key || path.startsWith(`${key}/`))) {
        throw new Error(`no scenario under stand/${key}`)
      }
    }
    paths = all.filter((path) =>
      keys.some((key) => path === key || path.startsWith(`${key}/`)))
  }
  return paths.map((path) => ({ path, seconds: known[path] ?? UNKNOWN_SECONDS }))
    .sort((a, b) =>
      a.seconds !== b.seconds ? b.seconds - a.seconds : byPath(a.path, b.path))
}
// The end of a batch whose slots take the items one by one, each to the least loaded.
function finish (slots: number[], seconds: number): number[] {
  const next = [...slots].sort((a, b) => a - b)
  next[0] += seconds
  return next
}
function batches (items: Item[], count: number, jobs: number): Item[][] {
  const plans = Array.from({ length: count }, () => ({
    items: [] as Item[], slots: Array<number>(jobs).fill(0)
  }))
  for (const item of items) {
    let best = 0
    let bestEnd = Infinity
    let bestLoad = Infinity
    plans.forEach((plan, index) => {
      const end = Math.max(...finish(plan.slots, item.seconds))
      const load = plan.slots.reduce((sum, slot) => sum + slot, 0)
      if (end < bestEnd || (end === bestEnd && load < bestLoad)) {
        best = index
        bestEnd = end
        bestLoad = load
      }
    })
    plans[best].items.push(item)
    plans[best].slots = finish(plans[best].slots, item.seconds)
  }
  plans.forEach((plan, index) => {
    const end = String(Math.max(...plan.slots))
    console.error(`batch ${String(index + 1)}/${String(count)}: ` +
      `${String(plan.items.length)} scenarios, about ${end} s`)
  })
  return plans.map((plan) => plan.items)
}
function select (batch: string, selectors: string[]): void {
  let items = selected(selectors)
  if (batch !== 'all') {
    const [k, n] = batch.split('/').map(Number)
    if (!(k >= 1 && k <= n)) throw new Error(`no batch ${batch}`)
    const jobs = Number(process.env.MS_STAND_JOBS ?? '4')
    items = batches(items, n, jobs)[k - 1]
  }
  if (items.length === 0) throw new Error(`no scenario in batch ${batch}`)
  for (const item of items) {
    if (durations()[item.path] === undefined) {
      console.error(`${item.path}: no measured duration, ${String(UNKNOWN_SECONDS)} s`)
    }
    console.log(`${String(item.seconds)}\t${item.path}`)
  }
}
function record (file: string): void {
  const all = new Set(scenarios())
  const next: Record<string, number> = {}
  for (const [path, seconds] of Object.entries(durations())) {
    if (all.has(path)) next[path] = seconds
  }
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const [path, seconds] = line.split('\t')
    if (path !== undefined && path !== '' && all.has(path)) next[path] = Number(seconds)
  }
  const sorted = Object.fromEntries(Object.entries(next)
    .sort(([a], [b]) => byPath(a, b)))
  // A write cut short, as by a full disk, must not leave a truncated file behind.
  const temp = `${DURATIONS}.tmp`
  writeFileSync(temp, `${JSON.stringify(sorted, null, 2)}\n`)
  renameSync(temp, DURATIONS)
}
const [command, ...args] = process.argv.slice(2)
if (command === 'select') select(args[0] ?? 'all', args.slice(1))
else if (command === 'record' && args[0] !== undefined) record(args[0])
else throw new Error('usage: plan.ts select <k>/<n>|all [<path>…] | record <file>')
