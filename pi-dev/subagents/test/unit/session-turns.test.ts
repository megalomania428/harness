import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { TRUNCATED_MARK } from "../../src/runs/shared/run-activity.ts";
import {
  formatSessionTurns,
  readSessionTurns,
  sessionTurnsLimit,
  type SessionTurnsOptions,
} from "../../src/runs/shared/session-turns.ts";

const T0 = Date.parse("2026-12-23T10:00:00.000Z");
const iso = (offset: number) => new Date(T0 + offset).toISOString();
const roots: string[] = [];
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

type Entry = Record<string, unknown>;

/**
 * A Pi session file: a header, then the entries chained by `parentId` in the order given
 * unless an entry sets its own.
 */
function sessionFile(entries: Entry[], headerOffset = 0): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-session-turns-"));
  roots.push(dir);
  const file = path.join(dir, "session.jsonl");
  const lines = [
    JSON.stringify({
      type: "session",
      version: 3,
      id: "child",
      timestamp: iso(headerOffset),
      cwd: "/repo",
    }),
  ];
  let parentId: string | null = null;
  entries.forEach((entry, index) => {
    const id = typeof entry.id === "string" ? entry.id : `e${index}`;
    lines.push(JSON.stringify({ parentId, ...entry, id }));
    parentId = id;
  });
  fs.writeFileSync(file, `${lines.join("\n")}\n`);
  return file;
}

function assistant(
  endOffset: number,
  startOffset: number,
  options: {
    id?: string;
    parentId?: string;
    text?: string;
    calls?: Array<{ id: string; name?: string; arguments?: unknown }>;
  } = {},
): Entry {
  return {
    ...(options.id ? { id: options.id } : {}),
    ...(options.parentId ? { parentId: options.parentId } : {}),
    type: "message",
    timestamp: iso(endOffset),
    message: {
      role: "assistant",
      timestamp: T0 + startOffset,
      stopReason: options.calls?.length ? "toolUse" : "stop",
      usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, totalTokens: 18 },
      content: [
        ...(options.text !== undefined ? [{ type: "text", text: options.text }] : []),
        ...(options.calls ?? []).map((call) => ({
          type: "toolCall",
          id: call.id,
          name: call.name ?? "bash",
          arguments: call.arguments ?? { command: "true" },
        })),
      ],
    },
  };
}

function result(offset: number, toolCallId: string, isError = false): Entry {
  return {
    type: "message",
    timestamp: iso(offset + 1),
    message: {
      role: "toolResult",
      toolCallId,
      toolName: "bash",
      isError,
      timestamp: T0 + offset,
      content: [{ type: "text", text: "out" }],
    },
  };
}

function policy(offset: number, runId: string, overrides: Entry = {}): Entry {
  return {
    type: "custom",
    customType: "pi-subagents.web-child-policy",
    timestamp: iso(offset),
    data: { runId },
    ...overrides,
  };
}

