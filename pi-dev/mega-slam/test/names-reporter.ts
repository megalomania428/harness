import { relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { testKey } from './rules.ts'
interface TestEvent {
  type: string
  data: {
    name: string
    nesting: number
    file?: string
    skip?: string | boolean
    todo?: string | boolean
  }
}
const TEST_ROOT = fileURLToPath(new URL('.', import.meta.url))
// Writes the key of every test that passed, one JSON string per line. A parent passes
// after its nested tests, so their names come from the starts, of each file apart: the
// files run at once.
export default async function * names (
  source: AsyncIterable<TestEvent>
): AsyncGenerator<string> {
  const paths = new Map<string, string[]>()
  for await (const { type, data } of source) {
    if (data.file === undefined) continue
    const path = paths.get(data.file) ?? []
    paths.set(data.file, path)
    if (type === 'test:start') path.splice(data.nesting, path.length, data.name)
    if (type !== 'test:pass') continue
    if (data.skip !== undefined || data.todo !== undefined) continue
    const file = relative(TEST_ROOT, data.file).split(sep).join('/')
    const name = [...path.slice(0, data.nesting), data.name].join(' > ')
    yield `${JSON.stringify(testKey({ file, name }))}\n`
  }
}
