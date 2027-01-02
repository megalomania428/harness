// npm test: runs the tests and, when all of them ran, checks that every test rules.json
// names has passed under that name. Arguments replace the files and skip the check.
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PACKAGE_ROOT, table, testKey } from './rules.ts'
const files = process.argv.slice(2)
async function missing (path: string): Promise<string[]> {
  const lines = (await readFile(path, 'utf8')).split('\n').filter((line) => line !== '')
  if (lines.length === 0) return ['no test has passed']
  const passed = new Set(lines.map((line) => JSON.parse(line) as string))
  return table.rules.flatMap((rule) => (rule.tests ?? []).map(testKey)
    .filter((key) => !passed.has(key)).map((key) => `${rule.id}: no passed test ${key}`))
}
const dir = await mkdtemp(join(tmpdir(), 'mega-slam-names-'))
try {
  const names = join(dir, 'names.jsonl')
  const { status, error } = spawnSync(process.execPath, [
    '--test',
    '--test-reporter=spec', '--test-reporter-destination=stdout',
    `--test-reporter=${new URL('names-reporter.ts', import.meta.url).href}`,
    `--test-reporter-destination=${names}`,
    ...(files.length > 0 ? files : ['test/*.test.ts'])
  ], { cwd: PACKAGE_ROOT, stdio: 'inherit' })
  if (error !== undefined) throw error
  process.exitCode = status ?? 1
  if (status === 0 && files.length === 0) {
    const problems = await missing(names)
    for (const problem of problems) console.error(`rules.json: ${problem}`)
    if (problems.length > 0) process.exitCode = 1
  }
} finally {
  await rm(dir, { recursive: true, force: true })
}
