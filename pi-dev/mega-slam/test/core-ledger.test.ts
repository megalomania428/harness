import assert from 'node:assert/strict'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { ledgerHeader, ledgerOf } from '../src/core/ledger.ts'
import { tempDir } from './helpers.ts'
void test('the ledger is a header and a line per event', async () => {
  const dir = await tempDir()
  try {
    const path = join(dir, 'ledger.md')
    await writeFile(path, ledgerHeader('задача\n  в две строки'))
    const ledger = ledgerOf(path, () => new Date('2027-01-02T03:04:05.000Z'))
    await ledger.event('первое\n  событие\r\n')
    await ledger.event('второе')
    assert.equal(await readFile(path, 'utf8'), '# mega-slam – задача в две строки\n\n' +
      '- 2027-01-02T03:04:05.000Z первое событие\n' +
      '- 2027-01-02T03:04:05.000Z второе\n')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
