import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { createSubagentExecutor } from "../../src/runs/foreground/subagent-executor.ts";
import type { AuthorityPolicyConfig, SubagentState } from "../../src/shared/types.ts";
import { readProcessStartTime, resetPiWebDaemonDetection } from "../../src/web/daemon.ts";
import { WEB_CHILD_POLICY_TYPE } from "../../src/web/policy.ts";

function createState(): SubagentState {
	return {
		baseCwd: "",
		currentSessionId: null,
		asyncJobs: new Map(),
		foregroundRuns: new Map(),
		foregroundControls: new Map(),
		lastForegroundControlId: null,
		pendingForegroundControlNotices: new Map(),
		cleanupTimers: new Map(),
		lastUiContext: null,
		poller: null,
		completionSeen: new Map(),
		watcher: null,
		watcherRestartTimer: null,
		resultFileCoalescer: { schedule: () => false, clear: () => {} },
	};
}

function createExecutor(authorityPolicy?: AuthorityPolicyConfig, childSafe = false) {
	return createSubagentExecutor({
		pi: { events: { emit() {}, on() { return () => {}; } }, getSessionName() { return "parent"; } } as any,
		state: createState(),
		config: { maxSubagentDepth: 2, control: {}, intercomBridge: {}, ...(authorityPolicy ? { authorityPolicy } : {}) } as any,
		...(childSafe ? { allowMutatingManagementActions: false } : {}),
		asyncByDefault: false,
		tempArtifactsDir: os.tmpdir(),
		getSubagentSessionRoot: () => os.tmpdir(),
		expandTilde: (value) => value,
		discoverAgents: () => ({ agents: [] }),
	});
}

function ctx(ui?: { confirm: () => Promise<boolean> }) {
	return {
		cwd: os.tmpdir(),
		hasUI: Boolean(ui),
		...(ui ? { ui } : {}),
		sessionManager: { getSessionId() { return "session"; }, getSessionFile() { return null; } },
		modelRegistry: { getAvailable() { return []; } },
	} as any;
}

async function run(action: string, policy?: AuthorityPolicyConfig, ui?: { confirm: () => Promise<boolean> }, childSafe = false): Promise<{ text: string; isError?: boolean }> {
	const result = await createExecutor(policy, childSafe).execute(action, { action }, new AbortController().signal, undefined, ctx(ui));
	return { text: result.content.find((entry) => entry.type === "text")?.text ?? "", ...(result.isError === undefined ? {} : { isError: result.isError }) };
}

// `project.open` spawns the Herdr CLI, so point the client at a path that cannot
// exist whenever the policy is expected to let the action through.
async function withoutHerdr<T>(body: () => Promise<T>): Promise<T> {
	const previous = process.env.HERDR_BIN;
	process.env.HERDR_BIN = path.join(os.tmpdir(), "pi-subagents-absent-herdr-binary");
	try {
		return await body();
	} finally {
		if (previous === undefined) delete process.env.HERDR_BIN;
		else process.env.HERDR_BIN = previous;
	}
}

