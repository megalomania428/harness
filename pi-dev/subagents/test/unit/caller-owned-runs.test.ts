import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { handleSubagentControlNotice } from "../../src/extension/control-notices.ts";
import { SUBAGENT_RPC_PROTOCOL_VERSION, SUBAGENT_RPC_REQUEST_EVENT, registerSubagentRpcBridge, subagentRpcReplyEvent, type SubagentRpcReplyEnvelope } from "../../src/extension/rpc.ts";
import { handleSubagentSteeringNotice } from "../../src/extension/steering-notices.ts";
import { createNativeSupervisorChannel, ensureSupervisorChannelDir, resolveSupervisorChannelDir } from "../../src/intercom/native-supervisor-channel.ts";
import { resolveAsyncResumeTarget } from "../../src/runs/background/async-resume.ts";
import { summarizeAsyncStatus } from "../../src/runs/background/async-status.ts";
import registerSubagentNotify from "../../src/runs/background/notify.ts";
import { resultFilePath, writeAsyncResultFile } from "../../src/runs/background/result-files.ts";
import { createResultWatcher } from "../../src/runs/background/result-watcher.ts";
import { createWaitSubscriptionManager } from "../../src/runs/background/wait-subscriptions.ts";
import { createSubagentExecutor } from "../../src/runs/foreground/subagent-executor.ts";
import { callerOwnedResumeRefusal, takeCallerOwnedRequest } from "../../src/shared/caller-owned.ts";
import { ASYNC_DIR, RESULTS_DIR, SUBAGENT_ASYNC_COMPLETE_EVENT, SUBAGENT_SUPERVISOR_REQUEST_EVENT, type AsyncStatus, type ControlEvent, type SubagentState } from "../../src/shared/types.ts";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const temporary: string[] = [];

afterEach(() => {
	for (const entry of temporary.splice(0)) fs.rmSync(entry, { recursive: true, force: true });
});

function tempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-caller-owned-"));
	temporary.push(dir);
	return dir;
}

function makeState(sessionId: string | null = null, ctx: unknown = null): SubagentState {
	return {
		baseCwd: process.cwd(),
		currentSessionId: sessionId,
		supervisorOwnerSessionId: sessionId,
		asyncJobs: new Map(),
		foregroundControls: new Map(),
		lastForegroundControlId: null,
		cleanupTimers: new Map(),
		lastUiContext: ctx as SubagentState["lastUiContext"],
		poller: null,
		completionSeen: new Map(),
		watcher: null,
		watcherRestartTimer: null,
		resultFileCoalescer: { schedule: () => false, clear: () => {} },
	};
}

class FakeEvents {
	private handlers = new Map<string, Array<(data: unknown) => void>>();

	on(event: string, handler: (data: unknown) => void): () => void {
		this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
		return () => this.handlers.set(event, (this.handlers.get(event) ?? []).filter((candidate) => candidate !== handler));
	}

	emit(event: string, data: unknown): void {
		for (const handler of [...(this.handlers.get(event) ?? [])]) handler(data);
	}
}

function rpcContext() {
	return { cwd: "/repo", sessionManager: { getSessionId: () => "session-1", getSessionFile: () => "/sessions/parent.jsonl" } } as never;
}

function rpc(events: FakeEvents, requestId: string, method: string, params?: unknown): Promise<SubagentRpcReplyEnvelope> {
	const reply = new Promise<SubagentRpcReplyEnvelope>((resolve) => {
		const unsubscribe = events.on(subagentRpcReplyEvent(requestId), (payload) => {
			unsubscribe();
			resolve(payload as SubagentRpcReplyEnvelope);
		});
	});
	events.emit(SUBAGENT_RPC_REQUEST_EVENT, { version: SUBAGENT_RPC_PROTOCOL_VERSION, requestId, method, ...(params !== undefined ? { params } : {}) });
	return reply;
}

function errorCode(reply: SubagentRpcReplyEnvelope): string | undefined {
	return reply.success ? undefined : reply.error.code;
}

