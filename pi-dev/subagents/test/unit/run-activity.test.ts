import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { asyncRunActivity, keepCacheTokens } from "../../src/runs/shared/run-activity.ts";
import type { AsyncStatus } from "../../src/shared/types.ts";

type Step = NonNullable<AsyncStatus["steps"]>[number];

describe("run activity tokens", () => {
  it("keeps the live cache counts when the totals of a step are replaced", () => {
    const live = { input: 9, output: 4, total: 13, cacheRead: 30, cacheWrite: 7 };
    const replaced = { input: 10, output: 5, total: 15, window: 40 };
    assert.deepEqual(keepCacheTokens(replaced, live), {
      input: 10,
      output: 5,
      total: 15,
      window: 40,
      cacheRead: 30,
      cacheWrite: 7,
    });
  });

  it("prefers the cache counts of the new totals and adds none unseen", () => {
    const plain = { input: 1, output: 1, total: 2 };
    assert.deepEqual(
      keepCacheTokens(
        { ...plain, cacheRead: 5 },
        { input: 0, output: 0, total: 0, cacheRead: 3, cacheWrite: 2 },
      ),
      { ...plain, cacheRead: 5, cacheWrite: 2 },
    );
    assert.deepEqual(keepCacheTokens(plain, undefined), plain);
    assert.deepEqual(keepCacheTokens(plain, { ...plain }), plain);
  });
});

describe("async run activity", () => {
  const T0 = Date.parse("2026-12-23T10:00:00.000Z");
  const bash = { id: "c1", name: "bash", startedAt: T0 + 8000 };
  /** The tool of a status whose top still names the tool of its last event. */
  const tool = (state: AsyncStatus["state"], steps: Step[]) => {
    const activity = asyncRunActivity({
      runId: "run-1",
      mode: "single",
      state,
      startedAt: T0,
      currentTool: "bash",
      currentToolStartedAt: T0 + 8000,
      steps,
    } as AsyncStatus);
    return [activity.currentTool, activity.currentToolStartedAt, activity.openTools];
  };

  it("names the current tool only from the open calls of running steps", () => {
    // A stale run check, a stop or a timeout fails the steps and leaves the tool on top.
    assert.deepEqual(
      tool("failed", [{ agent: "worker", status: "failed", openToolCalls: [bash] }]),
      [undefined, undefined, 0],
    );
    // A step that ended leaves its tool on top until another step sends an event.
    assert.deepEqual(
      tool("running", [
        { agent: "a", status: "complete" },
        { agent: "b", status: "running", openToolCalls: [] },
      ]),
      [undefined, undefined, 0],
    );
    const read = { id: "c2", name: "read", startedAt: T0 + 9000 };
    assert.deepEqual(
      tool("running", [
        { agent: "a", status: "complete", openToolCalls: [bash] },
        { agent: "b", status: "running", openToolCalls: [read] },
      ]),
      ["read", new Date(T0 + 9000).toISOString(), 1],
    );
  });

  it("of tools started in one millisecond names the one numbered later", () => {
    // Parallel steps list their calls by step, not by start.
    const call = (id: string, name: string, order?: number) => ({
      id,
      name,
      startedAt: T0 + 9000,
      ...(order === undefined ? {} : { order }),
    });
    const steps = (first: number, second: number): Step[] => [
      { agent: "a", status: "running", openToolCalls: [call("a1", "read", first)] },
      { agent: "b", status: "running", openToolCalls: [call("b1", "grep", second)] },
    ];
    const at = new Date(T0 + 9000).toISOString();
    assert.deepEqual(tool("running", steps(2, 1)), ["read", at, 2]);
    assert.deepEqual(tool("running", steps(1, 2)), ["grep", at, 2]);
    // Without numbers, as PI WEB lists the calls of one child, the later in the list.
    const web = [call("a1", "read"), call("a2", "grep")];
    assert.deepEqual(
      tool("running", [{ agent: "a", status: "running", openToolCalls: web }]),
      ["grep", at, 2],
    );
  });

  it("names the tool numbered later when the clock stepped back between starts", () => {
    const call = (id: string, name: string, startedAt: number, order: number) =>
      ({ id, name, startedAt, order });
    const read = call("a1", "read", T0 + 9000, 1);
    const grep = call("b1", "grep", T0 + 8000, 2);
    const steps: Step[] = [
      { agent: "a", status: "running", openToolCalls: [read] },
      { agent: "b", status: "running", openToolCalls: [grep] },
    ];
    assert.deepEqual(
      tool("running", steps),
      ["grep", new Date(T0 + 8000).toISOString(), 2],
    );
  });
});
