import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
  runSubagent,
  type SubagentRunConfig,
} from "../../src/runs/background/subagent-runner.ts";
import type { RunnerStep } from "../../src/runs/shared/parallel-utils.ts";
import { createFakeChildSessions } from "../support/fake-child-session.ts";

interface Tokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

// One assistant message per child; the fake session ends the child after it.
function answer(task: string, usage: Tokens) {
  return {
    matchArgIncludes: task,
    jsonl: [
      {
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: `${task} done` }],
          model: "mock/test-model",
          stopReason: "stop",
          usage: { ...usage, cost: { total: 0 } },
        },
      },
    ],
  };
}

async function runStatus(
  name: string,
  steps: RunnerStep[],
  answers: ReturnType<typeof answer>[],
  resultMode: SubagentRunConfig["resultMode"],
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `pi-runner-cache-${name}-`));
  try {
    const queue = path.join(root, "queue");
    const asyncDir = path.join(root, "run");
    fs.mkdirSync(queue, { recursive: true });
    fs.mkdirSync(asyncDir, { recursive: true });
    answers.forEach((entry, index) => {
      const file = `pending-${String(index + 1).padStart(6, "0")}.json`;
      fs.writeFileSync(path.join(queue, file), JSON.stringify(entry));
    });
    // Without a session directory the step totals come from the final usage, which
    // carries no cache counts.
    const config: SubagentRunConfig = {
      id: `cache-${name}`,
      steps,
      resultPath: path.join(asyncDir, "result.json"),
      cwd: root,
      placeholder: "{previous}",
      asyncDir,
      sessionId: `session-cache-${name}`,
      artifactConfig: { enabled: false },
      share: false,
      resultMode,
    };
    await runSubagent(config, createFakeChildSessions(() => queue).factory);
    return JSON.parse(fs.readFileSync(path.join(asyncDir, "status.json"), "utf8")) as {
      state: string;
      steps: Array<{ status: string; tokens?: Record<string, number> }>;
      totalTokens?: Record<string, number>;
    };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe("async runner cache tokens", () => {
  it("keeps the cache counts of a step and of its run", async () => {
    const status = await runStatus(
      "single",
      [{ agent: "worker", task: "CACHE-S", completionGuard: false }],
      [answer("CACHE-S", { input: 10, output: 5, cacheRead: 31, cacheWrite: 7 })],
      "single",
    );
    const tokens = {
      input: 10,
      output: 5,
      total: 15,
      window: 41,
      windowPeak: 41,
      cacheRead: 31,
      cacheWrite: 7,
    };
    assert.deepEqual(
      [status.state, status.steps.map((step) => step.status)],
      ["complete", ["complete"]],
    );
    assert.deepEqual(status.steps[0]?.tokens, tokens, "the step");
    assert.deepEqual(status.totalTokens, tokens, "the run");
  });

  it("keeps the cache counts of parallel tasks and of their run", async () => {
    const status = await runStatus(
      "parallel",
      [
        {
          parallel: [
            { agent: "worker-a", task: "CACHE-A", completionGuard: false },
            { agent: "worker-b", task: "CACHE-B", completionGuard: false },
          ],
          concurrency: 2,
        },
      ],
      [
        answer("CACHE-A", { input: 10, output: 5, cacheRead: 31, cacheWrite: 7 }),
        answer("CACHE-B", { input: 20, output: 8, cacheRead: 41, cacheWrite: 11 }),
      ],
      "parallel",
    );
    assert.deepEqual(
      [status.state, status.steps.map((step) => step.status)],
      ["complete", ["complete", "complete"]],
    );
    assert.deepEqual(
      status.steps.map((step) => step.tokens),
      [
        {
          input: 10,
          output: 5,
          total: 15,
          window: 41,
          windowPeak: 41,
          cacheRead: 31,
          cacheWrite: 7,
        },
        {
          input: 20,
          output: 8,
          total: 28,
          window: 61,
          windowPeak: 61,
          cacheRead: 41,
          cacheWrite: 11,
        },
      ],
      "the steps",
    );
    // The group totals take the window of its last task, whichever ended last.
    assert.deepEqual(
      status.totalTokens,
      {
        input: 30,
        output: 13,
        total: 43,
        window: 61,
        windowPeak: 61,
        cacheRead: 72,
        cacheWrite: 18,
      },
      "the run",
    );
  });
});