describe("RPC callerOwned", () => {
	it("marks spawn and resume requests only through the bridge and refuses what it cannot own", async () => {
		const events = new FakeEvents();
		const executed: Array<{ params: Record<string, unknown>; marked: boolean }> = [];
		const bridge = registerSubagentRpcBridge({
			events,
			getContext: rpcContext,
			execute: async (_id, params) => {
				executed.push({ params: params as Record<string, unknown>, marked: takeCallerOwnedRequest(params) });
				return { content: [{ type: "text", text: "ok" }], details: { mode: "single", results: [] } } as never;
			},
		});
		try {
			assert.equal((await rpc(events, "spawn-owned", "spawn", { agent: "worker", task: "Do it", callerOwned: true })).success, true);
			assert.equal((await rpc(events, "spawn-plain", "spawn", { agent: "worker", task: "Do it" })).success, true);
			assert.equal((await rpc(events, "resume-owned", "resume", { id: "run-1", message: "Go on", callerOwned: true })).success, true);
			assert.equal((await rpc(events, "resume-plain", "resume", { id: "run-1", message: "Go on", callerOwned: false })).success, true);
			assert.deepEqual(executed.map((entry) => entry.marked), [true, false, true, false]);
			assert.ok(executed.every((entry) => !("callerOwned" in entry.params)), "the option never reaches the executor as a field");

			assert.equal(errorCode(await rpc(events, "spawn-workflow", "spawn", { workflowScript: "return 1", callerOwned: true })), "invalid_params");
			assert.equal(errorCode(await rpc(events, "spawn-string", "spawn", { agent: "worker", task: "Do it", callerOwned: "yes" })), "invalid_params");
			assert.equal(errorCode(await rpc(events, "resume-string", "resume", { id: "run-1", message: "Go on", callerOwned: 1 })), "invalid_params");
			assert.equal(executed.length, 4, "refused requests never reach the executor");
		} finally {
			bridge.dispose();
		}
	});

	it("announces the options in ping and forwards replies", async () => {
		const events = new FakeEvents();
		const executed: unknown[] = [];
		const replies: unknown[] = [];
		const bridge = registerSubagentRpcBridge({
			events,
			getContext: rpcContext,
			execute: async (_id, params) => {
				executed.push(params);
				return { content: [{ type: "text", text: "ok" }], details: { mode: "single", results: [] } } as never;
			},
			supervisorReply: (input) => {
				replies.push(input);
				if (input.replyTo === "missing") throw new Error("No pending supervisor request found for replyTo 'missing'.");
				return { replyTo: input.replyTo, runId: input.runId, agent: "worker" };
			},
		});
		try {
			const ping = await rpc(events, "ping", "ping") as { success: true; data: { methods: string[]; capabilities: Record<string, unknown>; events: Record<string, unknown> } };
			assert.ok(ping.data.methods.includes("reply"));
			assert.equal(ping.data.capabilities.callerOwnedRuns, true);
			assert.equal(ping.data.capabilities.supervisorReply, true);
			assert.equal(ping.data.events.supervisorRequest, SUBAGENT_SUPERVISOR_REQUEST_EVENT);
			assert.equal(ping.data.events.peerRequest, "subagent:peer-request");
			assert.deepEqual(ping.data.capabilities.peerRequests, { version: 1 });

			const reply = await rpc(events, "reply", "reply", { runId: "run-1", replyTo: "request-1", message: " Proceed " }) as { success: true; data: unknown };
			assert.deepEqual(reply.data, { replyTo: "request-1", runId: "run-1", agent: "worker" });
			assert.deepEqual(replies[0], { runId: "run-1", replyTo: "request-1", message: "Proceed" });
			assert.equal(errorCode(await rpc(events, "reply-missing", "reply", { runId: "run-1", replyTo: "missing", message: "x" })), "not_found");
			assert.equal(errorCode(await rpc(events, "reply-empty", "reply", { runId: "run-1", replyTo: "request-1", message: " " })), "invalid_params");
			assert.equal(executed.length, 0, "ping and reply never reach the executor");
		} finally {
			bridge.dispose();
		}
	});
});