describe("session turns", () => {
  it("times sequential tools exactly from the end of the assistant message and the previous result", () => {
    const file = sessionFile([
      assistant(2000, 1000, { calls: [{ id: "a" }, { id: "b" }] }),
      result(5000, "a"),
      result(9000, "b", true),
    ]);
    const [turn] = readSessionTurns(file).items;
    assert.deepEqual(turn, {
      number: 1,
      startedAt: iso(1000),
      endedAt: iso(9000),
      stopReason: "toolUse",
      text: "",
      tokens: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, total: 15 },
      tools: [
        {
          id: "a",
          name: "bash",
          args: '{"command":"true"}',
          outcome: "ok",
          startedAt: iso(2000),
          endedAt: iso(5000),
          durationMs: 3000,
        },
        {
          id: "b",
          name: "bash",
          args: '{"command":"true"}',
          outcome: "error",
          startedAt: iso(5000),
          endedAt: iso(9000),
          durationMs: 4000,
        },
      ],
    });
  });

  it("gives the tools of a parallel batch the start of the assistant message and the common end as an upper bound", () => {
    const file = sessionFile([
      assistant(2000, 1000, {
        calls: [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }],
      }),
      result(3000, "a"),
      result(8000, "b"),
      result(8003, "c"),
      result(8005, "d"),
    ]);
    const tools = readSessionTurns(file).items[0]!.tools;
    assert.deepEqual(
      tools.map((tool) => [
        tool.id,
        tool.startedAt,
        tool.endedAt,
        tool.durationMs,
        tool.approximate,
      ]),
      [
        ["a", iso(2000), iso(3000), 1000, undefined],
        ["b", iso(2000), iso(8005), 6005, true],
        ["c", iso(2000), iso(8005), 6005, true],
        ["d", iso(2000), iso(8005), 6005, true],
      ],
    );
  });

  it("marks running only the open calls, with their own starts, and the other calls without a result pending", () => {
    const file = sessionFile([
      policy(100, "run-1"),
      assistant(2000, 1000, {
        calls: [
          { id: "a" },
          { id: "b", name: "read" },
          { id: "c" },
          { id: "d", name: "grep" },
        ],
      }),
      result(4000, "a"),
    ]);
    const running = readSessionTurns(file, {
      active: {
        runId: "run-1",
        openToolCalls: [
          { id: "b", name: "read", startedAt: T0 + 4100 },
          { name: "grep", startedAt: T0 + 4200 },
        ],
      },
    }).items[0]!;
    assert.deepEqual(
      [
        running.endedAt,
        running.tools.map((tool) => [
          tool.id,
          tool.outcome,
          tool.startedAt,
          tool.endedAt,
        ]),
      ],
      [
        undefined,
        [
          ["a", "ok", iso(2000), iso(4000)],
          ["b", "running", iso(4100), undefined],
          ["c", "pending", undefined, undefined],
          ["d", "running", iso(4200), undefined],
        ],
      ],
    );
    assert.match(
      formatSessionTurns(
        readSessionTurns(file, { active: { runId: "run-1", openToolCalls: [] } }),
      ),
      /- bash\(\{"command":"true"\}\) pending: unknown – pending/,
    );
    const ended = readSessionTurns(file).items[0]!;
    assert.deepEqual(
      [ended.endedAt, ended.tools.map((tool) => tool.outcome)],
      [iso(4000), ["ok", "error", "error", "error"]],
    );
  });

  it("cuts the text, the arguments and the tools of a turn with the mark within the limits", () => {
    const calls = Array.from({ length: 31 }, (_, index) => ({
      id: `c${index}`,
      arguments: { command: "y".repeat(300) },
    }));
    const file = sessionFile([assistant(2000, 1000, { text: "x".repeat(2100), calls })]);
    const turns = readSessionTurns(file);
    const turn = turns.items[0]!;
    assert.equal(
      turn.text,
      `${"x".repeat(2000 - TRUNCATED_MARK.length)}${TRUNCATED_MARK}`,
    );
    assert.equal(turn.text.length, 2000);
    assert.equal(
      turn.tools[0]!.args,
      `${JSON.stringify({ command: "y".repeat(300) }).slice(0, 200 - TRUNCATED_MARK.length)}${TRUNCATED_MARK}`,
    );
    assert.equal(turn.tools[0]!.args.length, 200);
    assert.deepEqual([turn.tools.length, turn.toolsTruncated], [30, true]);
    assert.ok(formatSessionTurns(turns).endsWith(`\n  ${TRUNCATED_MARK}`));
  });

  it("escapes control characters of the child's text in the view text and keeps them in the turns", () => {
    const text = "red \u001b[31mtext\u001b]0;title\u0007 done";
    const file = sessionFile([
      assistant(2000, 1000, {
        text,
        calls: [{ id: "a", arguments: { command: "printf '\u001b[2J'" } }],
      }),
      result(3000, "a"),
    ]);
    const turns = readSessionTurns(file);
    assert.equal(turns.items[0]!.text, text);
    const view = formatSessionTurns(turns);
    assert.equal(view.includes("\u001b"), false);
    assert.equal(view.includes("\u0007"), false);
    assert.match(view, /\[U\+001B\]\[31mtext/);
  });

  it("counts only the child's own history on the active branch and names the runs of its turns", () => {
    const file = sessionFile(
      [
        assistant(1000, 500, { text: "copied from the parent" }),
        policy(10_100, "run-1"),
        assistant(11_000, 10_500, { id: "a1", text: "first" }),
        assistant(11_500, 11_200, {
          id: "lost",
          parentId: "a1",
          text: "abandoned branch",
        }),
        policy(12_000, "run-2", { parentId: "a1" }),
        assistant(13_000, 12_500, { text: "second" }),
      ],
      10_000,
    );
    const turns = readSessionTurns(file);
    assert.deepEqual(
      [turns.total, turns.items.map((turn) => [turn.number, turn.runId, turn.text])],
      [
        2,
        [
          [1, "run-1", "first"],
          [2, "run-2", "second"],
        ],
      ],
    );
    const terminal = sessionFile([
      assistant(1000, 500, { text: "earlier run" }),
      assistant(5000, 4500, { text: "this run" }),
      assistant(6000, 5500, { text: "later" }),
    ]);
    const own = readSessionTurns(terminal, {
      run: { runId: "run-9", startedAt: T0 + 4000 },
      limit: 2,
    });
    assert.deepEqual(
      [own.total, own.items.map((turn) => [turn.number, turn.runId ?? null])],
      [
        3,
        [
          [2, "run-9"],
          [3, "run-9"],
        ],
      ],
    );
    assert.equal(
      readSessionTurns(terminal, { run: { runId: "run-9", startedAt: T0 + 4000 } })
        .items[0]!.runId,
      undefined,
    );
  });

  it("names the run of a terminal child only from its start to its end", () => {
    const file = sessionFile([
      assistant(1000, 500, { text: "earlier run" }),
      assistant(5000, 4500, { text: "this run" }),
      assistant(9000, 8500, { text: "resumed run" }),
    ]);
    const runs = (endedAt: number) =>
      readSessionTurns(file, {
        run: { runId: "run-1", startedAt: T0 + 4000, endedAt: T0 + endedAt },
      }).items.map((turn) => turn.runId ?? null);
    assert.deepEqual(runs(6000), [null, "run-1", null]);
    assert.deepEqual(runs(4500), [null, "run-1", null], "the end is inclusive");
  });

  it("applies the open calls of a run only to its own last turn", () => {
    // Until the resumed run answers, the last turn is one of the run before it.
    const web = sessionFile([
      policy(100, "run-1"),
      assistant(2000, 1000, { calls: [{ id: "a" }, { id: "b" }] }),
      result(3000, "a"),
      policy(4000, "run-2"),
    ]);
    const terminal = sessionFile([
      assistant(2000, 1000, { calls: [{ id: "a" }, { id: "b" }] }),
      result(3000, "a"),
    ]);
    const open = [{ id: "b", name: "bash", startedAt: T0 + 5000 }];
    const settled = (file: string, options: SessionTurnsOptions) => {
      const turn = readSessionTurns(file, options).items[0]!;
      return [turn.endedAt, turn.tools.map((tool) => tool.outcome)];
    };
    const ended = [iso(3000), ["ok", "error"]];
    assert.deepEqual(
      settled(web, { active: { runId: "run-2", openToolCalls: open } }),
      ended,
    );
    assert.deepEqual(
      settled(terminal, {
        run: { runId: "run-2", startedAt: T0 + 4000 },
        active: { runId: "run-2", openToolCalls: open },
      }),
      ended,
    );
    assert.deepEqual(
      settled(web, { active: { runId: "run-1", openToolCalls: open } }),
      [undefined, ["ok", "running"]],
    );
  });

  it("takes the runs of turns only from the policies of the runs given", () => {
    // A resume whose ledger write failed left its policy; the child went on with run-1.
    const file = sessionFile([
      policy(100, "run-1"),
      assistant(2000, 1000, { text: "first" }),
      policy(3000, "run-2"),
      assistant(5000, 4000, { text: "after the failed resume" }),
    ]);
    const runs = (runIds?: string[]) =>
      readSessionTurns(file, runIds ? { runIds } : {}).items.map((turn) => turn.runId);
    assert.deepEqual(runs(["run-1"]), ["run-1", "run-1"]);
    assert.deepEqual(runs(["run-1", "run-2"]), ["run-1", "run-2"]);
    assert.deepEqual(runs(), ["run-1", "run-2"]);
  });

  it("cuts the text and the arguments without splitting a surrogate pair", () => {
    // A pair across the cut is dropped whole; a tail as long as the mark makes the cut.
    const keep = (max: number, fill: string) =>
      fill.repeat(max - TRUNCATED_MARK.length - 1);
    const tail = "y".repeat(TRUNCATED_MARK.length);
    const file = sessionFile([
      assistant(2000, 1000, {
        text: `${keep(2000, "x")}\u{1F600}${tail}`,
        calls: [{ id: "a", arguments: `${keep(200, "z")}\u{1F600}${tail}` }],
      }),
    ]);
    const turn = readSessionTurns(file).items[0]!;
    assert.equal(turn.text, `${keep(2000, "x")}${TRUNCATED_MARK}`);
    assert.equal(turn.tools[0]!.args, `${keep(200, "z")}${TRUNCATED_MARK}`);
  });

  it("validates the turns count", () => {
    assert.equal(sessionTurnsLimit(undefined), 5);
    assert.equal(sessionTurnsLimit(50), 50);
    for (const value of [0, 51, 2.5, "5"])
      assert.throws(
        () => sessionTurnsLimit(value),
        /turns must be an integer from 1 to 50/,
      );
  });

  it("reads no turns before Pi writes the file and refuses a symlink", () => {
    const missing = path.join(
      os.tmpdir(),
      `pi-session-turns-missing-${process.pid}.jsonl`,
    );
    const none = readSessionTurns(missing);
    assert.deepEqual(none, { total: 0, items: [] });
    assert.equal(formatSessionTurns(none), "Turns: none yet.");
    const file = sessionFile([assistant(2000, 1000, { text: "done" })]);
    const link = `${file}.link`;
    fs.symlinkSync(file, link);
    assert.throws(() => readSessionTurns(link), /not a regular file/);
  });
});
