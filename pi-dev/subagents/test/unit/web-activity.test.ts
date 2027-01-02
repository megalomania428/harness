import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
  createWebChildActivityTracker,
  readWebChildActivity,
  webChildActivityTracker,
  webChildActivityFile,
  webChildRunActivity,
  writeWebChildActivity,
  WEB_CHILD_ACTIVITY_WRITE_MS,
  type WebChildActivityRecord,
} from "../../src/web/activity.ts";
import {
  writeWebChildLedger,
  WEB_CHILD_POLICY_TYPE,
  type WebChildLedger,
} from "../../src/web/policy.ts";
import { webChildChannel, type WebCompanionHandle } from "../../src/web/registry.ts";
import { webChildRunStatus, webChildTurns } from "../../src/web/slash.ts";

const T0 = Date.parse("2026-12-23T10:00:00.000Z");
const iso = (offset: number) => new Date(T0 + offset).toISOString();

function manualTimers() {
  let next = 1;
  const pending = new Map<number, () => void>();
  return {
    api: {
      set: (callback: () => void) => {
        const handle = next++;
        pending.set(handle, callback);
        return handle;
      },
      clear: (handle: unknown) => {
        pending.delete(handle as number);
      },
    },
    active: () => pending.size,
    fire: () => {
      const callbacks = [...pending.values()];
      pending.clear();
      for (const callback of callbacks) callback();
    },
  };
}

function ledger(overrides: Partial<WebChildLedger> = {}): WebChildLedger {
  return {
    schemaVersion: 1,
    sessionId: "child-1",
    sessionFile: "/sessions/child-1.jsonl",
    cwd: "/repo",
    parentSessionFile: "/sessions/parent.jsonl",
    runId: "run-1",
    agent: "worker",
    digest: "digest",
    mode: "async",
    state: "running",
    updatedAt: new Date(T0).toISOString(),
    ...overrides,
  };
}

function record(overrides: Partial<WebChildActivityRecord> = {}): WebChildActivityRecord {
  return {
    version: 1,
    sessionId: "child-1",
    runId: "run-1",
    lastActivityAt: T0 + 9000,
    openToolCalls: [{ id: "c1", name: "bash", startedAt: T0 + 8000 }],
    turnCount: 2,
    toolCount: 3,
    tokens: { input: 10, output: 5, cacheRead: 3, cacheWrite: 2, total: 15 },
    ...overrides,
  };
}

async function withAgentDir<T>(run: () => Promise<T> | T): Promise<T> {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-activity-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    fs.rmSync(agentDir, { recursive: true, force: true });
  }
}