describe("caller-owned runs never start a parent turn", () => {
	it("records the completion visibly without a turn and leaves PI WEB hosted completions to PI WEB", () => {
		const events = new EventEmitter();
		const sent: Array<{ message: { display?: boolean }; options: { triggerTurn?: boolean } }> = [];
		const pi = {
			events: { on: (event: string, handler: (data: unknown) => void) => { events.on(event, handler); return () => events.off(event, handler); }, emit: (event: string, data: unknown) => events.emit(event, data) },
			sendMessage: (message: { display?: boolean }, options: { triggerTurn?: boolean }) => { sent.push({ message, options }); },
		};
		const notifier = registerSubagentNotify(pi as never, { currentSessionId: "session-1", completionOwnerId: "owner-1" } as never, { batchConfig: { enabled: false } });
		try {
			const base = { source: "async", sessionId: "session-1", completionOwnerId: "owner-1", agent: "worker", mode: "single", success: true, state: "complete", summary: "Done" };
			events.emit(SUBAGENT_ASYNC_COMPLETE_EVENT, { ...base, id: "run-plain" });
			events.emit(SUBAGENT_ASYNC_COMPLETE_EVENT, { ...base, id: "run-owned", callerOwned: true });
			events.emit(SUBAGENT_ASYNC_COMPLETE_EVENT, { ...base, id: "run-failed", success: false, state: "failed", callerOwned: true });
			events.emit(SUBAGENT_ASYNC_COMPLETE_EVENT, { ...base, id: "run-web", callerOwned: true, webHosted: true, triggerTurn: false });
			assert.equal(sent.length, 3, "the PI WEB hosted completion is not recorded twice");
			assert.equal(sent[0]?.options.triggerTurn, true, "a run without the option wakes the parent as before");
			assert.deepEqual(sent.slice(1).map((entry) => [entry.options.triggerTurn, entry.message.display]), [[false, true], [false, true]]);
		} finally {
			notifier.dispose();
		}
	});

	it("delivers control and steering notices of caller-owned runs without a turn", () => {
		const sent: Array<{ options: { triggerTurn?: boolean } }> = [];
		const pi = { sendMessage: (_message: unknown, options: { triggerTurn?: boolean }) => { sent.push({ options }); } };
		const event: ControlEvent = { type: "needs_attention", to: "needs_attention", ts: 1, runId: "run-1", agent: "worker", index: 0, message: "worker needs attention", reason: "idle" };
		handleSubagentControlNotice({ pi: pi as never, state: makeState(), visibleControlNotices: new Set(), details: { event, source: "async" } });
		handleSubagentControlNotice({ pi: pi as never, state: makeState(), visibleControlNotices: new Set(), details: { event, source: "async", callerOwned: true } });
		const state = makeState("session-1");
		const notice = { requestId: "steer-1", runId: "run-1", state: "failed" as const, message: "Steering failed", currentSessionId: "session-1" };
		handleSubagentSteeringNotice({ pi: pi as never, state, details: notice as never });
		handleSubagentSteeringNotice({ pi: pi as never, state, details: { ...notice, requestId: "steer-2", callerOwned: true } as never });
		assert.deepEqual(sent.map((entry) => entry.options.triggerTurn), [true, false, true, false]);
	});

	it("hands a supervisor request of a caller-owned run to the code and takes its reply", () => {
		const sessionId = `session-${randomUUID()}`;
		const ownedRun = `run-${randomUUID()}`;
		const plainRun = `run-${randomUUID()}`;
		const channels: string[] = [];
		const writeRequest = (runId: string): string => {
			const channelDir = resolveSupervisorChannelDir(runId, "worker", 0);
			channels.push(channelDir);
			ensureSupervisorChannelDir(channelDir);
			const id = randomUUID();
			fs.writeFileSync(path.join(channelDir, "requests", `${id}.json`), JSON.stringify({
				type: "subagent.supervisor.request", id, createdAt: Date.now(), reason: "need_decision", message: "Which one?",
				expectsReply: true, orchestratorSessionId: sessionId, runId, agent: "worker", childIndex: 0,
			}));
			return id;
		};
		const ownedRequest = writeRequest(ownedRun);
		const plainRequest = writeRequest(plainRun);
		const emitted: Array<{ event: string; data: { requestId?: string; replyTo?: string; runId?: string } }> = [];
		const sent: Array<{ details?: { id?: string }; triggerTurn?: boolean }> = [];
		const pi = {
			getAllTools: () => [],
			registerTool: () => {},
			appendEntry: () => {},
			sendMessage: (message: { details?: { id?: string } }, options?: { triggerTurn?: boolean }) => { sent.push({ details: message.details, triggerTurn: options?.triggerTurn }); },
			events: { on: () => () => {}, emit: (event: string, data: { requestId?: string; replyTo?: string; runId?: string }) => { emitted.push({ event, data }); } },
		};
		const ctx = { sessionManager: { getSessionId: () => sessionId, getSessionFile: () => null, getEntries: () => [] } };
		const channel = createNativeSupervisorChannel(pi as never, makeState(sessionId, ctx), { platform: "darwin", isCallerOwnedRun: (runId) => runId === ownedRun });
		try {
			channel.start();
			assert.equal(channel.hasPendingRequests(), true);
			assert.equal(sent.find((entry) => entry.details?.id === ownedRequest)?.triggerTurn, false);
			assert.equal(sent.find((entry) => entry.details?.id === plainRequest)?.triggerTurn, true);
			assert.deepEqual(emitted.filter((entry) => entry.event === SUBAGENT_SUPERVISOR_REQUEST_EVENT).map((entry) => [entry.data.requestId, entry.data.replyTo, entry.data.runId]), [[ownedRequest, ownedRequest, ownedRun]]);
			const event = emitted.find((entry) => entry.event === SUBAGENT_SUPERVISOR_REQUEST_EVENT)!.data;
			assert.throws(() => channel.reply({ runId: plainRun, replyTo: event.replyTo!, message: "No" }), /belongs to run/);
			assert.deepEqual(channel.reply({ runId: event.runId!, replyTo: event.replyTo!, message: "The first" }), { replyTo: ownedRequest, runId: ownedRun, agent: "worker" });
			const reply = JSON.parse(fs.readFileSync(path.join(resolveSupervisorChannelDir(ownedRun, "worker", 0), "replies", `${ownedRequest}.json`), "utf-8")) as { message?: string };
			assert.equal(reply.message, "The first");
			assert.throws(() => channel.reply({ runId: ownedRun, replyTo: ownedRequest, message: "Again" }), /No pending supervisor request/);
		} finally {
			channel.dispose();
			for (const channelDir of channels) fs.rmSync(channelDir, { recursive: true, force: true });
		}
	});
});

