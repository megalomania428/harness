// cspell:ignore коммита одобрения
// The stand scenario commit 1 in the terminal TUI.
import assert from 'node:assert/strict'
import { readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assertSetUp, COMMIT_HEAD, git, launch, tui } from '../lib/harness.ts'
import { committed, finalRules, MESSAGE } from './helpers.ts'
// commit 1: a file changes after the full check, while the moderator writes the message.
// The answer makes no commit: the changed tree takes a full round and a full check of
// its own, and the commit holds it.
tui(
  import.meta.url,
  'commit 1: a tree changed after the full check is reviewed and checked again',
  async (s) => {
    s.play([
      {
        id: 'commit-hold',
        role: 'moderator',
        has: COMMIT_HEAD,
        hold: 'commit',
        max: 1,
        json: { message: MESSAGE }
      },
      ...finalRules('approve')
    ])
    await launch(s)
    await s.held('commit', 420_000)
    const wtDir = s.now().worktree.wtDir
    const start = git(s.fx.work, 'rev-parse', 'HEAD')
    const late = join(wtDir, 'late.txt')
    writeFileSync(late, 'changed after the full check\n')
    s.release('commit')
    await s.line('изменилось после одобрения', 60_000)
    assert.equal(git(wtDir, 'rev-parse', 'HEAD'), start, 'no commit of the old check')
    await committed(s)
    assert.equal(git(wtDir, 'show', 'HEAD:late.txt'), 'changed after the full check\n')
    const ledger = s.ledger()
    for (const line of ['этап 4, раунд 03', 'полная проверка 02 пройдена',
      'полная проверка 03 пройдена', 'запрос модератору: сообщение коммита 2']) {
      assert.ok(ledger.includes(line), `the ledger has "${line}"`)
    }
    const experts = readdirSync(s.dir()).filter((name) =>
      name.startsWith('assignment-expert-4-'))
    assert.equal(experts.length, 1, 'the academy passes once')
    assertSetUp(s)
  }
)