// Inside PI WEB an owner marker naming this process makes the session daemon detected; outside, no PI WEB variable is set.
async function withPiWeb<T>(inside: boolean, body: () => Promise<T>): Promise<T> {
	const keys = ["PI_WEB_SESSION", "PI_WEB_DATA_DIR", "PI_WEB_SESSIOND_SOCKET", "PI_WEB_SESSIOND_PORT"] as const;
	const previous = keys.map((key) => process.env[key]);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-peer-web-"));
	for (const key of keys) delete process.env[key];
	if (inside) {
		const endpoint = path.join(dir, "d.sock");
		process.env.PI_WEB_SESSION = "1";
		process.env.PI_WEB_DATA_DIR = dir;
		process.env.PI_WEB_SESSIOND_SOCKET = endpoint;
		fs.writeFileSync(path.join(dir, "sessiond-owner.json"), JSON.stringify({ pid: process.pid, processStartTime: readProcessStartTime(process.pid), endpoint }));
	}
	resetPiWebDaemonDetection();
	try {
		return await body();
	} finally {
		keys.forEach((key, index) => {
			const value = previous[index];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		});
		resetPiWebDaemonDetection();
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

// `peer.open` under a policy that would ask, so `asked` tells whether a refusal came before the policy.
async function peerOpen(params: Record<string, unknown>, sessionManager: Record<string, unknown>, options: { childSafe?: boolean; cwd?: string; allow?: boolean } = {}): Promise<{ text: string; isError?: boolean; asked: number }> {
	let asked = 0;
	const context = { ...ctx({ confirm: async () => { asked += 1; return options.allow ?? true; } }), cwd: options.cwd ?? os.tmpdir(), sessionManager: { getSessionId() { return "session"; }, getSessionFile() { return null; }, ...sessionManager } };
	const result = await createExecutor({ peerOpen: "confirm" }, options.childSafe).execute("peer.open", { action: "peer.open", message: "/probe", ...params }, new AbortController().signal, undefined, context);
	return { text: result.content.find((entry) => entry.type === "text")?.text ?? "", ...(result.isError === undefined ? {} : { isError: result.isError }), asked };
}

describe("inspector and project pane authority policy", () => {
	it("requires confirmation for project.open and fails closed without an interactive UI", async () => {
		const { text, isError } = await run("project.open");

		assert.equal(isError, true);
		assert.match(text, /requires user confirmation for action 'project\.open'/);
	});

	it("cancels project.open when the operator declines the confirmation", async () => {
		let asked = 0;
		const { text } = await run("project.open", undefined, { confirm: async () => { asked += 1; return false; } });

		assert.equal(asked, 1);
		assert.match(text, /Action 'project\.open' canceled; authority was not granted\./);
	});

	it("forbids project.open outright when the policy says so", async () => {
		const { text, isError } = await run("project.open", { projectOpen: "forbid" });

		assert.equal(isError, true);
		assert.match(text, /Authority policy forbids action 'project\.open'\./);
	});

	it("runs project.open unprompted when the policy opts back in to auto", async () => {
		const { text } = await withoutHerdr(() => run("project.open", { projectOpen: "auto" }));

		assert.doesNotMatch(text, /Authority policy/);
		assert.match(text, /Herdr/);
	});

	it("leaves inspector.open automatic by default so the plugin gate still decides", async () => {
		const { text } = await run("inspector.open");

		assert.doesNotMatch(text, /Authority policy/);
		assert.match(text, /Inspector actions require id or dir/);
	});

	it("forbids inspector.open when the policy says so", async () => {
		const { text, isError } = await run("inspector.open", { inspectorOpen: "forbid" });

		assert.equal(isError, true);
		assert.match(text, /Authority policy forbids action 'inspector\.open'\./);
	});

	it("requires confirmation for inspector.open when the operator opts in", async () => {
		const { text, isError } = await run("inspector.open", { inspectorOpen: "confirm" });

		assert.equal(isError, true);
		assert.match(text, /requires user confirmation for action 'inspector\.open'/);
	});

	it("refuses project.open in child-safe fanout mode without prompting for authority", async () => {
		let asked = 0;
		const { text, isError } = await run("project.open", undefined, { confirm: async () => { asked += 1; return true; } }, true);

		assert.equal(asked, 0);
		assert.equal(isError, true);
		assert.match(text, /Action 'project\.open' is not available from child-safe subagent fanout mode\./);
	});

	it("reports the child-safe restriction for inspector.open rather than the policy that also forbids it", async () => {
		const { text, isError } = await run("inspector.open", { inspectorOpen: "forbid" }, undefined, true);

		assert.equal(isError, true);
		assert.match(text, /Action 'inspector\.open' is not available from child-safe subagent fanout mode\./);
	});

	it("refuses schedule.create in child-safe fanout mode without prompting for authority", async () => {
		let asked = 0;
		const { text, isError } = await run("schedule.create", { scheduleCreate: "confirm" }, { confirm: async () => { asked += 1; return true; } }, true);

		assert.equal(asked, 0);
		assert.equal(isError, true);
		assert.match(text, /Action 'schedule\.create' is not available from child-safe subagent fanout mode\./);
	});

	it("refuses peer.open in child-safe fanout mode without prompting for authority", async () => {
		const { text, isError, asked } = await withPiWeb(true, () => peerOpen({}, { getEntries() { return []; } }, { childSafe: true }));

		assert.equal(asked, 0);
		assert.equal(isError, true);
		assert.match(text, /Action 'peer\.open' is not available from child-safe subagent fanout mode\./);
	});

	it("refuses peer.open from a PI WEB hosted child and in a terminal before the authority policy", async () => {
		const child = { getEntries() { return [{ type: "custom", customType: WEB_CHILD_POLICY_TYPE, data: {} }]; } };
		const hosted = await withPiWeb(true, () => peerOpen({}, child));
		const terminal = await withPiWeb(false, () => peerOpen({}, { getEntries() { return []; } }));

		assert.deepEqual([hosted.asked, hosted.isError], [0, true]);
		assert.match(hosted.text, /Action 'peer\.open' is not available from a PI WEB hosted child\./);
		assert.deepEqual([terminal.asked, terminal.isError], [0, true]);
		assert.match(terminal.text, /works only inside PI WEB/);
	});

	it("refuses peer.open from a spawn_subsession child before the authority policy, but not from a fork or a detached child", async () => {
		const spawned = (id: string) => ({ type: "custom", customType: "pi-web.subsession.spawned", data: { version: 1, spawnedBySessionId: "parent", spawnedSessionId: id } });
		const message = { type: "message", message: { role: "user", content: "hi" } };
		const session = (entries: unknown[], parentSession?: string) => ({ getHeader() { return { type: "session", id: "session", parentSession }; }, getEntries() { return entries; } });
		const child = await withPiWeb(true, () => peerOpen({}, session([message, spawned("session")], "/sessions/parent.jsonl")));
		const unmarked = await withPiWeb(true, () => peerOpen({}, session([{ type: "thinking_level_change", thinkingLevel: "off" }], "/sessions/parent.jsonl")));
		const opened = await withPiWeb(true, async () => [
			await peerOpen({}, session([message], "/sessions/top.jsonl"), { allow: false }),
			await peerOpen({}, session([message, spawned("child")], "/sessions/child.jsonl"), { allow: false }),
			await peerOpen({}, session([spawned("session")]), { allow: false }),
		]);

		assert.deepEqual([child.asked, child.isError], [0, true]);
		assert.match(child.text, /Action 'peer\.open' is not available from a PI WEB hosted child\./);
		assert.deepEqual([unmarked.asked, unmarked.isError], [0, true]);
		assert.match(unmarked.text, /not available before the first message of a session with a parent/);
		for (const result of opened) {
			assert.equal(result.asked, 1);
			assert.match(result.text, /Action 'peer\.open' canceled; authority was not granted\./);
		}
	});

	it("refuses an empty peer.open message before the authority policy", async () => {
		const { text, isError, asked } = await withPiWeb(true, () => peerOpen({ message: " \n" }, { getEntries() { return []; } }));

		assert.deepEqual([asked, isError], [0, true]);
		assert.equal(text, "peer.open requires message, the first prompt of the new session.");
	});

	it("resolves a relative peer.open cwd against the cwd of the opening session", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-peer-cwd-"));
		const from = path.join(root, "from");
		fs.mkdirSync(from);
		try {
			const { text, isError, asked } = await withPiWeb(true, () => peerOpen({ cwd: "../missing" }, { getEntries() { return []; } }, { cwd: from }));

			assert.deepEqual([asked, isError], [0, true]);
			assert.equal(text, `peer.open cwd is not a directory: ${path.join(root, "missing")}`);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