describe("resume of caller-owned runs", () => {
	it("knows a caller-owned run by its status or by its result file alone", () => {
		const root = tempDir();
		const asyncRoot = path.join(root, "runs");
		const resultsDir = path.join(root, "results");
		const sessionFile = path.join(root, "child.jsonl");
		fs.writeFileSync(sessionFile, "");
		const writeStatus = (runId: string, extra: Record<string, unknown>) => {
			fs.mkdirSync(path.join(asyncRoot, runId), { recursive: true });
			fs.writeFileSync(path.join(asyncRoot, runId, "status.json"), JSON.stringify({
				runId, mode: "single", state: "complete", startedAt: 100, endedAt: 200, lastUpdate: 200, cwd: root, sessionFile, steps: [{ agent: "worker", status: "complete" }], ...extra,
			}));
		};
		writeStatus("run-owned", { callerOwned: true });
		writeStatus("run-plain", {});
		// The run directory went with retention; only the result file is left.
		writeAsyncResultFile(resultFilePath(resultsDir, "run-kept"), {
			id: "run-kept", runId: "run-kept", agent: "worker", mode: "single", state: "complete", success: true, cwd: root, sessionId: "session-1", sessionFile, callerOwned: true,
			results: [{ agent: "worker", success: true, sessionFile }],
		});
		const resolve = (id: string) => resolveAsyncResumeTarget({ id }, { asyncDirRoot: asyncRoot, resultsDir });
		assert.equal(resolve("run-owned").callerOwned, true);
		assert.equal(resolve("run-kept").callerOwned, true);
		assert.equal(resolve("run-plain").callerOwned, undefined);
		assert.equal(callerOwnedResumeRefusal("run-owned"), "run run-owned is owned by the calling code; resume it with callerOwned: true");
	});

	it("refuses a resume without the option before anything starts, also when only the result file is left", async () => {
		const root = tempDir();
		const sessionFile = path.join(root, "child.jsonl");
		fs.writeFileSync(sessionFile, "");
		const owned = `caller-owned-${randomUUID()}`;
		const kept = `caller-owned-${randomUUID()}`;
		const running = `caller-owned-${randomUUID()}`;
		fs.mkdirSync(path.join(ASYNC_DIR, owned), { recursive: true });
		fs.mkdirSync(path.join(ASYNC_DIR, running), { recursive: true });
		temporary.push(path.join(ASYNC_DIR, owned), path.join(ASYNC_DIR, running), path.join(RESULTS_DIR, `${owned}.json`), path.join(RESULTS_DIR, `${kept}.json`));
		// A running caller-owned run is refused as owned before it is refused as running.
		fs.writeFileSync(path.join(ASYNC_DIR, running, "status.json"), JSON.stringify({
			runId: running, mode: "single", state: "running", sessionId: "session-1", startedAt: 100, lastUpdate: 150, cwd: root, sessionFile, callerOwned: true,
			steps: [{ agent: "worker", status: "running", sessionFile }],
		}));
		fs.writeFileSync(path.join(ASYNC_DIR, owned, "status.json"), JSON.stringify({
			runId: owned, mode: "single", state: "complete", sessionId: "session-1", startedAt: 100, endedAt: 200, lastUpdate: 200, cwd: root, sessionFile, callerOwned: true,
			steps: [{ agent: "worker", status: "complete", sessionFile }],
		}));
		writeAsyncResultFile(resultFilePath(RESULTS_DIR, kept), {
			id: kept, runId: kept, agent: "worker", mode: "single", state: "complete", success: true, cwd: root, sessionId: "session-1", sessionFile, callerOwned: true,
			results: [{ agent: "worker", success: true, sessionFile }],
		});
		const state = makeState("session-1");
		const executor = createSubagentExecutor({
			pi: { events: { emit() {}, on() { return () => {}; } }, getSessionName() { return "parent"; } } as never,
			state,
			config: { maxSubagentDepth: 2, control: {}, intercomBridge: {} } as never,
			asyncByDefault: false,
			tempArtifactsDir: root,
			getSubagentSessionRoot: () => root,
			expandTilde: (value) => value,
			discoverAgents: () => ({ agents: [{ name: "worker", description: "Worker", prompt: "Do work" }] as never }),
			allowMutatingManagementActions: true,
		});
		const ctx = { cwd: root, hasUI: false, sessionManager: { getSessionId: () => "session-1", getSessionFile: () => null }, modelRegistry: { getAvailable: () => [] } } as never;
		for (const id of [owned, kept, running]) {
			const result = await executor.execute("resume", { action: "resume", id, message: "Continue" }, new AbortController().signal, undefined, ctx);
			assert.equal(result.isError, true, id);
			assert.equal(result.content.map((part) => ("text" in part ? part.text : "")).join(""), callerOwnedResumeRefusal(id));
		}
		assert.equal(state.asyncJobs.size, 0, "no run was started");
	});

	it("keeps the option of a run in the summary a reloaded parent restores its jobs from", () => {
		const asyncDir = tempDir();
		const status = { runId: "run-1", mode: "single", state: "running", startedAt: 1, lastUpdate: 1, callerOwned: true, steps: [{ agent: "worker", status: "running" }] } as unknown as AsyncStatus;
		assert.equal(summarizeAsyncStatus(asyncDir, status).callerOwned, true);
		assert.equal(summarizeAsyncStatus(asyncDir, { ...status, callerOwned: undefined }).callerOwned, undefined);
	});
});