describe("PI WEB child activity", () => {
  it("writes tool boundaries, turn ends and run ends at once and other events at most every 5 s", () => {
    let now = T0;
    const writes: WebChildActivityRecord[] = [];
    const timers = manualTimers();
    const tracker = createWebChildActivityTracker({
      now: () => now,
      timers: timers.api,
      write: (value) => {
        writes.push(structuredClone(value));
      },
    });
    tracker.observe("child-1", "run-1", { type: "agent_start" });
    assert.equal(writes.length, 1, "the first event of a run is written");
    now = T0 + 1000;
    tracker.observe("child-1", "run-1", { type: "message_update" });
    now = T0 + 2000;
    tracker.observe("child-1", "run-1", { type: "message_update" });
    assert.deepEqual(
      [writes.length, timers.active()],
      [1, 1],
      "the stream waits for one pending write",
    );
    timers.fire();
    assert.deepEqual(
      [writes.length, writes[1]!.lastActivityAt],
      [2, T0 + 2000],
      "the pending write carries the latest event",
    );
    now = T0 + 2500;
    tracker.observe("child-1", "run-1", { type: "message_update" });
    now = T0 + 3000;
    tracker.observe("child-1", "run-1", {
      type: "tool_execution_start",
      toolCallId: "c1",
      toolName: "bash",
    });
    assert.equal(timers.active(), 0, "an immediate write takes the pending one along");
    assert.deepEqual(
      [writes.length, writes[2]!.openToolCalls, writes[2]!.toolCount],
      [3, [{ id: "c1", name: "bash", startedAt: T0 + 3000 }], 1],
    );
    tracker.observe("child-1", "run-1", {
      type: "tool_execution_start",
      toolCallId: "c2",
      toolName: "read",
    });
    assert.deepEqual(
      [writes[3]!.openToolCalls.map((call) => call.id), writes[3]!.toolCount],
      [["c1", "c2"], 2],
    );
    const both = webChildRunActivity(ledger(), "running", writes[3]);
    assert.deepEqual(
      [both.currentTool, both.openTools],
      ["read", 2],
      "of two calls started in one millisecond the later one is current",
    );
    now = T0 + 4000;
    tracker.observe("child-1", "run-1", {
      type: "tool_execution_end",
      toolCallId: "c2",
      toolName: "read",
    });
    assert.deepEqual(writes[4]!.openToolCalls, [
      { id: "c1", name: "bash", startedAt: T0 + 3000 },
    ]);
    now = T0 + 5000;
    tracker.observe("child-1", "run-1", {
      type: "message_end",
      message: {
        role: "assistant",
        usage: { input: 10, output: 5, cacheRead: 3, cacheWrite: 2 },
      },
    });
    assert.deepEqual(
      [writes[5]!.turnCount, writes[5]!.tokens],
      [1, { input: 10, output: 5, cacheRead: 3, cacheWrite: 2, total: 15 }],
    );
    now = T0 + 5500;
    tracker.observe("child-1", "run-1", { type: "turn_end" });
    assert.deepEqual(
      [writes.length, writes[6]!.lastActivityAt],
      [7, T0 + 5500],
      "the end of a turn is written at once",
    );
    now = T0 + 6000;
    tracker.observe("child-1", "run-1", { type: "agent_end" });
    assert.deepEqual(
      [writes.length, writes[7]!.openToolCalls],
      [8, []],
      "no tool outlives its run",
    );
    assert.equal(WEB_CHILD_ACTIVITY_WRITE_MS, 5000);
  });

  it("starts the counters of another run from zero", () => {
    const writes: WebChildActivityRecord[] = [];
    const tracker = createWebChildActivityTracker({
      now: () => T0,
      timers: manualTimers().api,
      write: (value) => {
        writes.push(structuredClone(value));
      },
    });
    tracker.observe("child-1", "run-1", {
      type: "tool_execution_start",
      toolCallId: "c1",
      toolName: "bash",
    });
    tracker.observe("child-1", "run-1", {
      type: "message_end",
      message: { role: "assistant", usage: { input: 1, output: 1 } },
    });
    tracker.observe("child-1", "run-2", { type: "agent_start" });
    const last = writes.at(-1)!;
    assert.deepEqual(
      [last.runId, last.turnCount, last.toolCount, last.openToolCalls, last.tokens.total],
      ["run-2", 0, 0, [], 0],
    );
  });

  it("continues the counters of the same run recorded before its runtime opened again", () => {
    const writes: WebChildActivityRecord[] = [];
    const reads: string[] = [];
    const read = (sessionId: string): WebChildActivityRecord => {
      reads.push(sessionId);
      return record();
    };
    const tracker = createWebChildActivityTracker({
      now: () => T0 + 20_000,
      timers: manualTimers().api,
      write: (value) => {
        writes.push(structuredClone(value));
      },
      read,
    });
    tracker.observe("child-1", "run-1", { type: "agent_start" });
    assert.deepEqual(
      writes.at(-1),
      record({ lastActivityAt: T0 + 20_000, openToolCalls: [] }),
      "the tools of the old runtime ended with it",
    );
    tracker.observe("child-1", "run-1", {
      type: "tool_execution_start",
      toolCallId: "c9",
      toolName: "bash",
    });
    assert.deepEqual(
      [writes.at(-1)!.toolCount, reads],
      [4, ["child-1"]],
      "the file is read once per run",
    );
    const other = createWebChildActivityTracker({
      now: () => T0,
      timers: manualTimers().api,
      write: (value) => {
        writes.push(structuredClone(value));
      },
      read: () => record({ runId: "run-0" }),
    });
    other.observe("child-1", "run-1", { type: "agent_start" });
    assert.deepEqual(
      [writes.at(-1)!.turnCount, writes.at(-1)!.toolCount, writes.at(-1)!.tokens.total],
      [0, 0, 0],
      "a recorded older run does not count",
    );
  });

  it("drops the tools of the old runtime from the file once the child opens", () => {
    const writes: WebChildActivityRecord[] = [];
    const tracker = createWebChildActivityTracker({
      now: () => T0 + 20_000,
      timers: manualTimers().api,
      write: (value) => {
        writes.push(structuredClone(value));
      },
      read: () => record(),
    });
    tracker.start("child-1");
    assert.deepEqual(writes, [record({ openToolCalls: [] })], "before the first event");
    tracker.start("child-1");
    tracker.observe("child-1", "run-1", {
      type: "tool_execution_start",
      toolCallId: "c9",
      toolName: "bash",
    });
    assert.deepEqual(
      [writes.length, writes.at(-1)!.toolCount, writes.at(-1)!.lastActivityAt],
      [3, 4, T0 + 20_000],
    );
    const written = (recorded: WebChildActivityRecord | undefined) => {
      const values: WebChildActivityRecord[] = [];
      createWebChildActivityTracker({
        now: () => T0,
        timers: manualTimers().api,
        write: (value) => {
          values.push(structuredClone(value));
        },
        read: () => recorded,
      }).start("child-1");
      return values;
    };
    assert.deepEqual(
      written(record({ runId: "run-0" })),
      [record({ runId: "run-0", openToolCalls: [] })],
      "whatever run the ledger names",
    );
    assert.deepEqual(written(undefined), [], "a run without a record waits for an event");
  });

  it("retries a failed write without waiting for another event", () => {
    const timers = manualTimers();
    const writes: WebChildActivityRecord[] = [];
    const errors: unknown[] = [];
    let failures = 0;
    const tracker = createWebChildActivityTracker({
      now: () => T0,
      timers: timers.api,
      write: (value) => {
        if (failures > 0) {
          failures -= 1;
          throw new Error("disk full");
        }
        writes.push(structuredClone(value));
      },
      onWriteError: (error) => errors.push(error),
    });
    tracker.observe("child-1", "run-1", {
      type: "tool_execution_start",
      toolCallId: "c1",
      toolName: "bash",
    });
    failures = 1;
    tracker.observe("child-1", "run-1", {
      type: "tool_execution_end",
      toolCallId: "c1",
      toolName: "bash",
    });
    assert.deepEqual([writes.length, errors.length, timers.active()], [1, 1, 1]);
    timers.fire();
    assert.deepEqual([writes.length, writes.at(-1)!.openToolCalls], [2, []]);
    assert.equal(timers.active(), 0);
  });

  it("writes nothing over the recorded run until its file can be read", () => {
    const busy = () => Object.assign(new Error("too many files"), { code: "EMFILE" });
    const tracker = (failures: number, recorded: WebChildActivityRecord | undefined) => {
      const timers = manualTimers();
      const writes: WebChildActivityRecord[] = [];
      const errors: unknown[] = [];
      let left = failures;
      const value = createWebChildActivityTracker({
        now: () => T0 + 20_000,
        timers: timers.api,
        write: (written) => {
          writes.push(structuredClone(written));
        },
        read: () => {
          if (left > 0) {
            left -= 1;
            throw busy();
          }
          return recorded;
        },
        onReadError: (error) => errors.push(error),
      });
      return { value, timers, writes, errors };
    };
    const opened = tracker(1, record());
    opened.value.start("child-1");
    assert.deepEqual(
      [opened.writes, opened.errors.length, opened.timers.active()],
      [[], 1, 1],
    );
    opened.timers.fire();
    assert.deepEqual(opened.writes, [record({ openToolCalls: [] })], "read recovered");
    const busyRun = tracker(2, record());
    busyRun.value.start("child-1");
    busyRun.value.observe("child-1", "run-1", {
      type: "tool_execution_start",
      toolCallId: "c9",
      toolName: "bash",
    });
    assert.deepEqual([busyRun.writes, busyRun.errors.length], [[], 2]);
    busyRun.timers.fire();
    assert.deepEqual(busyRun.writes, [
      record({
        lastActivityAt: T0 + 20_000,
        toolCount: 4,
        openToolCalls: [{ id: "c9", name: "bash", startedAt: T0 + 20_000 }],
      }),
    ]);
    const unrecorded = tracker(1, undefined);
    unrecorded.value.start("child-1");
    unrecorded.timers.fire();
    assert.deepEqual(
      [unrecorded.writes, unrecorded.timers.active()],
      [[], 0],
      "a run without a record still waits for its first event",
    );
  });

  it("keeps one tracker per child in this process across its runtimes", () => {
    const timers = manualTimers();
    const writes: WebChildActivityRecord[] = [];
    let writeFailures = 0;
    let readFailures = 0;
    let reads = 0;
    const create = () =>
      createWebChildActivityTracker({
        now: () => T0 + 20_000,
        timers: timers.api,
        write: (value) => {
          if (writeFailures > 0) {
            writeFailures -= 1;
            throw new Error("disk full");
          }
          writes.push(structuredClone(value));
        },
        read: (sessionId) => {
          reads += 1;
          if (readFailures > 0) {
            readFailures -= 1;
            throw Object.assign(new Error("too many files"), { code: "EMFILE" });
          }
          return sessionId === "child-b" ? record({ sessionId }) : undefined;
        },
      });
    const bash = (toolCallId: string) => ({
      type: "tool_execution_start",
      toolCallId,
      toolName: "bash",
    });
    const first = webChildActivityTracker("child-a", create);
    first.observe("child-a", "run-1", bash("c1"));
    writeFailures = 1;
    first.observe("child-a", "run-1", { type: "session_shutdown" });
    assert.equal(writes.length, 1);
    timers.fire();
    assert.deepEqual(
      [writes.length, writes.at(-1)!.openToolCalls, timers.active()],
      [2, [], 0],
      "a write failed at shutdown is retried after it",
    );
    const second = webChildActivityTracker("child-a", create);
    assert.equal(second, first);
    second.start("child-a");
    second.observe("child-a", "run-1", bash("c2"));
    assert.deepEqual(
      [writes.at(-1)!.toolCount, reads],
      [2, 1],
      "a runtime opened again continues from memory",
    );
    readFailures = 3;
    const busy = webChildActivityTracker("child-b", create);
    busy.start("child-b");
    busy.observe("child-b", "run-1", bash("c9"));
    busy.observe("child-b", "run-1", { type: "session_shutdown" });
    assert.deepEqual([writes.length, reads], [4, 4], "nothing over an unread file");
    webChildActivityTracker("child-b", create).start("child-b");
    assert.deepEqual(
      writes.at(-1),
      record({
        sessionId: "child-b",
        lastActivityAt: T0 + 20_000,
        toolCount: 4,
        openToolCalls: [],
      }),
      "the events seen while the file was unread count once it is read",
    );
  });

  it("closes a call without an id by its name", () => {
    const writes: WebChildActivityRecord[] = [];
    const tracker = createWebChildActivityTracker({
      now: () => T0,
      timers: manualTimers().api,
      write: (value) => {
        writes.push(structuredClone(value));
      },
    });
    tracker.observe("child-1", "run-1", {
      type: "tool_execution_start",
      toolCallId: "c1",
      toolName: "bash",
    });
    tracker.observe("child-1", "run-1", {
      type: "tool_execution_start",
      toolName: "bash",
    });
    assert.deepEqual(writes.at(-1)!.openToolCalls, [
      { id: "c1", name: "bash", startedAt: T0 },
      { name: "bash", startedAt: T0 },
    ]);
    tracker.observe("child-1", "run-1", { type: "tool_execution_end", toolName: "bash" });
    assert.deepEqual(writes.at(-1)!.openToolCalls, [
      { id: "c1", name: "bash", startedAt: T0 },
    ]);
  });

  it("reads the activity file and refuses a damaged one", async () => {
    await withAgentDir(() => {
      assert.equal(readWebChildActivity("child-1"), undefined);
      writeWebChildActivity(record());
      assert.deepEqual(readWebChildActivity("child-1"), record());
      fs.writeFileSync(
        webChildActivityFile("child-1"),
        JSON.stringify({ ...record(), turnCount: -1 }),
      );
      assert.throws(
        () => readWebChildActivity("child-1"),
        /child-1\.activity \(damaged: unexpected content\)/,
      );
      assert.throws(() => webChildActivityFile("../child"), /Invalid child session id/);
    });
  });

  it("reports no activity yet for a run the file does not belong to", () => {
    const activity = webChildRunActivity(ledger({ runId: "run-2" }), "idle", record());
    assert.deepEqual(activity, {
      state: "running",
      session: "idle",
      openTools: 0,
      turnCount: 0,
      toolCount: 0,
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    });
  });

  it("reports a closed child from its files without asking PI WEB", async () => {
    await withAgentDir(async () => {
      writeWebChildActivity(record());
      let requests = 0;
      const daemon = {
        request: async () => {
          requests += 1;
          return { status: 200, body: {} };
        },
      };
      const status = await webChildRunStatus(daemon, ledger());
      assert.equal(requests, 0, "GET status would open the closed child");
      assert.deepEqual(status.activity, {
        state: "running",
        session: "closed",
        lastActivityAt: iso(9000),
        openTools: 0,
        turnCount: 2,
        toolCount: 3,
        tokens: { input: 10, output: 5, cacheRead: 3, cacheWrite: 2, total: 15 },
      });
      const line = [
        "session closed; contract not loaded; activity: state running · session closed",
        "last activity 2026-12-23T10:00:09.000Z · no open tool · 2 turns · 3 tools",
        "15 tokens",
      ].join(" · ");
      assert.ok(status.text.includes(line), status.text);
    });
  });

  it("reports an open child with the session state of PI WEB and its current tool", async () => {
    await withAgentDir(async () => {
      writeWebChildActivity(record());
      const channel = webChildChannel("child-1");
      channel.companion = {
        generation: 1,
        runId: "run-1",
        state: { kind: "ready", digest: "digest" },
        isIdle: () => false,
        hasPendingMessages: () => false,
      } as unknown as WebCompanionHandle;
      try {
        const routes: string[] = [];
        const daemon = {
          request: async (_method: "GET" | "POST", route: string) => {
            routes.push(route);
            return {
              status: 200,
              body: { isStreaming: true, messageCount: 4, pendingMessageCount: 0 },
            };
          },
        };
        const status = await webChildRunStatus(daemon, ledger());
        assert.deepEqual(routes, ["/sessions/child-1/status?cwd=%2Frepo"]);
        assert.deepEqual(
          [
            status.activity.session,
            status.activity.currentTool,
            status.activity.currentToolStartedAt,
            status.activity.openTools,
          ],
          ["running", "bash", iso(8000), 1],
        );
        const head =
          "session running, 4 messages, 0 queued; contract restored; activity: " +
          "state running · session running · last activity ";
        assert.ok(status.text.includes(head), status.text);
        assert.match(
          status.text.slice(status.text.indexOf(head) + head.length),
          /^\S+ · tool bash since 2026-12-23T10:00:08\.000Z ·/,
        );
      } finally {
        channel.companion = undefined;
      }
    });
  });

  it("reports the open tools of the runtime here over those of its file", async () => {
    await withAgentDir(async () => {
      writeWebChildActivity(record({ sessionId: "child-live" }));
      const tracker = webChildActivityTracker("child-live", () =>
        createWebChildActivityTracker({
          timers: manualTimers().api,
          write: () => undefined,
          read: () => record({ sessionId: "child-live" }),
        }),
      );
      tracker.start("child-live");
      const channel = webChildChannel("child-live");
      channel.companion = {
        generation: 1,
        runId: "run-1",
        state: { kind: "ready", digest: "digest" },
        isIdle: () => false,
        hasPendingMessages: () => false,
      } as unknown as WebCompanionHandle;
      try {
        const daemon = {
          request: async () => ({ status: 200, body: { isStreaming: true } }),
        };
        const live = ledger({ sessionId: "child-live" });
        const before = (await webChildRunStatus(daemon, live)).activity;
        assert.deepEqual(
          [before.openTools, before.currentTool],
          [0, undefined],
          "the file still keeps the tool of the old runtime",
        );
        tracker.observe("child-live", "run-1", {
          type: "tool_execution_start",
          toolCallId: "c9",
          toolName: "read",
        });
        const after = (await webChildRunStatus(daemon, live)).activity;
        assert.deepEqual([after.openTools, after.currentTool], [1, "read"]);
      } finally {
        channel.companion = undefined;
      }
    });
  });

  it("reports what the runtime here saw when its file cannot tell", async () => {
    await withAgentDir(async () => {
      const read = (sessionId: string) => ({
        type: "tool_execution_start",
        toolCallId: `${sessionId}-call`,
        toolName: "read",
      });
      const gap = webChildActivityTracker("child-gap", () =>
        createWebChildActivityTracker({
          now: () => T0 + 20_000,
          timers: manualTimers().api,
          write: () => {
            throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
          },
          read: () => undefined,
        }),
      );
      gap.start("child-gap");
      gap.observe("child-gap", "run-1", read("child-gap"));
      const busy = webChildActivityTracker("child-busy", () =>
        createWebChildActivityTracker({
          now: () => T0 + 20_000,
          timers: manualTimers().api,
          write: () => undefined,
          read: () => {
            throw Object.assign(new Error("too many files"), { code: "EMFILE" });
          },
        }),
      );
      busy.start("child-busy");
      busy.observe("child-busy", "run-1", read("child-busy"));
      const daemon = {
        request: async () => ({ status: 200, body: { isStreaming: true } }),
      };
      const seen = async (sessionId: string) => {
        const channel = webChildChannel(sessionId);
        channel.companion = {
          generation: 1,
          runId: "run-1",
          state: { kind: "ready", digest: "digest" },
          isIdle: () => false,
          hasPendingMessages: () => false,
        } as unknown as WebCompanionHandle;
        try {
          const status = await webChildRunStatus(daemon, ledger({ sessionId }));
          const { activity } = status;
          return [
            activity.openTools,
            activity.currentTool,
            activity.toolCount,
            activity.lastActivityAt,
            /activity file unreadable/.test(status.text),
          ];
        } finally {
          channel.companion = undefined;
        }
      };
      const at = iso(20_000);
      assert.deepEqual(
        await seen("child-gap"),
        [1, "read", 1, at, false],
        "no file after its first write failed",
      );
      writeWebChildActivity(record({ sessionId: "child-gap", runId: "run-0" }));
      assert.deepEqual(await seen("child-gap"), [1, "read", 1, at, false], "another run");
      fs.writeFileSync(webChildActivityFile("child-gap"), "{broken");
      assert.deepEqual(await seen("child-gap"), [1, "read", 1, at, true], "damaged");
      fs.rmSync(webChildActivityFile("child-gap"));
      fs.mkdirSync(webChildActivityFile("child-gap"));
      assert.deepEqual(
        await seen("child-gap"),
        [1, "read", 1, at, true],
        "a file that cannot be read now",
      );
      writeWebChildActivity(record({ sessionId: "child-busy" }));
      assert.deepEqual(
        await seen("child-busy"),
        [1, "read", 4, at, false],
        "the counters of a file the runtime could not read yet",
      );
    });
  });

  it("turns show the calls the runtime here saw when its file cannot tell", async () => {
    await withAgentDir(async () => {
      const dir = String(process.env.PI_CODING_AGENT_DIR);
      const sessionId = "child-turns";
      const child = ledger({
        sessionId,
        sessionFile: path.join(dir, "child-turns.jsonl"),
        parentSessionFile: path.join(dir, "parent.jsonl"),
      });
      const call = (id: string, file: string) => ({
        type: "toolCall",
        id,
        name: "read",
        arguments: { path: file },
      });
      const entries = [
        { type: "session", version: 3, id: sessionId, timestamp: iso(0), cwd: "/repo" },
        {
          type: "custom",
          customType: WEB_CHILD_POLICY_TYPE,
          id: "p1",
          parentId: null,
          timestamp: iso(100),
          data: { runId: "run-1" },
        },
        {
          type: "message",
          id: "e1",
          parentId: "p1",
          timestamp: iso(1000),
          message: {
            role: "assistant",
            timestamp: T0 + 500,
            stopReason: "toolUse",
            content: [call("call-x", "a"), call("call-y", "b")],
          },
        },
      ];
      fs.writeFileSync(
        child.sessionFile,
        `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
      );
      writeWebChildLedger(child);
      const tracker = webChildActivityTracker(sessionId, () =>
        createWebChildActivityTracker({
          now: () => T0 + 20_000,
          timers: manualTimers().api,
          write: () => {
            throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
          },
          read: () => undefined,
        }),
      );
      tracker.start(sessionId);
      tracker.observe(sessionId, "run-1", {
        type: "tool_execution_start",
        toolCallId: "call-x",
        toolName: "read",
      });
      const ctx = { sessionManager: { getSessionFile: () => child.parentSessionFile } };
      const channel = webChildChannel(sessionId);
      channel.companion = {
        generation: 1,
        runId: "run-1",
        state: { kind: "ready", digest: "digest" },
        isIdle: () => false,
        hasPendingMessages: () => false,
      } as unknown as WebCompanionHandle;
      const seen = () => {
        const result = webChildTurns(ctx as never, sessionId, undefined);
        assert.ok(result);
        const tools = result.turns.items[0]?.tools ?? [];
        return [
          tools.map((tool) => [tool.id, tool.outcome, tool.startedAt]),
          /Activity file unreadable/.test(result.text),
        ];
      };
      // The second call tells a match by id from every open call shown as running.
      const want = [
        ["call-x", "running", iso(20_000)],
        ["call-y", "pending", undefined],
      ];
      try {
        assert.deepEqual(seen(), [want, false], "no file after its first write failed");
        writeWebChildActivity(record({ sessionId, runId: "run-0" }));
        assert.deepEqual(seen(), [want, false], "another run");
        fs.writeFileSync(webChildActivityFile(sessionId), "{broken");
        assert.deepEqual(seen(), [want, true], "damaged");
        fs.rmSync(webChildActivityFile(sessionId));
        fs.mkdirSync(webChildActivityFile(sessionId));
        assert.deepEqual(seen(), [want, true], "a file that cannot be read now");
      } finally {
        channel.companion = undefined;
      }
    });
  });

  it("turns name only the runs its ledger took", async () => {
    await withAgentDir(async () => {
      const dir = String(process.env.PI_CODING_AGENT_DIR);
      const sessionId = "child-runs";
      const child = ledger({
        sessionId,
        sessionFile: path.join(dir, "child-runs.jsonl"),
        parentSessionFile: path.join(dir, "parent.jsonl"),
      });
      const policy = (id: string, parentId: string | null, runId: string) => ({
        type: "custom",
        customType: WEB_CHILD_POLICY_TYPE,
        id,
        parentId,
        timestamp: iso(100),
        data: { runId },
      });
      const answer = (id: string, parentId: string, text: string) => ({
        type: "message",
        id,
        parentId,
        timestamp: iso(1000),
        message: {
          role: "assistant",
          timestamp: T0 + 500,
          stopReason: "stop",
          content: [{ type: "text", text }],
        },
      });
      // A resume whose ledger write failed left its policy; the child went on with run-1.
      const entries = [
        { type: "session", version: 3, id: sessionId, timestamp: iso(0), cwd: "/repo" },
        policy("p1", null, "run-1"),
        answer("a1", "p1", "first"),
        policy("p2", "a1", "run-2"),
        answer("a2", "p2", "after the failed resume"),
      ];
      fs.writeFileSync(
        child.sessionFile,
        `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
      );
      const ctx = { sessionManager: { getSessionFile: () => child.parentSessionFile } };
      const runs = () =>
        webChildTurns(ctx as never, sessionId, undefined)?.turns.items.map(
          (turn) => turn.runId,
        );
      writeWebChildLedger(child);
      assert.deepEqual(runs(), ["run-1", "run-1"]);
      writeWebChildLedger({ ...child, runId: "run-2", runIds: ["run-1"] });
      assert.deepEqual(runs(), ["run-1", "run-2"]);
    });
  });
});