describe("other wake paths of caller-owned runs", () => {
	it("publishes a caller-owned result without a turn and without intercom delivery", async () => {
		const resultsDir = tempDir();
		const emitted: Array<{ event: string; data: { triggerTurn?: boolean } }> = [];
		const delivered: Array<{ triggerTurn?: boolean }> = [];
		const state = makeState("session-1");
		state.completionOwnerId = "owner-1";
		writeAsyncResultFile(path.join(resultsDir, "run-owned.json"), {
			id: "run-owned", runId: "run-owned", sessionId: "session-1", completionOwnerId: "owner-1", mode: "single", success: true, state: "complete", summary: "Done",
			results: [{ agent: "worker", output: "Done", success: true }], intercomTarget: "parent-target", callerOwned: true,
		});
		const watcher = createResultWatcher({ events: { on: () => () => {}, emit: (event: string, data: unknown) => { emitted.push({ event, data: data as { triggerTurn?: boolean } }); } } }, state, resultsDir, 60_000, {
			platform: "linux",
			coalesceDelayMs: 0,
			deliverIntercomResults: true,
			notifier: { deliver: async (result) => { delivered.push(result as { triggerTurn?: boolean }); return true; } },
		});
		try {
			watcher.primeExistingResults();
			await new Promise((resolve) => setTimeout(resolve, 20));
		} finally {
			watcher.stopResultWatcher();
		}
		assert.equal(emitted.some((entry) => entry.event === "subagent:result-intercom"), false, "the result goes to no intercom target");
		assert.deepEqual(emitted.filter((entry) => entry.event === SUBAGENT_ASYNC_COMPLETE_EVENT).map((entry) => entry.data.triggerTurn), [false]);
		assert.deepEqual(delivered.map((entry) => entry.triggerTurn), [false]);
	});

	it("never batches a caller-owned completion with other completions", () => {
		const events = new EventEmitter();
		const sent: Array<{ options: { triggerTurn?: boolean } }> = [];
		const pi = {
			events: { on: (event: string, handler: (data: unknown) => void) => { events.on(event, handler); return () => events.off(event, handler); }, emit: (event: string, data: unknown) => events.emit(event, data) },
			sendMessage: (_message: unknown, options: { triggerTurn?: boolean }) => { sent.push({ options }); },
		};
		const notifier = registerSubagentNotify(pi as never, { currentSessionId: "session-1", completionOwnerId: "owner-1" } as never, {
			batchConfig: { enabled: true, debounceMs: 150, maxWaitMs: 1000, stragglerDebounceMs: 75, stragglerMaxWaitMs: 400, stragglerWindowMs: 2000 },
			timers: { setTimeout: () => 0, clearTimeout: () => {} } as never,
			now: () => 0,
		});
		try {
			const base = { source: "async", sessionId: "session-1", completionOwnerId: "owner-1", agent: "worker", mode: "single", success: true, state: "complete", summary: "Done" };
			events.emit(SUBAGENT_ASYNC_COMPLETE_EVENT, { ...base, id: "run-plain" });
			assert.equal(sent.length, 0, "a plain completion waits for its batch");
			events.emit(SUBAGENT_ASYNC_COMPLETE_EVENT, { ...base, id: "run-owned", callerOwned: true });
			assert.deepEqual(sent.map((entry) => entry.options.triggerTurn), [true, false], "the waiting batch goes out first, the caller-owned record alone and without a turn");
		} finally {
			notifier.dispose();
		}
	});

	it("fires a wait subscription of the model on a caller-owned run without a turn", () => {
		const root = tempDir();
		const asyncRoot = path.join(root, "runs");
		const writeStatus = (state: string, extra: Record<string, unknown> = {}) => {
			fs.mkdirSync(path.join(asyncRoot, "run-owned"), { recursive: true });
			fs.writeFileSync(path.join(asyncRoot, "run-owned", "status.json"), JSON.stringify({
				runId: "run-owned", mode: "single", state, sessionId: "session-1", startedAt: Date.now(), lastUpdate: Date.now(), callerOwned: true, steps: [{ agent: "worker", status: state }], ...extra,
			}));
		};
		const sent: Array<boolean | undefined> = [];
		const manager = createWaitSubscriptionManager({
			events: new FakeEvents(),
			sendMessage: (_message: unknown, options?: { triggerTurn?: boolean }) => { sent.push(options?.triggerTurn); },
		} as never, makeState("session-1"), { asyncDirRoot: asyncRoot, resultsDir: path.join(root, "results"), subscriptionsDir: path.join(root, "subscriptions"), pollIntervalMs: 60_000, kill: () => true });
		try {
			writeStatus("running", { pid: 999_999 });
			manager.arm({ targetKind: "async", runId: "run-owned", requestedId: "run-owned", timeoutMs: 30_000 });
			writeStatus("complete");
			manager.reconcile();
			assert.deepEqual(sent, [false]);
		} finally {
			manager.dispose();
		}
	});

	it("fires an expired wait subscription on a caller-owned run without a turn after a reload, once the run is gone", () => {
		const root = tempDir();
		let clock = 1_000;
		const options = { asyncDirRoot: path.join(root, "runs"), resultsDir: path.join(root, "results"), subscriptionsDir: path.join(root, "subscriptions"), pollIntervalMs: 60_000, kill: () => true, now: () => clock };
		const sent: Array<boolean | undefined> = [];
		const pi = { events: new FakeEvents(), sendMessage: (_message: unknown, options?: { triggerTurn?: boolean }) => { sent.push(options?.triggerTurn); } } as never;
		const state = makeState("session-1");
		state.asyncJobs.set("run-owned", { asyncId: "run-owned", callerOwned: true } as never);
		const armed = createWaitSubscriptionManager(pi, state, options);
		armed.arm({ targetKind: "async", runId: "run-owned", requestedId: "run-owned", timeoutMs: 1_000 });
		armed.dispose();
		// The reloaded parent no longer knows the run, and its status is gone.
		const reloaded = createWaitSubscriptionManager(pi, makeState("session-1"), options);
		try {
			reloaded.restore();
			clock = 5_000;
			reloaded.reconcile();
			assert.deepEqual(sent, [false]);
		} finally {
			reloaded.dispose();
		}
	});

	it("does not resume the parent after a manual compaction for caller-owned runs", () => {
		const script = String.raw`
			import os from "node:os";
			import path from "node:path";
			import registerSubagentExtension from "./index.ts";
			const handlers = new Map();
			const events = { listeners: new Map(), on(name, handler) { this.listeners.set(name, handler); return () => this.listeners.delete(name); }, emit(name, payload) { this.listeners.get(name)?.(payload); } };
			const sent = [];
			const pi = new Proxy({
				events,
				on(name, handler) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
				registerTool() {}, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {},
				sendMessage(message, options) { sent.push({ message, options }); }, getSessionName() { return undefined; },
			}, { get(target, prop) { return prop in target ? target[prop] : () => undefined; } });
			const ctx = { cwd: process.cwd(), hasUI: true, ui: { setWidget() {}, requestRender() {}, onTerminalInput() { return () => {}; }, getEditorText() { return ""; }, notify() {}, theme: { fg(_name, text) { return text; }, bg(_name, text) { return text; }, bold(text) { return text; } } }, sessionManager: { getSessionId() { return "owned-compact-session"; }, getSessionFile() { return null; }, getEntries() { return []; } }, modelRegistry: { getAvailable() { return []; } } };
			registerSubagentExtension(pi);
			for (const handler of handlers.get("session_start")) await handler({}, ctx);
			events.emit("subagent:async-started", { id: "owned", pid: 1, sessionId: "owned-compact-session", mode: "single", agent: "worker", callerOwned: true, asyncDir: path.join(os.tmpdir(), "pi-owned-compaction-test") });
			sent.length = 0;
			for (const handler of handlers.get("session_before_compact")) await handler({ reason: "manual", signal: new AbortController().signal });
			for (const handler of handlers.get("session_compact")) await handler({ reason: "manual" });
			if (sent.some((entry) => entry.message?.customType === "subagent-compaction-resume")) throw new Error("resumed the parent for a caller-owned run");
			for (const handler of handlers.get("session_shutdown")) await handler();
		`;
		const env = { ...process.env };
		delete env.PI_SUBAGENT_CHILD;
		execFileSync(process.execPath, ["--experimental-strip-types", "--import", "./test/support/register-loader.mjs", "--input-type=module", "--eval", script], { cwd: projectRoot, env, stdio: "pipe" });
	});
});
