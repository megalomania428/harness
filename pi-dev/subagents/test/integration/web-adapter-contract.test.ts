/**
 * Contract of the PI WEB adapter against a scripted session daemon: the HTTP
 * calls it makes, the prepared child file, the companion handshake through the
 * process registry, correlation of the adapter's prompt with the turn that
 * carries it, run settlement and outcomes, refusals before launch, terminal
 * stop (also by the child's state file and when the stop cannot be recorded),
 * the orchestrator's interrupt of its foreground run, its continuation of an
 * idle child and the future
 * parented-creation capability. The scripted companion
 * claims and settles requests through the registry like the real one.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import type { Socket } from "node:net";
import fsDefault, * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { after, afterEach, describe, it, mock } from "node:test";
import { fauxAssistantMessage, registerFauxProvider, type FauxResponseFactory } from "@earendil-works/pi-ai/compat";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createSubagentExecutor, DEFAULT_ASYNC_TIMEOUT_MS } from "../../src/runs/foreground/subagent-executor.ts";
import { runSync } from "../../src/runs/foreground/execution.ts";
import type { ChildSessionLaunch } from "../../src/runs/shared/child-session.ts";
import { MISSING_STRUCTURED_OUTPUT_CALL_ERROR, createStructuredOutputRuntime } from "../../src/runs/shared/structured-output.ts";
import { createWebChildSessionFactory } from "../../src/web/child-session-factory.ts";
import { addCallerOwnedRun, endCallerOwnedLaunch, readCallerOwnedRuns } from "../../src/web/caller-completions.ts";
import { registerSubagentRpcBridge, subagentRpcReplyEvent, SUBAGENT_RPC_PROTOCOL_VERSION, SUBAGENT_RPC_REQUEST_EVENT } from "../../src/extension/rpc.ts";
import { callerOwnedResumeRefusal } from "../../src/shared/caller-owned.ts";
import { PI_WEB_PROMPT_IDLE_ONLY_CAPABILITY, PI_WEB_SESSION_FILE_CAPABILITY, PI_WEB_SESSION_HISTORY_CAPABILITY, PI_WEB_SUBSESSION_CLAIM_CAPABILITY, PI_WEB_SUBSESSION_LABEL_CAPABILITY, PI_WEB_SUBSESSION_QUIET_CAPABILITY, PI_WEB_SESSION_TARGET_CAPABILITY, createPiWebDaemonForTest, readProcessStartTime, resetPiWebDaemonDetection, type PiWebEndpoint } from "../../src/web/daemon.ts";
import { appendParentEntry, disposeWebChildSessions, webChildSessionFactoryFor, webChildStopAddresses, stopWebChildByLedger } from "../../src/web/host-integration.ts";
import { WEB_CHILD_POLICY_TYPE, allocateWebChildSessionFile, createWebChildPolicy, findWebChildPolicyEntry, readWebChildLedger, registerWebChildFork, releaseWebChildFork, takeWebFork, updateWebChildLedger, verifyWebChildPolicy, webChildContractDigest, webChildFork, webChildLedgerDir, writeWebChildLedger, type WebChildPolicy, type WebChildRequestResult } from "../../src/web/policy.ts";
import { prunedForkRecoveryPath } from "../../src/shared/pruned-fork.ts";
import { continueWebChild, runWebSlashCommand } from "../../src/web/slash.ts";
import { waitForSubagents } from "../../src/runs/background/subagent-wait.ts";
import { makeAgentConfigs } from "../support/helpers.ts";
import { claimWebChildPendingRequest, webChildInputText, publishWebChildEvent, publishWebCompanionState, webChildChannel, type WebChildTurnOutcome, type WebCompanionHandle } from "../../src/web/registry.ts";

interface Recorded {
	method: string;
	url: string;
	body: Record<string, unknown> | undefined;
}

interface ScriptedDaemon {
	requests: Recorded[];
	capabilities: string[];
	/** What the scripted companion does when the child is opened. */
	onOpen: (sessionId: string, sessionFile: string | undefined) => void;
	onPrompt: (sessionId: string, body: Record<string, unknown>) => void;
	/** Delay before the scripted daemon answers a prompt request. */
	promptDelayMs: number;
	/** Answer a prompt request with this error status instead of success. */
	promptStatus?: number;
	/** Called when a prompt request arrives, before the answer is delayed. */
	onPromptArrival?: (sessionId: string, body: Record<string, unknown>) => void;
	/** Open the accepted file before answering `POST /sessions`, as PI WEB restores the child inside that request. */
	openBeforeReply: boolean;
	/** The claims of work periods the parent recorded, with the number of requests the daemon had seen by then. */
	claims: { sessionId: string; state: string; requestsBefore: number }[];
	/** The labels the parent recorded for the new launches of its resumed children. */
	labels: { sessionId: string; label: string }[];
	/** Make the parent's record of a claim fail. */
	failClaim?: (state: string) => Error | undefined;
	/** Answer `POST /sessions` with this instead of accepting the file. */
	refuseAccept?: { status: number; body: unknown };
	/** Delay before the scripted daemon answers `POST /sessions`; the file is opened after the answer. */
	acceptDelayMs?: number;
	/** Delay before the scripted daemon answers `/abort` and `/stop` of a child. */
	cleanupDelayMs?: number;
	/** Answer the nth (from 1) `/abort` or `/stop` of a child with an error status or by cutting the connection instead of success. */
	cleanupAnswer?: (action: "abort" | "stop", attempt: number) => number | "drop" | undefined;
	/** Cut the connection of `POST /sessions` without any answer, as a daemon stuck in the child's `session_start` does for the client's timeout. */
	dropAccept?: boolean;
	emitError(sessionId: string, message: string): void;
	disconnect(sessionId: string): void;
	endpoint: PiWebEndpoint;
	onStatus?: () => void;
	onObserve?: () => void;
	streaming: Map<string, boolean>;
	terminated: Map<string, string>;
	aborts: string[];
	released: string[];
	close(): Promise<void>;
	socketPath: string;
	root: string;
}

const roots: string[] = [];
after(() => {
	for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function companion(daemon: ScriptedDaemon, sessionId: string, state: WebCompanionHandle["state"]): WebCompanionHandle {
	return {
		generation: 1,
		runId: readWebChildLedger(sessionId)?.runId,
		state,
		isIdle: () => daemon.streaming.get(sessionId) !== true,
		hasPendingMessages: () => false,
		terminate: (reason) => { daemon.terminated.set(sessionId, reason); },
		currentRequestIds: () => [],
		noteAbort: () => { daemon.aborts.push(sessionId); },
		releaseRequest: (id) => { daemon.released.push(id); },
	};
}

/** What the real companion does for a claimed request: report the claim, then the outcome. */
function claim(sessionId: string, text: unknown, queued = false): string | undefined {
	const request = typeof text === "string" ? claimWebChildPendingRequest(sessionId, text) : undefined;
	publishWebChildEvent(sessionId, { type: "input", text, source: "interactive" });
	if (request) publishWebChildEvent(sessionId, { type: "pi_subagents_turn_claimed", requestIds: [request.id], queued });
	return request?.id;
}

/** The id of the request that carries the task, as the policy of the child names it. */
function launchRequestIdOf(sessionId: string): string | undefined {
	const ledger = readWebChildLedger(sessionId);
	if (!ledger) return undefined;
	const entries = fs.readFileSync(ledger.sessionFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
	const verified = verifyWebChildPolicy(findWebChildPolicyEntry(entries, ledger.digest));
	return "policy" in verified ? verified.policy.asyncReport?.launchRequestId : undefined;
}

function settle(sessionId: string, requestId: string | undefined, outcome: WebChildTurnOutcome, error?: string, result: Partial<WebChildRequestResult> = {}): void {
	if (!requestId) return;
	// Like the companion, the request that carries the task also freezes its result.
	const launchResult = launchRequestIdOf(sessionId) === requestId && !readWebChildLedger(sessionId)?.launchResult
		? { launchResult: { requestId, outcome, ...(error ? { error } : {}), ...result } } : {};
	updateWebChildLedger(sessionId, { state: outcome === "completed" ? "settled" : outcome, lastTurn: { requestIds: [requestId], outcome, at: new Date().toISOString() }, ...launchResult });
	publishWebChildEvent(sessionId, { type: "pi_subagents_turn_settled", requestIds: [requestId], outcome, ...(error ? { error } : {}) });
}

function turn(daemon: ScriptedDaemon, sessionId: string, answer: string, editedPath?: string, editTool = "edit"): void {
	daemon.streaming.set(sessionId, true);
	publishWebChildEvent(sessionId, { type: "agent_start" });
	if (editedPath) {
		publishWebChildEvent(sessionId, { type: "tool_execution_start", toolCallId: "edit-1", toolName: editTool, args: { path: editedPath } });
		publishWebChildEvent(sessionId, { type: "tool_execution_end", toolCallId: "edit-1", toolName: editTool, result: { content: [{ type: "text", text: "edited" }] }, isError: false });
	}
	publishWebChildEvent(sessionId, { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: answer }], stopReason: "stop" } });
	daemon.streaming.set(sessionId, false);
	publishWebChildEvent(sessionId, { type: "agent_settled" });
}

function readyOnOpen(daemon: ScriptedDaemon) {
	return (sessionId: string, sessionFile: string | undefined) => {
		const entries = fs.readFileSync(sessionFile!, "utf8").trim().split("\n").map((line) => JSON.parse(line));
		const verified = verifyWebChildPolicy(findWebChildPolicyEntry(entries, readWebChildLedger(sessionId)?.digest));
		assert.ok("policy" in verified);
		publishWebCompanionState(sessionId, companion(daemon, sessionId, { kind: "ready", digest: verified.policy.digest }));
	};
}

function settleOnPrompt(daemon: ScriptedDaemon, answer: string) {
	return (sessionId: string, body: Record<string, unknown>) => {
		setImmediate(() => {
			const requestId = claim(sessionId, body.text);
			turn(daemon, sessionId, answer);
			settle(sessionId, requestId, "completed");
		});
	};
}

/** What the real companion does for a resume it accepts: the policy of the new launch goes to the session and the ledger, then the request runs. */
function reviveOnPrompt(daemon: ScriptedDaemon, answer: string, editedPath?: string, editTool?: string) {
	return (sessionId: string, body: Record<string, unknown>) => {
		setImmediate(() => {
			const revive = webChildChannel(sessionId).pending.find((request) => request.text === body.text)?.revive;
			const ledger = readWebChildLedger(sessionId);
			if (revive && ledger) {
				fs.appendFileSync(ledger.sessionFile, `${JSON.stringify({ type: "custom", customType: WEB_CHILD_POLICY_TYPE, data: revive })}\n`);
				updateWebChildLedger(sessionId, { digest: revive.digest, runId: revive.runId, runIds: [...(ledger.runIds ?? []), ledger.runId], launchResult: undefined });
			}
			const requestId = claim(sessionId, body.text);
			turn(daemon, sessionId, answer, editedPath, editTool);
			settle(sessionId, requestId, "completed");
		});
	};
}

async function startDaemon(host?: string): Promise<ScriptedDaemon> {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-web-contract-"));
	roots.push(root);
	const socketPath = path.join(root, "sessiond.sock");
	const sessionFiles = new Map<string, string>();
	const daemon: ScriptedDaemon = {
		requests: [],
		capabilities: [PI_WEB_SESSION_FILE_CAPABILITY, PI_WEB_SUBSESSION_CLAIM_CAPABILITY, PI_WEB_SESSION_HISTORY_CAPABILITY, PI_WEB_PROMPT_IDLE_ONLY_CAPABILITY, PI_WEB_SUBSESSION_LABEL_CAPABILITY, PI_WEB_SUBSESSION_QUIET_CAPABILITY, PI_WEB_SESSION_TARGET_CAPABILITY],
		onOpen: () => {},
		onPrompt: () => {},
		promptDelayMs: 0,
		openBeforeReply: false,
		claims: [],
		labels: [],
		endpoint: { kind: "socket", socketPath },
		disconnect: (id) => { for (const socket of sockets.get(id) ?? []) socket.destroy(); },
		emitError: (id, message) => {
			const payload = Buffer.from(JSON.stringify({ type: "session.error", message }));
			assert.ok(payload.length < 126);
			for (const socket of sockets.get(id) ?? []) socket.write(Buffer.concat([Buffer.from([0x81, payload.length]), payload]));
		},
		streaming: new Map(),
		terminated: new Map(),
		aborts: [],
		released: [],
		socketPath,
		root,
		close: () => new Promise((resolve) => server.close(() => resolve())),
	};
	const sockets = new Map<string, Set<Socket>>();
	const server = http.createServer((request, response) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => {
			const text = Buffer.concat(chunks).toString("utf8");
			const body = text ? JSON.parse(text) as Record<string, unknown> : undefined;
			const url = request.url ?? "";
			daemon.requests.push({ method: request.method ?? "", url, body });
			const reply = (status: number, value: unknown) => {
				response.statusCode = status;
				response.setHeader("content-type", "application/json");
				response.end(JSON.stringify(value));
			};
			if (url === "/health") return reply(200, { ok: true, version: { runtimeVersion: "1.202609.0-p021", piVersion: "0.85.1" } });
			if (url === "/runtime") return reply(200, { capabilities: daemon.capabilities });
			if (url === "/sessions" && request.method === "POST") {
				const file = String(body?.sessionFile);
				const id = /_([0-9a-f-]{36})\.jsonl$/.exec(file)?.[1] ?? "";
				if (daemon.dropAccept) return request.socket.destroy();
				if (daemon.refuseAccept) return reply(daemon.refuseAccept.status, daemon.refuseAccept.body);
				sessionFiles.set(id, file);
				if (daemon.acceptDelayMs) {
					setTimeout(() => {
						reply(200, { id, path: file });
						setImmediate(() => daemon.onOpen(id, file));
					}, daemon.acceptDelayMs);
					return;
				}
				if (daemon.openBeforeReply) {
					daemon.onOpen(id, file);
					return reply(200, { id, path: file });
				}
				reply(200, { id, path: file });
				// PI WEB opens the accepted file at once and its companion restores the contract.
				setImmediate(() => daemon.onOpen(id, file));
				return;
			}
			const match = /^\/sessions\/([^/]+)\/([a-z]+)(\?.*)?$/.exec(url);
			if (!match) return reply(404, { error: "Not found" });
			const sessionId = decodeURIComponent(match[1]!);
			const action = match[2]!;
			if (action === "status") {
				// The real route scopes every per-session read by `cwd`.
				if (!/[?&]cwd=[^&]+/.test(match[3] ?? "")) return reply(400, { error: "cwd query parameter is required" });
				daemon.onStatus?.();
				reply(200, { sessionId, isStreaming: daemon.streaming.get(sessionId) === true, isCompacting: false, pendingMessageCount: 0 });
				const file = sessionFiles.get(sessionId) ?? fs.readdirSync(root).map((name) => path.join(root, name)).find((name) => name.endsWith(`_${sessionId}.jsonl`));
				setImmediate(() => daemon.onOpen(sessionId, file));
				return;
			}
			if (action === "prompt") {
				daemon.onPromptArrival?.(sessionId, body ?? {});
				setTimeout(() => {
					if (daemon.promptStatus) reply(daemon.promptStatus, { error: "prompt refused by PI WEB" });
					else reply(200, { accepted: true });
					daemon.onPrompt(sessionId, body ?? {});
				}, daemon.promptDelayMs);
				return;
			}
			if (action === "abort" || action === "stop") {
				const attempt = daemon.requests.filter((entry) => entry.url === url).length;
				const answer = daemon.cleanupAnswer?.(action as "abort" | "stop", attempt);
				if (answer === "drop") return request.socket.destroy();
				setTimeout(() => answer ? reply(answer, { error: `${action} refused by PI WEB` }) : reply(200, action === "abort" ? { aborted: true } : { stopped: true }), daemon.cleanupDelayMs ?? 0);
				return;
			}
			return reply(404, { error: "Not found" });
		});
	});
	server.on("upgrade", (request, socket) => {
		daemon.onObserve?.();
		const id = decodeURIComponent(request.url!.split("/")[2]!);
		const accept = createHash("sha1").update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
		socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
		const set = sockets.get(id) ?? new Set<Socket>();
		sockets.set(id, set);
		set.add(socket);
		socket.on("data", () => socket.end());
		socket.on("close", () => set.delete(socket));
	});
	await new Promise<void>((resolve) => {
		if (host) server.listen(0, host, resolve);
		else server.listen(socketPath, resolve);
	});
	if (host) daemon.endpoint = { kind: "tcp", host, port: (server.address() as { port: number }).port };
	return daemon;
}

function parentFile(daemon: ScriptedDaemon): string {
	const file = path.join(daemon.root, "2026-11-08T00-00-00-000Z_parent.jsonl");
	if (!fs.existsSync(file)) fs.writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id: "parent", timestamp: "2026-11-08T00:00:00.000Z", cwd: daemon.root })}\n`);
	return file;
}

/** The cleanup of a launch ended by the run limit goes on after the call returned. */
async function requestSent(daemon: ScriptedDaemon, url: string): Promise<boolean> {
	for (let attempt = 0; attempt < 100 && !daemon.requests.some((entry) => entry.url === url); attempt++) await new Promise((resolve) => setTimeout(resolve, 10));
	return daemon.requests.some((entry) => entry.url === url);
}

function launch(daemon: ScriptedDaemon, overrides: Partial<ChildSessionLaunch> = {}): ChildSessionLaunch {
	return {
		cwd: daemon.root,
		storage: { kind: "file", sessionFile: allocateWebChildSessionFile(daemon.root).sessionFile },
		model: "faux/worker",
		tools: ["read"],
		extensionPaths: [],
		ambientExtensions: false,
		hooks: [],
		noSkills: true,
		noContextFiles: true,
		systemPrompt: "<active_agent name=\"worker\"/>\n\nYou are the worker.",
		runtime: { runId: "run-1", agent: "worker", childIndex: 0, sessionName: "worker: task", depth: 1, fanoutChild: false, fast: false, waitTool: { enabled: false, defaultTimeoutMs: 1000 } } as ChildSessionLaunch["runtime"],
		...overrides,
	};
}

function factoryFor(daemon: ScriptedDaemon) {
	const factory = createWebChildSessionFactory({
		daemon: createPiWebDaemonForTest(daemon.root, daemon.endpoint),
		parentSessionFile: parentFile(daemon),
		parentSessionId: "parent",
		parentCwd: daemon.root,
		timeouts: { openMs: 1000, abortMs: 1000 },
		claim: (sessionId, state) => {
			const failure = daemon.failClaim?.(state);
			if (failure) throw failure;
			daemon.claims.push({ sessionId, state, requestsBefore: daemon.requests.length });
		},
		label: (sessionId, label) => { daemon.labels.push({ sessionId, label }); },
	});
	// A child whose call waits for its result: its first prompt carries the task.
	return { ...factory, create: (input: ChildSessionLaunch) => factory.startAwaited(input, { report: {} }) };
}

/** Run `body` as if this process were the daemon serving `daemon`, as the parent's hosted commands see it. */
async function asDaemonProcess(daemon: ScriptedDaemon, body: () => Promise<void>): Promise<void> {
	const keys = ["PI_WEB_SESSION", "PI_WEB_DATA_DIR", "PI_WEB_SESSIOND_SOCKET", "PI_WEB_SESSIOND_PORT"] as const;
	const savedEnv = keys.map((key) => [key, process.env[key]] as const);
	const startTime = readProcessStartTime(process.pid);
	fs.writeFileSync(path.join(daemon.root, "sessiond-owner.json"), JSON.stringify({ pid: process.pid, startedAt: "test", ...(startTime ? { processStartTime: startTime } : {}), endpoint: daemon.socketPath }));
	process.env.PI_WEB_SESSION = "1";
	process.env.PI_WEB_DATA_DIR = daemon.root;
	delete process.env.PI_WEB_SESSIOND_SOCKET;
	delete process.env.PI_WEB_SESSIOND_PORT;
	resetPiWebDaemonDetection();
	try {
		await body();
	} finally {
		for (const [key, value] of savedEnv) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		resetPiWebDaemonDetection();
	}
}

/** Run `body` with an agent directory of its own: the tests of this file otherwise share one ledger directory. */
async function withOwnAgentDir(body: () => Promise<void>): Promise<void> {
	const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-own-agent-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	try {
		await body();
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		fs.rmSync(agentDir, { recursive: true, force: true });
	}
}

let openDaemons: ScriptedDaemon[] = [];
afterEach(async () => {
	await Promise.all(openDaemons.map((daemon) => daemon.close()));
	openDaemons = [];
});
async function daemonForTest(host?: string): Promise<ScriptedDaemon> {
	const daemon = await startDaemon(host);
	openDaemons.push(daemon);
	return daemon;
}

function managementExecutor(daemon: ScriptedDaemon, remembered = false, running = false) {
	const state = {
		baseCwd: daemon.root, currentSessionId: parentFile(daemon), asyncJobs: new Map(),
		foregroundRuns: new Map(remembered ? [["run-1", { runId: "run-1", sessionId: parentFile(daemon), status: running ? "running" : "completed" }]] : []),
		foregroundControls: new Map(running ? [["run-1", { runId: "run-1", sessionId: parentFile(daemon), mode: "single" }]] : []), lastForegroundControlId: null,
		pendingForegroundControlNotices: new Map(), cleanupTimers: new Map(),
		lastUiContext: null, poller: null, completionSeen: new Map(), watcher: null,
		watcherRestartTimer: null, resultFileCoalescer: { schedule: () => false, clear() {} },
	};
	return createSubagentExecutor({
		pi: { events: { emit() {}, on() { return () => {}; } }, getSessionName: () => "parent" } as never,
		state: state as never, config: { maxSubagentDepth: 2, control: {}, intercomBridge: {} } as never,
		asyncByDefault: false, tempArtifactsDir: daemon.root,
		getSubagentSessionRoot: () => daemon.root, expandTilde: (value) => value,
		discoverAgents: () => ({ agents: [] }),
	});
}
/** The executor of a parent that launches the agent `worker`, asynchronously unless a call says otherwise. */
function launchingExecutor(daemon: ScriptedDaemon, options: { agents?: ReturnType<typeof makeAgentConfigs>; config?: Record<string, unknown> } = {}) {
	const state = {
		baseCwd: daemon.root, currentSessionId: parentFile(daemon), asyncJobs: new Map(), foregroundRuns: new Map(), foregroundControls: new Map(),
		lastForegroundControlId: null, pendingForegroundControlNotices: new Map(), cleanupTimers: new Map(),
		lastUiContext: null, poller: null, completionSeen: new Map(), watcher: null,
		watcherRestartTimer: null, resultFileCoalescer: { schedule: () => false, clear() {} },
	};
	return createSubagentExecutor({
		pi: {
			events: { emit() {}, on() { return () => {}; } }, getSessionName: () => "parent",
			appendEntry: (customType: string, data: { sessionId: string; state: string; label: string }) => {
				if (customType === "pi-web.subsession.claim") daemon.claims.push({ sessionId: data.sessionId, state: data.state, requestsBefore: daemon.requests.length });
				if (customType === "pi-web.subsession.label") daemon.labels.push({ sessionId: data.sessionId, label: data.label });
			},
		} as never,
		state: state as never, config: { maxSubagentDepth: 2, control: {}, intercomBridge: {}, ...options.config } as never,
		asyncByDefault: true, tempArtifactsDir: daemon.root,
		getSubagentSessionRoot: () => daemon.root, expandTilde: (value) => value,
		discoverAgents: () => ({ agents: options.agents ?? makeAgentConfigs(["worker"]) }),
	});
}
/** The policy of the n-th session file PI WEB was asked to accept. */
function acceptedPolicy(daemon: ScriptedDaemon, index: number) {
	const accepted = daemon.requests.filter((entry) => entry.url === "/sessions")[index];
	const entries = fs.readFileSync(String(accepted?.body?.sessionFile), "utf8").trim().split("\n").map((line) => JSON.parse(line));
	const verified = verifyWebChildPolicy(findWebChildPolicyEntry(entries));
	assert.ok("policy" in verified);
	return verified.policy;
}
function managementContext(daemon: ScriptedDaemon): ExtensionContext {
	return { cwd: daemon.root, hasUI: false, ui: {},
		sessionManager: { getSessionFile: () => parentFile(daemon), getSessionId: () => "parent", getEntries: () => [] },
		modelRegistry: { getAvailable: () => [] },
	} as unknown as ExtensionContext;
}

describe("PI WEB adapter contract", () => {
	for (const reference of ["session", "prefix", "run"]) {
		for (const failure of ["none", "write", "unreadable", "damaged"]) {
			it(`tool stop after reload by ${reference}, ledger=${failure}`, async () => {
				const daemon = await daemonForTest();
				daemon.onOpen = readyOnOpen(daemon);
				const child = await factoryFor(daemon).create(launch(daemon));
				await child.dispose();
				daemon.streaming.set(child.sessionId, true);
				const ledgerFile = path.join(webChildLedgerDir(), `${child.sessionId}.json`);
				const read = fsDefault.readFileSync;
				const rename = fsDefault.renameSync;
				if (failure === "damaged") fs.writeFileSync(ledgerFile, "{broken");
				if (failure === "unreadable") fsDefault.readFileSync = ((file, ...args) => {
					if (String(file) === ledgerFile) throw new Error("EACCES ledger");
					return (read as Function)(file, ...args);
				}) as typeof read;
				if (failure === "write") fsDefault.renameSync = ((from, to) => {
					if (String(to) === ledgerFile) throw new Error("EIO ledger");
					return rename(from, to);
				}) as typeof rename;
				syncBuiltinESMExports();
				try {
					await asDaemonProcess(daemon, async () => {
						const id = reference === "session" ? child.sessionId : reference === "prefix" ? child.sessionId.slice(0, 12) : "run-1";
						const result = await managementExecutor(daemon).execute("stop", { action: "stop", id }, undefined, undefined, managementContext(daemon));
						assert.equal(Boolean(result.isError), failure !== "none");
						assert.ok(daemon.terminated.has(child.sessionId), "the running companion is locked");
						assert.ok(daemon.requests.some((entry) => entry.url === `/sessions/${child.sessionId}/stop`));
						assert.ok(fs.existsSync(child.sessionFile!));
						if (failure !== "none") assert.match(String(result.content[0]?.text), /runtime was stopped, but.*could not be recorded/);
						else assert.ok(readWebChildLedger(child.sessionId)?.terminated);
					});
				} finally { fsDefault.readFileSync = read; fsDefault.renameSync = rename; syncBuiltinESMExports(); publishWebCompanionState(child.sessionId, undefined); }
			});
		}
	}
	for (const failure of ["damaged", "unreadable"]) {
		it(`tool stop by unknown run id reports ${failure} ledger without a companion`, async () => {
			const daemon = await daemonForTest();
			daemon.onOpen = readyOnOpen(daemon);
			const child = await factoryFor(daemon).create(launch(daemon));
			await child.dispose();
			publishWebCompanionState(child.sessionId, undefined);
			const file = path.join(webChildLedgerDir(), `${child.sessionId}.json`);
			const read = fsDefault.readFileSync;
			if (failure === "damaged") fs.writeFileSync(file, "{broken");
			else fsDefault.readFileSync = ((target, ...args) => {
				if (String(target) === file) throw new Error("EACCES ledger read denied");
				return (read as Function)(target, ...args);
			}) as typeof read;
			syncBuiltinESMExports();
			try {
				await asDaemonProcess(daemon, async () => {
					const executor = managementExecutor(daemon);
					const result = await executor.execute("stop", { action: "stop", id: "run-1" }, undefined, undefined, managementContext(daemon));
					assert.equal(result.isError, true);
					assert.match(String(result.content[0]?.text), /Cannot resolve PI WEB child run id.*session id or unique session id prefix/);
					assert.match(String(result.content[0]?.text), failure === "damaged" ? /not valid JSON/ : /EACCES/);
					assert.ok(!daemon.requests.some((entry) => entry.url.endsWith("/stop")));
					for (const id of [child.sessionId, child.sessionId.slice(0, 12)]) {
						const stopped = await executor.execute("stop", { action: "stop", id }, undefined, undefined, managementContext(daemon));
						assert.equal(stopped.isError, true);
						assert.match(String(stopped.content[0]?.text), /runtime was stopped, but.*could not be recorded/);
						assert.ok(daemon.requests.some((entry) => entry.url === `/sessions/${child.sessionId}/stop`));
					}
				});
			} finally { fsDefault.readFileSync = read; syncBuiltinESMExports(); }
		});
	}
	for (const code of ["EACCES", "EIO"]) {
		for (const deniedListing of [false, true]) {
			it(`parent cleanup leaves children known only by ledger or header running: ${code}, listing denied=${deniedListing}`, async () => {
				const daemon = await daemonForTest();
				daemon.onOpen = readyOnOpen(daemon);
				const child = await factoryFor(daemon).create(launch(daemon));
				await child.dispose();
				publishWebCompanionState(child.sessionId, undefined);
				const readdir = fsDefault.readdirSync;
				const ledgerDir = webChildLedgerDir();
				fsDefault.readdirSync = ((target, ...args) => {
					if (deniedListing && (String(target) === ledgerDir || String(target) === daemon.root)) throw Object.assign(new Error(`${code} list denied`), { code });
					return (readdir as Function)(target, ...args);
				}) as typeof readdir;
				syncBuiltinESMExports();
				try {
					await asDaemonProcess(daemon, async () => {
						const ctx = managementContext(daemon);
						const notices: string[] = [];
						ctx.ui.notify = (text) => { notices.push(text); };
						for (const reason of ["reload", "close"]) {
							const start = daemon.requests.length;
							await disposeWebChildSessions({}, ctx);
							assert.deepEqual(daemon.requests.slice(start), [], `${reason}: no child is aborted or stopped`);
							assert.ok(fs.existsSync(child.sessionFile!));
						}
						assert.deepEqual(notices, []);
					});
				} finally { fsDefault.readdirSync = readdir; syncBuiltinESMExports(); }
			});
		}
	}
	it("tool steer waits for child preparation concurrent with the foreground launch", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		daemon.onPrompt = (id, body) => setImmediate(() => { claim(id, body.text, true); });
		await asDaemonProcess(daemon, async () => {
			const preparing = new Promise<Awaited<ReturnType<ReturnType<typeof factoryFor>["create"]>>>((resolve, reject) => {
				setTimeout(() => {
					void factoryFor(daemon).create(launch(daemon)).then((child) => {
						daemon.streaming.set(child.sessionId, true);
						resolve(child);
					}, reject);
				}, 50);
			});
			const readdir = fsDefault.readdirSync;
			let ledgerScans = 0;
			fsDefault.readdirSync = ((directory: fs.PathLike, ...args: unknown[]) => {
				if (String(directory) === webChildLedgerDir()) ledgerScans++;
				return Reflect.apply(readdir, fsDefault, [directory, ...args]);
			}) as typeof readdir;
			syncBuiltinESMExports();
			let result;
			try {
				result = await managementExecutor(daemon, true, true).execute("steer", { action: "steer", id: "run-1", message: "same message steer" }, undefined, undefined, managementContext(daemon));
			} finally {
				fsDefault.readdirSync = readdir;
				syncBuiltinESMExports();
			}
			const child = await preparing;
			assert.ok(ledgerScans <= 1, `preparation did not rescan all ledgers: ${ledgerScans}`);
			assert.ok(!result.isError, String(result.content[0]?.text));
			assert.match(String(result.content[0]?.text), /Queued steer/);
			await child.dispose();
			publishWebCompanionState(child.sessionId, undefined);
		});
	});
	for (const reference of ["run", "session", "prefix"]) {
		for (const race of [false, true]) {
			it(`tool steer accepts running foreground child by ${reference}, idle race=${race}`, async () => {
				const daemon = await daemonForTest();
				daemon.onOpen = readyOnOpen(daemon);
				const child = await factoryFor(daemon).create(launch(daemon));
				let accepted = false;
				daemon.streaming.set(child.sessionId, true);
				daemon.onPrompt = (id, body) => {
					if (race) daemon.streaming.set(id, false);
					assert.equal(body.streamingBehavior, "steer");
					setImmediate(() => { claim(id, body.text, !race); accepted = true; });
				};
				await asDaemonProcess(daemon, async () => {
					const id = reference === "run" ? "run-1" : reference === "session" ? child.sessionId : child.sessionId.slice(0, 12);
					const result = await managementExecutor(daemon, true, true).execute("steer", { action: "steer", id, message: "change course", steeringRecovery: false }, undefined, undefined, managementContext(daemon));
					assert.ok(!result.isError, String(result.content[0]?.text));
					assert.ok(accepted);
					assert.match(String(result.content[0]?.text), /Queued steer/);
				});
				await child.dispose();
				publishWebCompanionState(child.sessionId, undefined);
			});
		}
	}
	it("shutdown and reload leave continued and asynchronous children of an earlier owner running", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		daemon.onPrompt = settleOnPrompt(daemon, "continued");
		const child = await factoryFor(daemon).create(launch(daemon));
		await child.dispose();
		await asDaemonProcess(daemon, async () => {
			for (const reason of ["close", "reload"]) {
				await continueWebChild(managementContext(daemon), child.sessionId, reason);
				daemon.streaming.set(child.sessionId, true);
				const before = daemon.requests.length;
				await disposeWebChildSessions({}, managementContext(daemon));
				assert.deepEqual(daemon.requests.slice(before), [], "the continued child is neither aborted nor stopped");
				assert.ok(fs.existsSync(child.sessionFile!));
				daemon.streaming.set(child.sessionId, false);
			}
		});
		publishWebCompanionState(child.sessionId, undefined);
	});
	it("tool steer continues a completed foreground run by run id and rejects ambiguous children", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		const child = await factoryFor(daemon).create(launch(daemon));
		await child.dispose();
		// The record of an untracked child of release p002, whose parent waits for the continuation.
		updateWebChildLedger(child.sessionId, { mode: "sync" });
		daemon.onPrompt = (id, body) => setImmediate(() => {
			const requestId = claim(id, body.text);
			fs.appendFileSync(child.sessionFile!, `${JSON.stringify({ type: "message", message: { role: "assistant", content: "new turn answer" } })}\n`);
			turn(daemon, id, "new turn answer"); settle(id, requestId, "completed");
		});
		await asDaemonProcess(daemon, async () => {
			const executor = managementExecutor(daemon, true);
			const result = await executor.execute("steer", { action: "steer", id: "run-1", message: "new turn" }, undefined, undefined, managementContext(daemon));
			assert.ok(!result.isError);
			assert.match(String(result.content[0]?.text), /new turn answer/);
			const second = await factoryFor(daemon).create(launch(daemon));
			await second.dispose();
			updateWebChildLedger(second.sessionId, { mode: "sync" });
			const ambiguous = await executor.execute("steer", { action: "steer", id: "run-1", message: "ambiguous" }, undefined, undefined, managementContext(daemon));
			assert.equal(ambiguous.isError, true);
			assert.match(String(ambiguous.content[0]?.text), /matches several children/);
			assert.ok(String(ambiguous.content[0]?.text).includes(child.sessionId));
			assert.ok(String(ambiguous.content[0]?.text).includes(second.sessionId));
			publishWebCompanionState(second.sessionId, undefined);
		});
		publishWebCompanionState(child.sessionId, undefined);
	});
	it("prepares the child under the parent, opens it, runs one turn and leaves the runtime to PI WEB", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		daemon.onPrompt = settleOnPrompt(daemon, "child done");
		const factory = factoryFor(daemon);
		const child = await factory.create(launch(daemon));
		const events: string[] = [];
		child.subscribe((event) => events.push(event.type));
		const header = JSON.parse(fs.readFileSync(child.sessionFile!, "utf8").split("\n")[0]!);
		assert.equal(header.parentSession, parentFile(daemon));
		assert.equal(header.cwd, daemon.root);
		assert.equal(header.id, child.sessionId);
		await child.prompt("Task: do it");
		assert.deepEqual(events, ["agent_start", "message_end", "agent_settled"]);
		assert.equal(child.messages.length, 1);
		assert.equal(readWebChildLedger(child.sessionId)?.state, "settled");
		assert.deepEqual(webChildChannel(child.sessionId).pending, []);
		await child.dispose();
		const actions = daemon.requests.map((request) => `${request.method} ${request.url.split("?")[0]}`);
		assert.deepEqual(actions, ["GET /health", "GET /runtime", "POST /sessions", `POST /sessions/${child.sessionId}/prompt`]);
		assert.deepEqual(daemon.requests[2]!.body, { cwd: daemon.root, sessionFile: child.sessionFile, tracked: true, label: "worker, pi-subagents run run-1" }, "every child is accepted as a tracked, labelled child");
		assert.deepEqual(daemon.claims.map((entry) => [entry.sessionId, entry.state, entry.requestsBefore]), [[child.sessionId, "awaiting", 2]], "the work period is claimed before PI WEB accepts the file");
		assert.equal(daemon.requests[3]!.body.cwd, daemon.root);
		assert.equal(webChildInputText(String(daemon.requests[3]!.body.text)), "Task: do it");
		publishWebCompanionState(child.sessionId, undefined);
	});

	it("refuses to prompt a child whose companion did not restore the contract and closes it", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = (sessionId) => publishWebCompanionState(sessionId, companion(daemon, sessionId, { kind: "failed", reason: "model faux/worker is not available" }));
		const factory = factoryFor(daemon);
		const request = launch(daemon);
		await assert.rejects(factory.create(request), /refused to start: model faux\/worker is not available/);
		const sessionId = path.basename((request.storage as { sessionFile: string }).sessionFile).split("_")[1]!.replace(/\.jsonl$/, "");
		assert.ok(daemon.requests.some((entry) => entry.url === `/sessions/${sessionId}/stop`));
		assert.ok(!daemon.requests.some((entry) => entry.url.endsWith("/prompt")));
		assert.equal(readWebChildLedger(sessionId)?.state, "failed");
		publishWebCompanionState(sessionId, undefined);
	});

	it("fails the launch when no companion answers", async () => {
		const daemon = await daemonForTest();
		await assert.rejects(factoryFor(daemon).create(launch(daemon)), /companion did not confirm/);
	});

	it("waits for a definite shutdown after uncorrelated errors, including undelivered input", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		const child = await factoryFor(daemon).create(launch(daemon));
		for (const reason of ["No model selected", "No API key for fixture", "preflight exception"]) {
			daemon.onPrompt = (sessionId, body) => setImmediate(() => {
				claim(sessionId, body.text);
				daemon.emitError(sessionId, reason);
				setTimeout(() => publishWebChildEvent(sessionId, { type: "session_shutdown", reason: "explicit close" }), 100);
			});
			await assert.rejects(child.prompt(`Task: ${reason}`), /runtime closed \(explicit close\)/);
			assert.equal(readWebChildLedger(child.sessionId)?.state, "failed");
		}
		daemon.onPrompt = (id) => {
			setTimeout(() => publishWebChildEvent(id, { type: "session_shutdown", reason: "undelivered input closed" }), 350);
		};
		await assert.rejects(child.prompt("Task: y"), /runtime closed \(undelivered input closed\)/);
		assert.deepEqual(webChildChannel(child.sessionId).pending, []);
		publishWebCompanionState(child.sessionId, undefined);
	});

	it("ignores a browser turn that starts before the adapter's request and settles only its own turn", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		daemon.onPrompt = (sessionId, body) => setImmediate(() => {
			// The browser's prompt wins the race: its turn runs first, the adapter's
			// request then gets its own turn.
			claim(sessionId, "browser text");
			turn(daemon, sessionId, "browser answer");
			const requestId = claim(sessionId, body.text);
			turn(daemon, sessionId, "child answer");
			settle(sessionId, requestId, "completed");
		});
		const child = await factoryFor(daemon).create(launch(daemon));
		await child.prompt("Task: mine");
		assert.deepEqual(child.messages.map((message) => JSON.stringify(message.content)), [JSON.stringify([{ type: "text", text: "child answer" }])]);
		publishWebCompanionState(child.sessionId, undefined);
	});

	it("reports the outcome of the claimed turn: aborted resolves, failed rejects", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		let outcome: WebChildTurnOutcome = "aborted";
		daemon.onPrompt = (sessionId, body) => setImmediate(() => {
			const requestId = claim(sessionId, body.text);
			turn(daemon, sessionId, "partial");
			settle(sessionId, requestId, outcome, outcome === "failed" ? "another prompt reached the child at the same moment" : undefined);
		});
		const child = await factoryFor(daemon).create(launch(daemon));
		await child.prompt("Task: aborted");
		assert.equal(readWebChildLedger(child.sessionId)?.lastTurn?.outcome, "aborted");
		outcome = "failed";
		await assert.rejects(child.prompt("Task: raced"), /another prompt reached the child/);
		publishWebCompanionState(child.sessionId, undefined);
	});

	it("a stop while the prompt is still being posted rejects the run without an unhandled rejection", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		daemon.promptDelayMs = 300;
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
		process.on("unhandledRejection", onUnhandled);
		try {
			const child = await factoryFor(daemon).create(launch(daemon));
			const running = child.prompt("Task: slow");
			await new Promise((resolve) => setTimeout(resolve, 50));
			await (child as unknown as { stop(reason: string): Promise<void> }).stop("user request");
			await assert.rejects(running, /stopped/);
			await new Promise((resolve) => setTimeout(resolve, 400));
			assert.deepEqual(unhandled, []);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	it("steers only a running turn and aborts through PI WEB", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		const child = await factoryFor(daemon).create(launch(daemon));
		await assert.rejects(child.steer("change course"), /not running a turn/);
		daemon.streaming.set(child.sessionId, true);
		daemon.onPrompt = (id, body) => { claim(id, body.text, true); };
		await child.steer("change course");
		await child.followUp("then this");
		await child.abort();
		assert.deepEqual(daemon.aborts, [child.sessionId]);
		const posts = daemon.requests.filter((request) => request.method === "POST").map((request) => request.body);
		assert.deepEqual(posts.map((body) => body?.text ? { ...body, text: webChildInputText(String(body.text)) } : body), [
			{ cwd: daemon.root, sessionFile: child.sessionFile, tracked: true, label: "worker, pi-subagents run run-1" },
			{ cwd: daemon.root, text: "change course", streamingBehavior: "steer" },
			{ cwd: daemon.root, text: "then this", streamingBehavior: "followUp" },
			{ cwd: daemon.root },
		]);
		// A locked child would answer the message itself while the POST succeeds.
		publishWebCompanionState(child.sessionId, companion(daemon, child.sessionId, { kind: "failed", reason: "state file lost" }));
		await assert.rejects(child.steer("still there?"), /locked: state file lost/);
		await assert.rejects(child.followUp("still there?"), /locked: state file lost/);
		assert.equal(daemon.requests.filter((request) => request.method === "POST").length, posts.length);
		publishWebCompanionState(child.sessionId, undefined);
	});

	it("terminal stop tombstones the child, locks its companion and closes the runtime", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		const child = await factoryFor(daemon).create(launch(daemon));
		await (child as unknown as { stop(reason: string): Promise<void> }).stop("user request");
		assert.equal(daemon.terminated.get(child.sessionId), "user request");
		const ledger = readWebChildLedger(child.sessionId);
		assert.equal(ledger?.state, "stopped");
		assert.equal(ledger?.terminated?.reason, "user request");
		const tail = daemon.requests.slice(-2).map((request) => request.url);
		assert.deepEqual(tail, [`/sessions/${child.sessionId}/abort`, `/sessions/${child.sessionId}/stop`]);
		await assert.rejects(child.prompt("Task: again"), /stopped/);
	});

	it("a stop it cannot record still locks and closes the child, reports it and records it when stopped again", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		const child = await factoryFor(daemon).create(launch(daemon));
		const stop = (reason: string) => (child as unknown as { stop(reason: string): Promise<void> }).stop(reason);
		const ledgerFile = path.join(webChildLedgerDir(), `${child.sessionId}.json`);
		const saved = fs.readFileSync(ledgerFile, "utf8");
		fs.rmSync(ledgerFile);
		await assert.rejects(stop("user request"), /runtime was stopped, but the stop could not be recorded/);
		assert.equal(daemon.terminated.get(child.sessionId), "user request");
		assert.deepEqual(daemon.requests.slice(-2).map((request) => request.url), [`/sessions/${child.sessionId}/abort`, `/sessions/${child.sessionId}/stop`]);
		await assert.rejects(child.prompt("Task: again"), /stopped/);
		fs.writeFileSync(ledgerFile, saved);
		await stop("again");
		assert.equal(readWebChildLedger(child.sessionId)?.terminated?.reason, "user request");
	});

	it("a stop by the child's state file locks a child still open in the daemon before closing it", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		const child = await factoryFor(daemon).create(launch(daemon));
		// The parent reloaded: nobody observes the child, its runtime is still open.
		await child.dispose();
		const ledger = readWebChildLedger(child.sessionId)!;
		await asDaemonProcess(daemon, async () => {
			await stopWebChildByLedger(ledger, "after reload");
			assert.equal(daemon.terminated.get(child.sessionId), "after reload");
			assert.equal(readWebChildLedger(child.sessionId)?.terminated?.reason, "after reload");
			assert.deepEqual(daemon.requests.slice(-2).map((request) => request.url), [`/sessions/${child.sessionId}/abort`, `/sessions/${child.sessionId}/stop`]);
			fs.rmSync(path.join(webChildLedgerDir(), `${child.sessionId}.json`));
			await assert.rejects(stopWebChildByLedger(ledger, "unrecorded"), /runtime was stopped, but the stop could not be recorded/);
			assert.equal(daemon.requests.at(-1)?.url, `/sessions/${child.sessionId}/stop`);
		});
		publishWebCompanionState(child.sessionId, undefined);
	});

	it("interrupts the orchestrator's foreground run through PI WEB and keeps the child usable", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		let childId: string | undefined;
		let requestId: string | undefined;
		// The child takes the task and keeps working until it is aborted.
		daemon.onPrompt = (sessionId, body) => {
			setImmediate(() => {
				requestId = claim(sessionId, body.text);
				daemon.streaming.set(sessionId, true);
				publishWebChildEvent(sessionId, { type: "agent_start" });
				childId = sessionId;
			});
		};
		const until = async (what: string, ready: () => boolean) => {
			const deadline = Date.now() + 5000;
			while (!ready()) {
				if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
		};
		// What `subagent({ action: "interrupt" })` triggers: the interrupt signal of the foreground run.
		const interrupt = new AbortController();
		const run = runSync(daemon.root, makeAgentConfigs(["worker"]), "worker", "Task: keep working", {
			runId: "interrupt-web",
			waitToolEnabled: false,
			sessionFile: allocateWebChildSessionFile(daemon.root).sessionFile,
			childSessionFactory: factoryFor(daemon),
			interruptSignal: interrupt.signal,
		});
		await until("the child to start the task", () => childId !== undefined);
		interrupt.abort();
		await until("PI WEB to be asked to abort the child", () => daemon.requests.some((request) => request.url === `/sessions/${childId}/abort`));
		daemon.streaming.set(childId!, false);
		publishWebChildEvent(childId!, { type: "message_end", message: { role: "assistant", content: [], stopReason: "aborted" } });
		publishWebChildEvent(childId!, { type: "agent_settled" });
		settle(childId!, requestId, "aborted");
		const result = await run;
		assert.equal(result.interrupted, true);
		assert.ok(daemon.aborts.includes(childId!), "the companion learns that the turn was aborted");
		assert.ok(!daemon.requests.some((request) => request.url === `/sessions/${childId}/stop`), "an interrupt is not a terminal stop");
		assert.equal(readWebChildLedger(childId!)?.terminated, undefined);
		assert.equal(readWebChildLedger(childId!)?.lastTurn?.outcome, "aborted");
		publishWebCompanionState(childId!, undefined);
	});

	it("continues an idle child of the parent with a new turn in its own session and returns that turn's answer", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		daemon.onPrompt = settleOnPrompt(daemon, "first answer");
		const child = await factoryFor(daemon).create(launch(daemon));
		await child.prompt("Task: first");
		// The orchestrator's run is over; only the saved child session remains. The record is
		// that of an untracked child of release p002, whose parent waits for the continuation.
		updateWebChildLedger(child.sessionId, { mode: "sync" });
		await child.dispose();
		daemon.onPrompt = (sessionId, body) => {
			setImmediate(() => {
				const requestId = claim(sessionId, body.text);
				fs.appendFileSync(child.sessionFile!, `${JSON.stringify({ type: "message", id: "continued", parentId: null, timestamp: new Date().toISOString(), message: { role: "assistant", content: [{ type: "text", text: `continued: ${webChildInputText(String(body.text))}` }] } })}\n`);
				turn(daemon, sessionId, "continued");
				settle(sessionId, requestId, "completed");
			});
		};
		const ctx = { sessionManager: { getSessionFile: () => parentFile(daemon) } } as unknown as ExtensionContext;
		await asDaemonProcess(daemon, async () => {
			const continued = await continueWebChild(ctx, child.sessionId, "and now this");
			assert.equal(continued.outcome, "completed");
			assert.equal(continued.text, "continued: and now this");
			assert.equal(daemon.requests.at(-1)?.url, `/sessions/${child.sessionId}/prompt`);
			assert.equal(daemon.requests.at(-1)?.body.cwd, daemon.root);
			assert.equal(webChildInputText(String(daemon.requests.at(-1)?.body.text)), "and now this");
			assert.equal(readWebChildLedger(child.sessionId)?.lastTurn?.outcome, "completed");
			daemon.streaming.set(child.sessionId, true);
			const steered = await continueWebChild(ctx, child.sessionId, "while running");
			assert.equal(steered.queued, true);
			daemon.streaming.set(child.sessionId, false);
			updateWebChildLedger(child.sessionId, { state: "stopped", terminated: { at: "now", reason: "user" } });
			await assert.rejects(continueWebChild(ctx, child.sessionId, "after stop"), /was stopped/);
		});
		publishWebCompanionState(child.sessionId, undefined);
	});

	it("does not return the earlier answer when the line of a later one is damaged", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		daemon.onPrompt = settleOnPrompt(daemon, "first answer");
		const child = await factoryFor(daemon).create(launch(daemon));
		await child.prompt("Task: first");
		updateWebChildLedger(child.sessionId, { mode: "sync" });
		await child.dispose();
		fs.appendFileSync(child.sessionFile!, `${JSON.stringify({ type: "message", id: "first", parentId: null, message: { role: "assistant", content: [{ type: "text", text: "first answer" }] } })}\n`);
		daemon.onPrompt = (sessionId, body) => {
			setImmediate(() => {
				const requestId = claim(sessionId, body.text);
				turn(daemon, sessionId, "second answer");
				settle(sessionId, requestId, "completed");
				// The call reads the file only after this callback.
				fs.appendFileSync(child.sessionFile!, `{"type":"message","id":"second","message":{"role":"assist\n`);
			});
		};
		const logged = mock.method(console, "error", () => {});
		try {
			await asDaemonProcess(daemon, async () => {
				const continued = await continueWebChild(managementContext(daemon), child.sessionId, "once more");
				assert.equal(continued.outcome, "completed");
				assert.equal(continued.text, `(the answer could not be read: the session file is damaged, a line that may hold the last answer is not JSON: ${child.sessionFile})`);
			});
		} finally { logged.mock.restore(); }
		publishWebCompanionState(child.sessionId, undefined);
	});

	it("releases the returned claim of a child before the orchestrator continues it, once, and never a claim that is gone", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		daemon.onPrompt = settleOnPrompt(daemon, "done");
		await asDaemonProcess(daemon, async () => {
			const executor = launchingExecutor(daemon);
			const ctx = managementContext(daemon);
			const waited = await executor.execute("waiting", { agent: "worker", task: "Task: work", async: false }, undefined, undefined, ctx);
			assert.ok(!waited.isError, String(waited.content[0]?.text));
			const sessionId = daemon.claims[0]!.sessionId;
			assert.deepEqual(daemon.claims.map((entry) => entry.state), ["awaiting", "returned"]);
			const promptsBefore = daemon.requests.filter((entry) => entry.url.endsWith("/prompt")).length;
			for (const message of ["once more", "and again"]) {
				const continued = await executor.execute("steer", { action: "steer", id: sessionId, message }, undefined, undefined, ctx);
				assert.ok(!continued.isError, String(continued.content[0]?.text));
			}
			assert.deepEqual(daemon.claims.map((entry) => entry.state), ["awaiting", "returned", "released"], "only the first continuation finds a claim to release");
			const promptsAfterRelease = daemon.requests.slice(daemon.claims[2]!.requestsBefore).filter((entry) => entry.url.endsWith("/prompt"));
			assert.equal(promptsAfterRelease.length, 2, "both continuations were sent after the release");
			assert.equal(daemon.requests.slice(0, daemon.claims[2]!.requestsBefore).filter((entry) => entry.url.endsWith("/prompt")).length, promptsBefore, "the release precedes the first continuation");
		});
		publishWebCompanionState(daemon.claims[0]!.sessionId, undefined);
	});

	it("releases the returned claim of a child before /subagents-web follow-up reaches it", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		daemon.onPrompt = settleOnPrompt(daemon, "done");
		const owner = {};
		const ctx = managementContext(daemon);
		await asDaemonProcess(daemon, async () => {
			const factory = webChildSessionFactoryFor(owner, ctx, { appendEntry: (customType: string, data: { sessionId: string; state: string }) => {
				if (customType === "pi-web.subsession.claim") daemon.claims.push({ sessionId: data.sessionId, state: data.state, requestsBefore: daemon.requests.length });
			} } as never);
			assert.ok(factory);
			const child = await factory.startAwaited(launch(daemon), { report: {} });
			await child.prompt("Task: work");
			child.awaited?.returned();
			await child.dispose();
			assert.deepEqual(daemon.claims.map((entry) => entry.state), ["awaiting", "returned"]);
			const reply = await runWebSlashCommand({} as never, owner, `follow-up ${child.sessionId} next`, ctx);
			assert.match(reply, /Started a new turn of child/);
			assert.deepEqual(daemon.claims.map((entry) => entry.state), ["awaiting", "returned", "released"]);
			const sentAfter = daemon.requests.slice(daemon.claims[2]!.requestsBefore).filter((entry) => entry.url.endsWith("/prompt"));
			assert.equal(sentAfter.length, 1, "the follow-up came after the release");
		});
		publishWebCompanionState(daemon.claims[0]!.sessionId, undefined);
	});

	it("releases the claim of a waiting call when the parent reloads, once, though the call goes on to fail", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		daemon.onPrompt = (sessionId, body) => { claim(sessionId, body.text); };
		const factory = factoryFor(daemon);
		const waiting = runSync(daemon.root, makeAgentConfigs(["worker"]), "worker", "Do the work", {
			runId: "reloaded-run", waitToolEnabled: false,
			sessionFile: allocateWebChildSessionFile(daemon.root).sessionFile,
			childSessionFactory: factory,
		} as never);
		for (let attempt = 0; attempt < 200 && !daemon.requests.some((entry) => entry.url.endsWith("/prompt")); attempt++) await new Promise((resolve) => setTimeout(resolve, 10));
		await new Promise((resolve) => setTimeout(resolve, 50));
		const sessionId = daemon.claims[0]!.sessionId;
		assert.deepEqual(daemon.claims.map((entry) => entry.state), ["awaiting"]);
		await factory.dispose();
		assert.deepEqual(daemon.claims.map((entry) => entry.state), ["awaiting", "released"], "released while the extension that writes it is still loaded");
		const result = await waiting;
		assert.equal(result.exitCode, 1);
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.deepEqual(daemon.claims.map((entry) => entry.state), ["awaiting", "released"], "the failing call releases nothing a second time");
		publishWebCompanionState(sessionId, undefined);
	});

	it("closing the parent aborts no child: a call that waits for an accepted task ends and the child works on", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		daemon.onPrompt = (id, body) => { claim(id, body.text); };
		const factory = factoryFor(daemon);
		const waiting = await factory.create(launch(daemon));
		const finished = await factory.create(launch(daemon, { runtime: { ...launch(daemon).runtime, runId: "run-2" } }));
		daemon.onPrompt = settleOnPrompt(daemon, "done");
		await finished.prompt("Task: finished");
		await finished.dispose();
		daemon.onPrompt = (id, body) => { claim(id, body.text); };
		const asynchronous = await factory.startAsync(launch(daemon, { runtime: { ...launch(daemon).runtime, runId: "run-3" } }), { task: "Task: asynchronous", report: {} });
		const ending = waiting.prompt("Task: waiting");
		ending.catch(() => undefined);
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.deepEqual([...factory.children.keys()], [waiting.sessionId], "only the waiting call holds its child");
		const before = daemon.requests.length;
		const releasedBefore = daemon.released.length;
		await factory.dispose();
		await assert.rejects(ending, /The parent session closed while waiting for the child; the child works on and its completion notice wakes the parent\./);
		assert.deepEqual(daemon.requests.slice(before), [], "nothing is aborted, stopped or posted");
		assert.equal(daemon.released.length, releasedBefore, "the request of the child is not released either");
		assert.equal(waiting.shutDown, undefined);
		assert.ok(asynchronous.sessionId);
		assert.deepEqual(daemon.claims.map((entry) => [entry.sessionId, entry.state]), [[waiting.sessionId, "awaiting"], [finished.sessionId, "awaiting"], [waiting.sessionId, "released"]], "the claim of the call that stopped waiting is released, an asynchronous child is not claimed");
		for (const id of [waiting.sessionId, finished.sessionId, asynchronous.sessionId]) publishWebCompanionState(id, undefined);
	});

	it("closing the parent before the child accepted its task cancels the launch and stops the child", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		daemon.promptDelayMs = 200;
		const factory = factoryFor(daemon);
		const waiting = await factory.create(launch(daemon));
		const ending = waiting.prompt("Task: waiting");
		ending.catch(() => undefined);
		await new Promise((resolve) => setTimeout(resolve, 50));
		await factory.dispose();
		await assert.rejects(ending, /cancelled before the child accepted its task/);
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.ok(daemon.requests.some((entry) => entry.url === `/sessions/${waiting.sessionId}/stop`), "the child that never worked is stopped");
		assert.equal(readWebChildLedger(waiting.sessionId)?.state, "failed");
		publishWebCompanionState(waiting.sessionId, undefined);
	});

	it("refuses launches PI WEB cannot host before writing anything", async () => {
		const daemon = await daemonForTest();
		const factory = factoryFor(daemon);
		const before = fs.readdirSync(daemon.root).sort();
		await assert.rejects(factory.create(launch(daemon, { cwd: os.tmpdir() })), /parent's cwd/);
		await assert.rejects(factory.create(launch(daemon, { extensionPaths: ["/x/ext.ts"] })), /agent extensions/);
		await assert.rejects(factory.create(launch(daemon, { runtime: { ...launch(daemon).runtime, fanoutChild: true } })), /nested/);
		await assert.rejects(factory.create(launch(daemon, { machine: { id: "m" } as never })), /machine/);
		await assert.rejects(factory.create(launch(daemon, { storage: { kind: "memory" } })), /prepared session file/);
		assert.deepEqual(fs.readdirSync(daemon.root).sort(), before);
		assert.deepEqual(daemon.requests, []);
	});

	it("keeps claimed requests observed through a slow preflight, also in parallel", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		daemon.onPrompt = (id, body) => {
			const requestId = claim(id, body.text);
			daemon.emitError(id, "shell command failed");
			daemon.emitError(id, "browser slash failed");
			daemon.emitError(id, "No model selected");
			setTimeout(() => { turn(daemon, id, "slow result"); settle(id, requestId, "completed"); }, 350);
		};
		const factory = factoryFor(daemon);
		const children = await Promise.all([factory.create(launch(daemon)), factory.create(launch(daemon))]);
		await Promise.all(children.map((child) => child.prompt("slow hook")));
		for (const child of children) {
			assert.equal(child.messages.length, 1);
			assert.equal(readWebChildLedger(child.sessionId)?.lastTurn?.outcome, "completed");
			publishWebCompanionState(child.sessionId, undefined);
		}
	});

	it("waits for slow input handlers before claim in single, parallel and continuation requests", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		daemon.onPrompt = (id, body) => setTimeout(() => {
			const requestId = claim(id, body.text);
			turn(daemon, id, "slow input result");
			settle(id, requestId, "completed");
		}, 350);
		const factory = factoryFor(daemon);
		const children = await Promise.all([factory.create(launch(daemon)), factory.create(launch(daemon))]);
		await children[0]!.prompt("single slow input");
		await Promise.all(children.map((child) => child.prompt("parallel slow input")));
		const ctx = { sessionManager: { getSessionFile: () => parentFile(daemon) } } as unknown as ExtensionContext;
		await asDaemonProcess(daemon, async () => {
			const result = await continueWebChild(ctx, children[0]!.sessionId, "continuation slow input");
			assert.equal(result.outcome, "completed");
		});
		for (const child of children) {
			assert.equal(child.messages.length, child === children[0] ? 2 : 1);
			assert.equal(readWebChildLedger(child.sessionId)?.lastTurn?.outcome, "completed");
			await child.dispose();
			publishWebCompanionState(child.sessionId, undefined);
		}
	});

	describe("a launch in the session of an existing child resumes it", () => {
		/** A child whose first launch finished and whose result reached the waiting call. */
		const finishedChild = async (daemon: ScriptedDaemon) => {
			daemon.onOpen = readyOnOpen(daemon);
			daemon.onPrompt = settleOnPrompt(daemon, "first answer");
			const input = launch(daemon);
			const factory = factoryFor(daemon);
			const child = await factory.create(input);
			await child.prompt("Task: first");
			child.awaited?.returned();
			return { input, factory, sessionId: child.sessionId };
		};
		/** The second launch names another model and tool set, which the stored contract overrides. */
		const resumedLaunch = (daemon: ScriptedDaemon, input: ChildSessionLaunch) => launch(daemon, { storage: input.storage, model: "faux/other", tools: ["read", "bash"], runtime: { ...input.runtime, runId: "run-2" } });
		const statesOf = (daemon: ScriptedDaemon, sessionId: string) => daemon.claims.filter((entry) => entry.sessionId === sessionId).map((entry) => entry.state);
		const promptsOf = (daemon: ScriptedDaemon, sessionId: string) => daemon.requests.filter((entry) => entry.url === `/sessions/${sessionId}/prompt`);

		it("reopens the child, sends the task as an idle-only prompt with the new policy and names the new launch once the child took it", async () => {
			const daemon = await daemonForTest();
			const { input, factory, sessionId } = await finishedChild(daemon);
			const ledger = readWebChildLedger(sessionId);
			assert.ok(ledger);
			const stored = verifyWebChildPolicy(findWebChildPolicyEntry(fs.readFileSync(ledger.sessionFile, "utf8").trim().split("\n").map((line) => JSON.parse(line)), ledger.digest));
			assert.ok("policy" in stored);
			const accepted = daemon.requests.filter((entry) => entry.url === "/sessions").length;
			let revive: WebChildPolicy | undefined;
			daemon.onPrompt = (id, body) => setImmediate(() => {
				revive = webChildChannel(id).pending.find((request) => String(body.text).includes(request.text))?.revive;
				const requestId = claim(id, body.text);
				turn(daemon, id, "second answer");
				settle(id, requestId, "completed");
			});
			const resumed = await factory.create(resumedLaunch(daemon, input));
			assert.equal(daemon.requests.filter((entry) => entry.url === "/sessions").length, accepted, "the existing session is not accepted again");
			assert.ok(daemon.requests.some((entry) => entry.url.startsWith(`/sessions/${sessionId}/status?`)), "the session is opened by a status request");
			assert.equal(resumed.modelId, "faux/worker", "the stored contract decides the model");
			assert.deepEqual(daemon.labels, [], "nothing is renamed before the child took the task");
			await resumed.prompt("Task: second");
			const prompt = promptsOf(daemon, sessionId).at(-1);
			assert.equal(prompt?.body?.idleOnly, true);
			assert.equal(prompt?.body?.streamingBehavior, undefined);
			assert.ok(revive, "the request carries the policy of the new launch");
			assert.equal(revive.runId, "run-2");
			assert.deepEqual(revive.tools, ["read"]);
			assert.equal(webChildContractDigest(revive), webChildContractDigest(stored.policy));
			assert.equal(typeof revive.asyncReport?.launchRequestId, "string");
			assert.notEqual(revive.asyncReport?.launchRequestId, stored.policy.asyncReport?.launchRequestId);
			assert.deepEqual(daemon.labels, [{ sessionId, label: "worker, pi-subagents run run-2" }]);
			assert.deepEqual(statesOf(daemon, sessionId), ["awaiting", "returned", "released", "awaiting"], "the claim of the earlier call is released before the new one");
			assert.equal(readWebChildLedger(sessionId)?.digest, ledger.digest, "the companion, not the parent, moves the ledger to the new launch");
			await resumed.dispose();
			publishWebCompanionState(sessionId, undefined);
		});

		it("claims a resumed child only once it is open, right before its idle-only prompt, open or closed", async () => {
			for (const open of [true, false]) {
				const daemon = await daemonForTest();
				const { input, factory, sessionId } = await finishedChild(daemon);
				if (open) daemon.onOpen(sessionId, readWebChildLedger(sessionId)?.sessionFile);
				else publishWebCompanionState(sessionId, undefined);
				// While the child opens, a turn of the browser may run in it, which a Stop of the parent must leave alone.
				let atStatus: string[] | undefined;
				daemon.onStatus = () => { atStatus ??= statesOf(daemon, sessionId); };
				daemon.onPrompt = (id, body) => setImmediate(() => {
					const requestId = claim(id, body.text);
					turn(daemon, id, "second answer");
					settle(id, requestId, "completed");
				});
				const resumed = await factory.create(resumedLaunch(daemon, input));
				await resumed.prompt("Task: second");
				assert.deepEqual(atStatus, ["awaiting", "returned", "released"], `open ${open}: nothing claims the child while it opens`);
				assert.deepEqual(statesOf(daemon, sessionId), ["awaiting", "returned", "released", "awaiting"], `open ${open}`);
				const awaiting = daemon.claims.filter((entry) => entry.sessionId === sessionId).at(-1);
				assert.equal(daemon.requests[awaiting?.requestsBefore ?? -1]?.url, `/sessions/${sessionId}/prompt`, `open ${open}: the claim comes right before the prompt`);
				await resumed.dispose();
				publishWebCompanionState(sessionId, undefined);
			}
		});

		it("refuses a working child with the advice to steer and leaves it and its ledger alone, waiting or not", async () => {
			for (const kind of ["awaited", "asynchronous"]) {
				const daemon = await daemonForTest();
				const { input, factory, sessionId } = await finishedChild(daemon);
				const ready = readyOnOpen(daemon);
				// Like the real companion, it lets a request that no claim won be cancelled, so the refused prompt fails the send.
				daemon.onOpen = (id, file) => {
					ready(id, file);
					const handle = webChildChannel(id).companion;
					if (handle) handle.cancelRequest = () => true;
				};
				daemon.onOpen(sessionId, readWebChildLedger(sessionId)?.sessionFile);
				// The refused prompt reaches no companion.
				daemon.onPrompt = () => {};
				const ledger = readWebChildLedger(sessionId);
				const prompts = promptsOf(daemon, sessionId).length;
				daemon.promptStatus = 409;
				const request = resumedLaunch(daemon, input);
				await assert.rejects(async () => {
					if (kind === "awaited") await (await factory.startAwaited(request, { report: {} })).prompt("Task: second");
					else await factory.startAsync(request, { task: "Task: second", report: {} });
				}, (error: Error) => /is running a turn; action='resume' only revives an idle child\. Send live input with subagent\(\{ action: "steer"/.test(error.message), kind);
				assert.equal(promptsOf(daemon, sessionId).length, prompts + 1, `${kind}: one idle-only prompt was sent`);
				await new Promise((resolve) => setTimeout(resolve, 100));
				assert.ok(!daemon.requests.some((entry) => entry.url === `/sessions/${sessionId}/stop` || entry.url === `/sessions/${sessionId}/abort`), `${kind}: the working child is neither stopped nor aborted`);
				assert.deepEqual(readWebChildLedger(sessionId), ledger, `${kind}: the ledger still describes the earlier launch`);
				assert.deepEqual(daemon.labels, [], `${kind}: a refused resume renames nothing`);
				assert.deepEqual(statesOf(daemon, sessionId), kind === "awaited" ? ["awaiting", "returned", "released", "awaiting", "released"] : ["awaiting", "returned", "released"], kind);
				publishWebCompanionState(sessionId, undefined);
			}
		});

		it("leaves a child that refused the resume before taking it and its ledger alone, waiting or not", async () => {
			for (const kind of ["awaited", "asynchronous"]) {
				const daemon = await daemonForTest();
				const { input, factory, sessionId } = await finishedChild(daemon);
				daemon.onOpen = readyOnOpen(daemon);
				daemon.onOpen(sessionId, readWebChildLedger(sessionId)?.sessionFile);
				// Like the companion's reviveLaunch refusal: the sender alone learns of it, nothing claims the task.
				daemon.onPrompt = (id, body) => setImmediate(() => {
					const request = webChildChannel(id).pending.find((pending) => String(body.text).includes(pending.text));
					publishWebChildEvent(id, { type: "pi_subagents_turn_settled", requestIds: [request?.id ?? ""], outcome: "failed", error: "the resumed launch does not carry the contract this child restored" });
				});
				const ledger = readWebChildLedger(sessionId);
				const request = resumedLaunch(daemon, input);
				await assert.rejects(async () => {
					if (kind === "awaited") await (await factory.startAwaited(request, { report: {} })).prompt("Task: second");
					else await factory.startAsync(request, { task: "Task: second", report: {} });
				}, (error: Error) => /does not carry the contract this child restored/.test(error.message), kind);
				await new Promise((resolve) => setTimeout(resolve, 100));
				assert.ok(!daemon.requests.some((entry) => entry.url === `/sessions/${sessionId}/stop` || entry.url === `/sessions/${sessionId}/abort`), `${kind}: the child is neither stopped nor aborted`);
				assert.deepEqual(readWebChildLedger(sessionId), ledger, `${kind}: the ledger still describes the earlier launch`);
				assert.deepEqual(daemon.labels, [], `${kind}: a refused resume renames nothing`);
				assert.deepEqual(statesOf(daemon, sessionId), kind === "awaited" ? ["awaiting", "returned", "released", "awaiting", "released"] : ["awaiting", "returned", "released"], kind);
				publishWebCompanionState(sessionId, undefined);
			}
		});

		it("refuses a resume without callerOwned of a child with caller-owned runs before anything is sent", async () => {
			const daemon = await daemonForTest();
			daemon.onOpen = readyOnOpen(daemon);
			daemon.onPrompt = settleOnPrompt(daemon, "first answer");
			const resultText = (result: { content: { type: string; text?: string }[] }) => result.content.map((item) => item.text ?? "").join("\n");
			let sessionId = "";
			await asDaemonProcess(daemon, async () => {
				const executor = launchingExecutor(daemon);
				const ctx = managementContext(daemon);
				const first = await executor.execute("first", { agent: "worker", task: "first", async: false }, undefined, undefined, ctx);
				assert.ok(!first.isError, resultText(first));
				sessionId = daemon.claims[0]!.sessionId;
				const firstRunId = readWebChildLedger(sessionId)?.runId;
				assert.ok(firstRunId);
				// As if the calling code had started the child's run.
				addCallerOwnedRun(sessionId, firstRunId);
				endCallerOwnedLaunch(sessionId, firstRunId, false);
				const requests = daemon.requests.length;
				for (const id of [sessionId, firstRunId]) {
					const refused = await executor.execute("resume", { action: "resume", id, message: "second", async: false }, undefined, undefined, ctx);
					assert.equal(refused.isError, true, id);
					assert.ok(resultText(refused).includes(callerOwnedResumeRefusal(id)), resultText(refused));
				}
				assert.equal(daemon.requests.length, requests, "nothing was sent to PI WEB");
				assert.deepEqual(readCallerOwnedRuns(sessionId), [firstRunId]);
			});
			publishWebCompanionState(sessionId, undefined);
		});

		it("records the caller-owned run of a resumed child and turns its link quiet before its task, and ends the launch by its outcome", async () => {
			const daemon = await daemonForTest();
			const { input, sessionId } = await finishedChild(daemon);
			const calls: string[] = [];
			const owned = createWebChildSessionFactory({
				daemon: createPiWebDaemonForTest(daemon.root, daemon.endpoint),
				parentSessionFile: parentFile(daemon),
				parentSessionId: "parent",
				parentCwd: daemon.root,
				timeouts: { openMs: 1000, abortMs: 1000 },
				claim: (id, state) => { daemon.claims.push({ sessionId: id, state, requestsBefore: daemon.requests.length }); },
				label: (id, label) => { daemon.labels.push({ sessionId: id, label }); },
				quiet: (id) => { calls.push(`quiet ${id}`); },
				callerOwnedPending: (id, runId) => { calls.push(`pending ${id} ${runId}`); },
				callerOwnedForget: (id, runId) => { calls.push(`forget ${id} ${runId}`); },
				// A parent whose write of the quiet record failed may still list the record in memory: nothing stops the next write.
				...({ isQuiet: () => true } as object),
				callerOwnedLaunchEnded: (id, runId, refused) => { calls.push(`${refused ? "refused" : "taken"} ${id} ${runId}`); },
			});
			const ready = readyOnOpen(daemon);
			// Like the real companion, it lets a request that no claim won be cancelled, so the refused prompt fails the send.
			daemon.onOpen = (id, file) => {
				ready(id, file);
				const handle = webChildChannel(id).companion;
				if (handle) handle.cancelRequest = () => true;
			};
			daemon.onOpen(sessionId, readWebChildLedger(sessionId)?.sessionFile);
			// The child is busy: PI WEB refuses the idle-only prompt.
			daemon.onPrompt = () => {};
			daemon.promptStatus = 409;
			await assert.rejects(owned.startAsync(resumedLaunch(daemon, input), { task: "Task: second", report: {}, callerOwned: true }), /is running a turn/);
			// The child is the calling code's from the first caller-owned launch on, whatever became of it.
			assert.deepEqual(calls, [`pending ${sessionId} run-2`, `quiet ${sessionId}`, `refused ${sessionId} run-2`]);
			daemon.promptStatus = undefined;
			daemon.onPrompt = (id, body) => setImmediate(() => { claim(id, body.text); });
			const started = await owned.startAsync(resumedLaunch(daemon, input), { task: "Task: second", report: {}, callerOwned: true });
			assert.equal(started.sessionId, sessionId);
			assert.deepEqual(calls.slice(3), [`pending ${sessionId} run-2`, `quiet ${sessionId}`, `taken ${sessionId} run-2`], "each caller-owned resume records the child quiet again");
			publishWebCompanionState(sessionId, undefined);
		});

		it("keeps the claim of the call that took the result when a caller-owned resume could not record the child quiet", async () => {
			const daemon = await daemonForTest();
			daemon.onOpen = readyOnOpen(daemon);
			daemon.onPrompt = settleOnPrompt(daemon, "first answer");
			const input = launch(daemon);
			const calls: string[] = [];
			const factory = createWebChildSessionFactory({
				daemon: createPiWebDaemonForTest(daemon.root, daemon.endpoint),
				parentSessionFile: parentFile(daemon),
				parentSessionId: "parent",
				parentCwd: daemon.root,
				timeouts: { openMs: 1000, abortMs: 1000 },
				claim: (id, state) => { daemon.claims.push({ sessionId: id, state, requestsBefore: daemon.requests.length }); },
				label: (id, label) => { daemon.labels.push({ sessionId: id, label }); },
				quiet: () => { throw new Error("ENOSPC"); },
				callerOwnedPending: (id, runId) => { calls.push(`pending ${id} ${runId}`); },
				callerOwnedForget: (id, runId) => { calls.push(`forget ${id} ${runId}`); },
				callerOwnedLaunchEnded: (id, runId, refused) => { calls.push(`${refused ? "refused" : "taken"} ${id} ${runId}`); },
			});
			const child = await factory.startAwaited(input, { report: {} });
			await child.prompt("Task: first");
			child.awaited?.returned();
			const { sessionId } = child;
			await assert.rejects(factory.startAsync(resumedLaunch(daemon, input), { task: "Task: second", report: {}, callerOwned: true }), /ENOSPC/);
			assert.deepEqual(statesOf(daemon, sessionId), ["awaiting", "returned"], "the call that took the result keeps its claim: the child is as it was");
			assert.ok(calls.includes(`forget ${sessionId} run-2`), "the run is taken back");
			publishWebCompanionState(sessionId, undefined);
		});

		it("writes out a parent that has no session file yet before its first child is listed under it", async () => {
			const daemon = await daemonForTest();
			daemon.onOpen = readyOnOpen(daemon);
			daemon.onPrompt = (id, body) => setImmediate(() => { claim(id, body.text); });
			const parentSessionFile = path.join(daemon.root, "2026-11-09T00-00-00-000Z_fresh.jsonl");
			const options = {
				daemon: createPiWebDaemonForTest(daemon.root, daemon.endpoint),
				parentSessionFile,
				parentSessionId: "fresh",
				parentCwd: daemon.root,
				timeouts: { openMs: 1000, abortMs: 1000 },
				claim: (id: string, state: "awaiting" | "returned" | "released") => { daemon.claims.push({ sessionId: id, state, requestsBefore: daemon.requests.length }); },
			};
			await assert.rejects(createWebChildSessionFactory(options).startAsync(launch(daemon), { task: "Task: work", report: {} }), /does not exist yet/);
			let persisted = 0;
			const factory = createWebChildSessionFactory({ ...options, persistParent: () => {
				persisted += 1;
				fs.writeFileSync(parentSessionFile, `${JSON.stringify({ type: "session", version: 3, id: "fresh", timestamp: "2026-11-09T00:00:00.000Z", cwd: daemon.root })}\n`);
			} });
			const started = await factory.startAsync(launch(daemon), { task: "Task: work", report: {} });
			assert.equal(persisted, 1, "the parent is written out once, before its child is accepted");
			assert.ok(daemon.requests.some((entry) => entry.url === "/sessions"), "the child is listed under the written parent");
			publishWebCompanionState(started.sessionId, undefined);
		});

		it("leaves no quiet record in the parent's memory when its write failed", () => {
			// The shape of Pi's session manager: an entry is held in memory before it is written out.
			const first = { type: "message", id: "a", parentId: null };
			const manager = { fileEntries: [first] as Array<Record<string, unknown>>, byId: new Map<string, unknown>([["a", first]]), leafId: "a" as string | null, failing: true };
			const pi = { appendEntry: (customType: string, data: unknown) => {
				const entry = { type: "custom", customType, data, id: `e${manager.fileEntries.length}`, parentId: manager.leafId };
				manager.fileEntries.push(entry);
				manager.byId.set(entry.id, entry);
				manager.leafId = entry.id;
				if (manager.failing) throw new Error("ENOSPC");
			} };
			assert.throws(() => appendParentEntry(pi, manager as never, "pi-web.subsession.quiet", { version: 1, sessionId: "child-1" }), /ENOSPC/);
			assert.deepEqual([manager.fileEntries.map((entry) => entry.id), [...manager.byId.keys()], manager.leafId], [["a"], ["a"], "a"], "no reader sees the record the file never got");
			manager.failing = false;
			appendParentEntry(pi, manager as never, "pi-web.subsession.quiet", { version: 1, sessionId: "child-1" });
			assert.deepEqual(manager.fileEntries.map((entry) => [entry.id, entry.parentId]), [["a", null], ["e1", "a"]], "the next record hangs under the last written one");
		});

		it("ends a resume by its run timeout while the closed child does not reopen, without stopping the child", async () => {
			for (const kind of ["awaited", "asynchronous"]) {
				const daemon = await daemonForTest();
				const { input, factory, sessionId } = await finishedChild(daemon);
				// The child is closed, and its reopen hangs: no companion confirms the contract.
				publishWebCompanionState(sessionId, undefined);
				daemon.onOpen = () => {};
				const ledger = readWebChildLedger(sessionId);
				const prompts = promptsOf(daemon, sessionId).length;
				const request = resumedLaunch(daemon, input);
				const report = { timeoutMs: 200, deadlineAt: Date.now() + 200 };
				await assert.rejects(async () => {
					if (kind === "awaited") await (await factory.startAwaited(request, { report })).prompt("Task: second");
					else await factory.startAsync(request, { task: "Task: second", report });
				}, (error: Error) => error.message === "Subagent timed out after 200ms.", kind);
				assert.ok(daemon.requests.some((entry) => entry.url.startsWith(`/sessions/${sessionId}/status?`)), `${kind}: the closed child was being reopened`);
				await new Promise((resolve) => setTimeout(resolve, 100));
				assert.equal(promptsOf(daemon, sessionId).length, prompts, `${kind}: the task never went out`);
				assert.ok(!daemon.requests.some((entry) => entry.url === `/sessions/${sessionId}/stop` || entry.url === `/sessions/${sessionId}/abort`), `${kind}: the child is neither stopped nor aborted`);
				assert.deepEqual(readWebChildLedger(sessionId), ledger, `${kind}: the ledger still describes the earlier launch`);
				// The task never went out, so the child was never claimed for it; the result of the limit still goes to the call.
				assert.deepEqual(statesOf(daemon, sessionId), kind === "awaited" ? ["awaiting", "returned", "released", "returned"] : ["awaiting", "returned", "released"], `${kind}: the limit returns its result to the waiting call`);
			}
		});

		it("resumes a child by the tool and by a workflowScript step in its own session, by its session id or an earlier run id", async () => {
			const daemon = await daemonForTest();
			daemon.onOpen = readyOnOpen(daemon);
			daemon.onPrompt = settleOnPrompt(daemon, "first answer");
			const resultText = (result: { content: { type: string; text?: string }[] }) => result.content.map((item) => item.text ?? "").join("\n");
			let sessionId = "";
			await asDaemonProcess(daemon, async () => {
				const executor = launchingExecutor(daemon);
				const ctx = managementContext(daemon);
				const first = await executor.execute("first", { agent: "worker", task: "first", async: false }, undefined, undefined, ctx);
				assert.ok(!first.isError, resultText(first));
				sessionId = daemon.claims[0]!.sessionId;
				const firstRunId = readWebChildLedger(sessionId)?.runId;
				assert.ok(firstRunId);

				daemon.onPrompt = reviveOnPrompt(daemon, "second answer");
				const resumed = await executor.execute("resume", { action: "resume", id: sessionId, message: "second", async: false }, undefined, undefined, ctx);
				assert.ok(!resumed.isError, resultText(resumed));
				assert.match(resultText(resumed), /second answer/);
				const second = readWebChildLedger(sessionId);
				assert.ok(second && second.runId !== firstRunId, "the resume is a new launch");
				assert.deepEqual(second.runIds, [firstRunId]);

				// A workflow step names the child by the run id of its first launch.
				daemon.onPrompt = reviveOnPrompt(daemon, "third answer");
				const scripted = await executor.execute("script", { workflowScript: `return runs.run("again", { resume: ${JSON.stringify(firstRunId)}, task: "third", output: false });`, async: false }, undefined, undefined, ctx);
				assert.ok(!scripted.isError, resultText(scripted));
				assert.match(resultText(scripted), /third answer/);
				const third = readWebChildLedger(sessionId);
				assert.ok(third && third.runId !== second.runId, "the step is a new launch too");
				assert.deepEqual(third.runIds, [firstRunId, second.runId]);

				assert.equal(daemon.requests.filter((entry) => entry.url === "/sessions").length, 1, "every launch went on in the one session of the child");
				const prompts = promptsOf(daemon, sessionId);
				assert.equal(prompts.length, 3);
				assert.ok(String(prompts[1]?.body?.text).includes("second") && String(prompts[2]?.body?.text).includes("third"));
				assert.deepEqual(prompts.map((entry) => entry.body?.idleOnly), [undefined, true, true]);
				assert.deepEqual(daemon.labels, [{ sessionId, label: `worker, pi-subagents run ${second.runId}` }, { sessionId, label: `worker, pi-subagents run ${third.runId}` }]);
			});
			publishWebCompanionState(sessionId, undefined);
		});

		it("resumes a child under its stored contract whatever became of its agent file since", async () => {
			const resultText = (result: { content: { type: string; text?: string }[] }) => result.content.map((item) => item.text ?? "").join("\n");
			for (const change of ["external runner", "read-only tools", "deleted"]) {
				const daemon = await daemonForTest();
				daemon.onOpen = readyOnOpen(daemon);
				daemon.onPrompt = settleOnPrompt(daemon, "first answer");
				const agents = makeAgentConfigs(["worker"]);
				let sessionId = "";
				await asDaemonProcess(daemon, async () => {
					const executor = launchingExecutor(daemon, { agents });
					const ctx = managementContext(daemon);
					const first = await executor.execute("first", { agent: "worker", task: "first", async: false }, undefined, undefined, ctx);
					assert.ok(!first.isError, `${change}: ${resultText(first)}`);
					sessionId = daemon.claims[0]!.sessionId;
					const firstRunId = readWebChildLedger(sessionId)?.runId;
					if (change === "external runner") agents[0] = { ...agents[0]!, runner: { type: "external-cli", command: process.execPath, args: ["-e", ""] } };
					if (change === "read-only tools") agents[0] = { ...agents[0]!, tools: ["read"] };
					if (change === "deleted") agents.length = 0;
					daemon.onPrompt = reviveOnPrompt(daemon, "second answer", "src/app.ts");
					// An implementation task: an agent file without mutation tools would refuse it.
					const resumed = await executor.execute("resume", { action: "resume", id: sessionId, message: "implement the fix in src/app.ts", async: false }, undefined, undefined, ctx);
					assert.ok(!resumed.isError, `${change}: ${resultText(resumed)}`);
					assert.match(resultText(resumed), /second answer/, change);
					const ledger = readWebChildLedger(sessionId);
					assert.ok(ledger && ledger.runId !== firstRunId, `${change}: the resume is a new launch`);
					assert.deepEqual(ledger.runIds, [firstRunId], change);
				});
				publishWebCompanionState(sessionId, undefined);
			}
		});

		it("resumes a child under the completion guard of its stored launch whatever became of its agent file since", async () => {
			const resultText = (result: { content: { type: string; text?: string }[] }) => result.content.map((item) => item.text ?? "").join("\n");
			const cases: { name: string; agent: Partial<ReturnType<typeof makeAgentConfigs>[number]>; change?: "guarded" | "deleted"; editTool?: string }[] = [
				{ name: "guard off, file unchanged", agent: { completionGuard: false } },
				{ name: "guard off, file guarded since", agent: { completionGuard: false }, change: "guarded" },
				{ name: "guard off, file deleted", agent: { completionGuard: false }, change: "deleted" },
				{ name: "own mutation tool, file unchanged", agent: { mutationTools: ["patch_file"] }, editTool: "patch_file" },
				{ name: "own mutation tool, file changed since", agent: { mutationTools: ["patch_file"] }, change: "guarded", editTool: "patch_file" },
				{ name: "own mutation tool, file deleted", agent: { mutationTools: ["patch_file"] }, change: "deleted", editTool: "patch_file" },
			];
			for (const { name, agent, change, editTool } of cases) {
				const daemon = await daemonForTest();
				daemon.onOpen = readyOnOpen(daemon);
				daemon.onPrompt = settleOnPrompt(daemon, "first answer");
				const agents = [{ ...makeAgentConfigs(["worker"])[0]!, ...agent }];
				let sessionId = "";
				await asDaemonProcess(daemon, async () => {
					const executor = launchingExecutor(daemon, { agents });
					const ctx = managementContext(daemon);
					const first = await executor.execute("first", { agent: "worker", task: "first", async: false }, undefined, undefined, ctx);
					assert.ok(!first.isError, `${name}: ${resultText(first)}`);
					sessionId = daemon.claims[0]!.sessionId;
					if (change === "guarded") agents[0] = { ...agents[0]!, completionGuard: undefined, mutationTools: undefined };
					if (change === "deleted") agents.length = 0;
					// An implementation task: the default guard refuses a turn without an edit it counts.
					daemon.onPrompt = reviveOnPrompt(daemon, "second answer", editTool ? "src/app.ts" : undefined, editTool);
					const resumed = await executor.execute("resume", { action: "resume", id: sessionId, message: "implement the fix in src/app.ts", async: false }, undefined, undefined, ctx);
					assert.ok(!resumed.isError, `${name}: ${resultText(resumed)}`);
					assert.match(resultText(resumed), /second answer/, name);
				});
				publishWebCompanionState(sessionId, undefined);
			}
		});

		it("resumes a child under the tool contract and acceptance role of its stored launch whatever became of its agent file since", async () => {
			const resultText = (result: { content: { type: string; text?: string }[] }) => result.content.map((item) => item.text ?? "").join("\n");
			const cases: { name: string; agent: Partial<ReturnType<typeof makeAgentConfigs>[number]>; task: string; refused: boolean }[] = [
				// Read-only tools: an implementation task is refused before it reaches the child.
				{ name: "read-only tools", agent: { tools: ["read"] }, task: "implement the fix in src/app.ts", refused: true },
				// A read-only role: the delivery wording of a writer task does not ask for edits.
				{ name: "read-only role", agent: { tools: ["read"], acceptanceRole: "read-only" }, task: "address backlog item 12", refused: false },
			];
			for (const { name, agent, task, refused } of cases) {
				for (const change of ["unchanged", "reset", "deleted"]) {
					const daemon = await daemonForTest();
					daemon.onOpen = readyOnOpen(daemon);
					daemon.onPrompt = settleOnPrompt(daemon, "first answer");
					const agents = [{ ...makeAgentConfigs(["worker"])[0]!, ...agent }];
					let sessionId = "";
					await asDaemonProcess(daemon, async () => {
						const executor = launchingExecutor(daemon, { agents });
						const ctx = managementContext(daemon);
						const first = await executor.execute("first", { agent: "worker", task: "first", async: false }, undefined, undefined, ctx);
						assert.ok(!first.isError, `${name}, ${change}: ${resultText(first)}`);
						sessionId = daemon.claims[0]!.sessionId;
						if (change === "reset") agents[0] = makeAgentConfigs(["worker"])[0]!;
						if (change === "deleted") agents.length = 0;
						daemon.onPrompt = reviveOnPrompt(daemon, "second answer");
						const resumed = await executor.execute("resume", { action: "resume", id: sessionId, message: task, async: false }, undefined, undefined, ctx);
						if (refused) {
							assert.ok(resumed.isError, `${name}, ${change}: ${resultText(resumed)}`);
							assert.match(resultText(resumed), /no mutation-capable tools/, `${name}, ${change}`);
							assert.equal(promptsOf(daemon, sessionId).length, 1, `${name}, ${change}: the refused task never reached the child`);
						} else {
							assert.ok(!resumed.isError, `${name}, ${change}: ${resultText(resumed)}`);
							assert.match(resultText(resumed), /second answer/, `${name}, ${change}`);
						}
					});
					publishWebCompanionState(sessionId, undefined);
				}
			}
		});

		it("charges a workflowScript step that resumes a child to the fan-out budget of the run once", async () => {
			const daemon = await daemonForTest();
			daemon.onOpen = readyOnOpen(daemon);
			daemon.onPrompt = settleOnPrompt(daemon, "first answer");
			const resultText = (result: { content: { type: string; text?: string }[] }) => result.content.map((item) => item.text ?? "").join("\n");
			let sessionId = "";
			await asDaemonProcess(daemon, async () => {
				const executor = launchingExecutor(daemon);
				const ctx = managementContext(daemon);
				const first = await executor.execute("first", { agent: "worker", task: "first", async: false }, undefined, undefined, ctx);
				assert.ok(!first.isError, resultText(first));
				sessionId = daemon.claims[0]!.sessionId;
				daemon.onPrompt = reviveOnPrompt(daemon, "second answer");
				// A run of one spawn: the step is admitted once, and its launch does not count again.
				const scripted = await executor.execute("script", { workflowScript: `return runs.run("again", { resume: ${JSON.stringify(sessionId)}, task: "second", output: false });`, maxSubagentSpawnsPerRun: 1, async: false }, undefined, undefined, ctx);
				assert.doesNotMatch(resultText(scripted), /Run fan-out limit reached/);
				assert.ok(!scripted.isError, resultText(scripted));
				assert.match(resultText(scripted), /second answer/);
			});
			publishWebCompanionState(sessionId, undefined);
		});

		it("gives a resume the default tool timeout of the agent file, as a fresh launch", async () => {
			const daemon = await daemonForTest();
			daemon.onOpen = readyOnOpen(daemon);
			daemon.onPrompt = settleOnPrompt(daemon, "first answer");
			const resultText = (result: { content: { type: string; text?: string }[] }) => result.content.map((item) => item.text ?? "").join("\n");
			const agents = [{ ...makeAgentConfigs(["worker"])[0]!, defaultToolTimeoutMs: 4321 }];
			let sessionId = "";
			await asDaemonProcess(daemon, async () => {
				const executor = launchingExecutor(daemon, { agents });
				const ctx = managementContext(daemon);
				const first = await executor.execute("first", { agent: "worker", task: "first", async: false }, undefined, undefined, ctx);
				assert.ok(!first.isError, resultText(first));
				sessionId = daemon.claims[0]!.sessionId;
				let revived: WebChildPolicy | undefined;
				const revive = reviveOnPrompt(daemon, "second answer");
				daemon.onPrompt = (id, body) => {
					revived = webChildChannel(id).pending.find((request) => request.text === body.text)?.revive;
					revive(id, body);
				};
				const resumed = await executor.execute("resume", { action: "resume", id: sessionId, message: "second", async: false }, undefined, undefined, ctx);
				assert.ok(!resumed.isError, resultText(resumed));
				assert.ok(revived, "the request carries the policy of the new launch");
				assert.equal(revived.asyncReport?.toolTimeoutMs, 4321);
			});
			publishWebCompanionState(sessionId, undefined);
		});

		it("snapshots the staged index for a resume whose stored acceptance keeps it", async () => {
			const daemon = await daemonForTest();
			assert.equal(spawnSync("git", ["init", "-q"], { cwd: daemon.root }).status, 0);
			daemon.onOpen = readyOnOpen(daemon);
			daemon.onPrompt = settleOnPrompt(daemon, "first answer");
			const input = launch(daemon);
			const factory = factoryFor(daemon);
			const child = await factory.startAwaited(input, { report: { acceptance: { level: "checked", preserveStagedIndex: true }, stagedIndexBaseline: "first-baseline" } });
			await child.prompt("Task: first");
			child.awaited?.returned();
			const sessionId = child.sessionId;
			let revive: WebChildPolicy | undefined;
			daemon.onPrompt = (id, body) => setImmediate(() => {
				revive = webChildChannel(id).pending.find((request) => String(body.text).includes(request.text))?.revive;
				const requestId = claim(id, body.text);
				turn(daemon, id, "second answer");
				settle(id, requestId, "completed");
			});
			// The parent of a resume applies no acceptance of its own, so its report carries no baseline.
			const resumed = await factory.startAwaited(launch(daemon, { storage: input.storage, runtime: { ...input.runtime, runId: "run-2" } }), { report: {} });
			await resumed.prompt("Task: second");
			assert.ok(revive, "the request carries the policy of the new launch");
			assert.deepEqual(revive.asyncReport?.acceptance, { level: "checked", preserveStagedIndex: true });
			assert.equal(revive.asyncReport?.stagedIndexBaseline, spawnSync("git", ["write-tree"], { cwd: daemon.root, encoding: "utf8" }).stdout.trim());
			await resumed.dispose();
			publishWebCompanionState(sessionId, undefined);
		});
	});

	it("slash input refuses failed companions before sending, including failure on reopen", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		const child = await factoryFor(daemon).create(launch(daemon));
		const ctx = { sessionManager: { getSessionFile: () => parentFile(daemon) } } as unknown as ExtensionContext;
		await asDaemonProcess(daemon, async () => {
			for (const reopen of [false, true]) {
				for (const command of ["steer", "follow-up"]) {
					const failed = () => publishWebCompanionState(child.sessionId, companion(daemon, child.sessionId, { kind: "failed", reason: "fixture model unavailable" }));
					if (reopen) publishWebCompanionState(child.sessionId, undefined);
					else failed();
					daemon.onOpen = failed;
					await assert.rejects(runWebSlashCommand({} as never, {}, `${command} ${child.sessionId} text`, ctx), /fixture model unavailable/);
				}
			}
		});
		assert.equal(daemon.requests.filter((entry) => entry.url.endsWith("/prompt")).length, 0);
		publishWebCompanionState(child.sessionId, undefined);
	});

	it("withdraws cancelled continuations at every await and aborts after posting", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		const child = await factoryFor(daemon).create(launch(daemon));
		// A continuation that waits for its answer belongs to the record of an untracked child of release p002.
		updateWebChildLedger(child.sessionId, { mode: "sync" });
		const ctx = { sessionManager: { getSessionFile: () => parentFile(daemon) } } as unknown as ExtensionContext;
		await asDaemonProcess(daemon, async () => {
			for (const phase of ["before", "status", "companion", "observe", "posted"]) {
				const controller = new AbortController();
				const count = daemon.requests.filter((entry) => entry.url.endsWith("/prompt")).length;
				publishWebCompanionState(child.sessionId, companion(daemon, child.sessionId, { kind: "ready", digest: "fixture" }));
				daemon.onOpen = () => {};
				daemon.onObserve = phase === "observe" ? () => controller.abort() : undefined;
				daemon.onStatus = phase === "status" ? () => controller.abort() : undefined;
				if (phase === "before") controller.abort();
				if (phase === "companion") {
					publishWebCompanionState(child.sessionId, undefined);
					daemon.onOpen = () => setTimeout(() => controller.abort(), 20);
				}
				daemon.onPrompt = (id, body) => {
					const requestId = claim(id, body.text);
					controller.abort();
					setTimeout(() => settle(id, requestId, "aborted"), 20);
				};
				await assert.rejects(continueWebChild(ctx, child.sessionId, phase, controller.signal), /cancelled/);
				assert.deepEqual(webChildChannel(child.sessionId).pending, []);
				if (phase !== "posted") assert.equal(daemon.requests.filter((entry) => entry.url.endsWith("/prompt")).length, count);
				else {
					for (let attempt = 0; attempt < 100 && !daemon.requests.some((entry) => entry.url.endsWith("/abort")); attempt++) await new Promise((resolve) => setTimeout(resolve, 10));
					assert.ok(daemon.requests.some((entry) => entry.url.endsWith("/abort")));
					assert.ok(daemon.aborts.includes(child.sessionId));
				}
			}
		});
		publishWebCompanionState(child.sessionId, undefined);
	});

	it("stops a child by its authenticated header after reload with damaged or unreadable ledger", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		const ctx = { sessionManager: { getSessionFile: () => parentFile(daemon) } } as unknown as ExtensionContext;
		await asDaemonProcess(daemon, async () => {
			for (const unreadable of [false, true]) {
				const child = await factoryFor(daemon).create(launch(daemon));
				const file = path.join(webChildLedgerDir(), `${child.sessionId}.json`);
				fs.rmSync(file);
				if (unreadable) fs.mkdirSync(file); else fs.writeFileSync(file, "{broken");
				await assert.rejects(runWebSlashCommand({} as never, {}, `stop ${child.sessionId}`, ctx), /runtime was stopped, but.*could not be recorded/);
				assert.ok(daemon.terminated.has(child.sessionId));
				assert.ok(daemon.requests.some((entry) => entry.url === `/sessions/${child.sessionId}/stop`));
				const foreign = { sessionManager: { getSessionFile: () => path.join(daemon.root, "foreign.jsonl") } } as unknown as ExtensionContext;
				const stops = daemon.requests.filter((entry) => entry.url.endsWith("/stop")).length;
				await assert.rejects(runWebSlashCommand({} as never, {}, `stop ${child.sessionId}`, foreign), /No PI WEB child/);
				assert.equal(daemon.requests.filter((entry) => entry.url.endsWith("/stop")).length, stops);
				fs.rmSync(file, { recursive: true });
				publishWebCompanionState(child.sessionId, undefined);
			}
		});
	});

	for (const host of [undefined, "127.0.0.1", "::1"]) {
		it(`uses the same HTTP and event endpoint over ${host ?? "socket"}`, async () => {
			const daemon = await daemonForTest(host);
			daemon.onOpen = readyOnOpen(daemon);
			daemon.onPrompt = settleOnPrompt(daemon, "endpoint result");
			const child = await factoryFor(daemon).create(launch(daemon));
			await child.prompt("endpoint task");
			assert.equal(child.messages.length, 1);
			assert.equal(readWebChildLedger(child.sessionId)?.lastTurn?.outcome, "completed");
			publishWebCompanionState(child.sessionId, undefined);
		});
	}

	it("keeps running adapter and continuation turns across unrelated errors and stream reconnects", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		const child = await factoryFor(daemon).create(launch(daemon));
		// A continuation that waits for its answer belongs to the record of an untracked child of release p002.
		updateWebChildLedger(child.sessionId, { mode: "sync" });
		let subscriptions = 0;
		daemon.onObserve = () => { subscriptions++; };
		const ctx = { sessionManager: { getSessionFile: () => parentFile(daemon) } } as unknown as ExtensionContext;
		for (const preflight of [true, false]) {
			daemon.onPrompt = (id, body) => {
				const requestId = claim(id, body.text);
				if (!preflight) {
					daemon.streaming.set(id, true);
					publishWebChildEvent(id, { type: "agent_start" });
				}
				daemon.emitError(id, "shell command failed");
				daemon.emitError(id, "browser slash command failed");
				daemon.emitError(id, "another browser prompt failed");
				setTimeout(() => daemon.disconnect(id), 20);
				setTimeout(() => { turn(daemon, id, "reconnected result"); settle(id, requestId, "completed"); }, 450);
			};
			const before = child.messages.length;
			await child.prompt(`adapter preflight=${preflight}`);
			assert.equal(child.messages.length, before + 1);
			await asDaemonProcess(daemon, async () => {
				const result = await continueWebChild(ctx, child.sessionId, `continuation preflight=${preflight}`);
				assert.equal(result.outcome, "completed");
			});
		}
		assert.ok(subscriptions >= 8, "all four event subscriptions reconnect");
		assert.equal(readWebChildLedger(child.sessionId)?.lastTurn?.outcome, "completed");
		publishWebCompanionState(child.sessionId, undefined);
	});

	it("bounds a claimed preflight without a model or key by the orchestrator timeout", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		for (const reason of ["No model selected", "No API key for fixture", "input handled elsewhere", "input not delivered"]) {
			let childId: string | undefined;
			let requestId: string | undefined;
			daemon.onPrompt = (id, body) => {
				childId = id;
				requestId = reason.startsWith("input ")
					? webChildChannel(id).pending[0]?.id : claim(id, body.text);
				daemon.emitError(id, reason);
				// The companion of the child bounds the request that carries the task by the run timeout.
				setTimeout(() => settle(id, requestId, "failed", "Subagent timed out after 200ms."), 200);
			};
			const result = await runSync(daemon.root, makeAgentConfigs(["worker"]), "worker", reason, {
				runId: "preflight-timeout", waitToolEnabled: false, timeoutMs: 200,
				sessionFile: allocateWebChildSessionFile(daemon.root).sessionFile,
				childSessionFactory: factoryFor(daemon),
			});
			assert.equal(result.timedOut, true);
			assert.match(result.error!, /timed out/);
			// An input the companion never claimed is bounded by the parent, as no companion limits it.
			if (!reason.startsWith("input ")) assert.ok(!daemon.requests.some((entry) => entry.url === `/sessions/${childId}/abort`), "the parent aborts nothing: the companion enforces the timeout");
			assert.equal(acceptedPolicy(daemon, daemon.requests.filter((entry) => entry.url === "/sessions").length - 1).asyncReport?.timeoutMs, 200);
			publishWebCompanionState(childId!, undefined);
			const child = await factoryFor(daemon).create(launch(daemon));
			// A continuation that waits for its answer belongs to the record of an untracked child of release p002.
			updateWebChildLedger(child.sessionId, { mode: "sync" });
			const ctx = { sessionManager: { getSessionFile: () => parentFile(daemon) } } as unknown as ExtensionContext;
			await asDaemonProcess(daemon, async () => {
				await assert.rejects(continueWebChild(ctx, child.sessionId, reason, AbortSignal.timeout(200)), /cancelled/);
			});
			for (let attempt = 0; attempt < 100 && !daemon.requests.some((entry) => entry.url === `/sessions/${child.sessionId}/abort`); attempt++) {
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			assert.ok(daemon.requests.some((entry) => entry.url === `/sessions/${child.sessionId}/abort`));
			assert.ok(daemon.released.includes(requestId!), "continuation cancellation releases its request");
			publishWebCompanionState(child.sessionId, undefined);
		}
	});

	describe("a run whose call waits for the result of its child", () => {
		const runWaiting = (daemon: ScriptedDaemon, task: string, options: Record<string, unknown> = {}) => runSync(daemon.root, makeAgentConfigs(["worker"]), "worker", task, {
			runId: "waiting-run", waitToolEnabled: false,
			sessionFile: allocateWebChildSessionFile(daemon.root).sessionFile,
			childSessionFactory: factoryFor(daemon), ...options,
		} as never);
		/** The scripted companion answers the task and freezes the result of its request. */
		const completeOnPrompt = (daemon: ScriptedDaemon, answer: string, outcome: WebChildTurnOutcome = "completed", extra: Partial<WebChildRequestResult> = {}, error?: string) => (sessionId: string, body: Record<string, unknown>) => {
			setImmediate(() => {
				const requestId = claim(sessionId, body.text);
				turn(daemon, sessionId, answer);
				settle(sessionId, requestId, outcome, error, extra);
			});
		};
		const claimStates = (daemon: ScriptedDaemon) => daemon.claims.map((entry) => entry.state);
		const sessionIdOf = (daemon: ScriptedDaemon) => daemon.claims[0]!.sessionId;

		it("claims the work period before PI WEB accepts the child, takes the result from the ledger and returns the claim", async () => {
			const daemon = await daemonForTest();
			daemon.onOpen = readyOnOpen(daemon);
			daemon.onPrompt = completeOnPrompt(daemon, "the answer");
			const result = await runWaiting(daemon, "Do the work");
			assert.equal(result.exitCode, 0, result.error);
			assert.match(String(result.finalOutput), /the answer/);
			assert.deepEqual(claimStates(daemon), ["awaiting", "returned"]);
			assert.equal(daemon.claims[0]?.requestsBefore, daemon.requests.findIndex((entry) => entry.url === "/sessions"), "awaiting precedes the request that accepts the child");
			assert.deepEqual(daemon.requests.find((entry) => entry.url === "/sessions")?.body?.tracked, true);
			assert.equal(readWebChildLedger(sessionIdOf(daemon))?.launchResult?.outcome, "completed");
			assert.ok(!daemon.requests.some((entry) => entry.url.endsWith("/abort") || entry.url.endsWith("/stop")), "nothing is aborted or stopped");
			publishWebCompanionState(sessionIdOf(daemon), undefined);
		});

		it("applies the acceptance the companion judged instead of judging it again", async () => {
			const daemon = await daemonForTest();
			daemon.onOpen = readyOnOpen(daemon);
			const judged = { status: "passed", evidenceStatus: "passed", explicit: false, effectiveAcceptance: { level: "none", explicit: false }, criteria: [], runtimeChecks: [{ id: "judged-by-the-companion", status: "passed", message: "ok" }], verifyRuns: [] };
			daemon.onPrompt = completeOnPrompt(daemon, "the answer", "completed", { acceptance: judged });
			const result = await runWaiting(daemon, "Do the work");
			assert.equal(result.exitCode, 0, result.error);
			assert.deepEqual(result.acceptance, judged);
			publishWebCompanionState(sessionIdOf(daemon), undefined);
		});

		it("does not judge the acceptance itself when the companion recorded none for the result", async () => {
			const daemon = await daemonForTest();
			daemon.onOpen = readyOnOpen(daemon);
			daemon.onPrompt = completeOnPrompt(daemon, "the answer");
			const marker = path.join(daemon.root, "verify-ran");
			const result = await runWaiting(daemon, "Do the work", {
				acceptance: { level: "verified", verify: [{ id: "marker", command: `${process.execPath} -e "require('node:fs').writeFileSync(process.argv[1], 'ran')" ${JSON.stringify(marker)}` }] },
			});
			assert.equal(readWebChildLedger(sessionIdOf(daemon))?.launchResult?.outcome, "completed");
			assert.ok(!fs.existsSync(marker), "the verify command of the agent did not run in the parent");
			assert.equal(result.acceptance?.status, "rejected");
			assert.equal(result.acceptance?.runtimeChecks[0]?.id, "web-launch-acceptance");
			assert.deepEqual(claimStates(daemon), ["awaiting", "returned"]);
			publishWebCompanionState(sessionIdOf(daemon), undefined);
		});

		it("reports a request that left no result as a failure, and releases the claim so the notice wakes the parent", async () => {
			const daemon = await daemonForTest();
			daemon.onOpen = readyOnOpen(daemon);
			daemon.onPrompt = (sessionId, body) => setImmediate(() => {
				const requestId = claim(sessionId, body.text);
				turn(daemon, sessionId, "the answer");
				updateWebChildLedger(sessionId, { state: "settled", lastTurn: { requestIds: [requestId!], outcome: "completed", at: new Date().toISOString() } });
				publishWebChildEvent(sessionId, { type: "pi_subagents_turn_settled", requestIds: [requestId], outcome: "completed" });
			});
			const result = await runWaiting(daemon, "Do the work");
			assert.equal(result.exitCode, 1);
			assert.equal(result.error, "The child did not record the result of its request.");
			assert.deepEqual(claimStates(daemon), ["awaiting", "released"]);
			publishWebCompanionState(sessionIdOf(daemon), undefined);
		});

		it("fails without creating a child when the claim cannot be recorded, and keeps its result when releasing or returning fails", async () => {
			const refused = await daemonForTest();
			refused.failClaim = (state) => state === "awaiting" ? new Error("the parent branch cannot be written") : undefined;
			const failed = await runWaiting(refused, "Do the work");
			assert.equal(failed.exitCode, 1);
			assert.match(String(failed.error), /the parent branch cannot be written/);
			assert.ok(!refused.requests.some((entry) => entry.url === "/sessions"), "no child is created");

			const daemon = await daemonForTest();
			daemon.onOpen = readyOnOpen(daemon);
			daemon.failClaim = (state) => state === "returned" ? new Error("the parent branch cannot be written") : undefined;
			daemon.onPrompt = completeOnPrompt(daemon, "the answer");
			const result = await runWaiting(daemon, "Do the work");
			assert.equal(result.exitCode, 0, result.error);
			assert.match(String(result.finalOutput), /the answer/);
			assert.deepEqual(claimStates(daemon), ["awaiting"], "the claim stays awaiting");
			publishWebCompanionState(sessionIdOf(daemon), undefined);

			const lost = await daemonForTest();
			lost.onOpen = readyOnOpen(lost);
			lost.failClaim = (state) => state === "released" ? new Error("the parent branch cannot be written") : undefined;
			lost.onPrompt = (sessionId) => setImmediate(() => { publishWebChildEvent(sessionId, { type: "session_shutdown", reason: "closed under the run" }); });
			const released = await runWaiting(lost, "Do the work");
			assert.equal(released.exitCode, 1);
			assert.match(String(released.error), /runtime closed \(closed under the run\)/);
			assert.deepEqual(claimStates(lost), ["awaiting"], "a failed release is only logged");
			publishWebCompanionState(sessionIdOf(lost), undefined);
		});

		it("releases the claim when the wait ends without a result and no signal asked for it", async () => {
			const daemon = await daemonForTest();
			daemon.onOpen = readyOnOpen(daemon);
			daemon.onPrompt = (sessionId, body) => setImmediate(() => {
				claim(sessionId, body.text);
				publishWebChildEvent(sessionId, { type: "session_shutdown", reason: "closed under the run" });
			});
			const result = await runWaiting(daemon, "Do the work");
			assert.equal(result.exitCode, 1);
			assert.deepEqual(claimStates(daemon), ["awaiting", "released"]);
			publishWebCompanionState(sessionIdOf(daemon), undefined);
		});

		it("takes structured output and its artifacts from the result of the request, and fails a run without the call", async () => {
			const daemon = await daemonForTest();
			daemon.onOpen = readyOnOpen(daemon);
			const schema = { type: "object", properties: { answer: { type: "number" } }, required: ["answer"] };
			const structuredRuntime = () => createStructuredOutputRuntime(schema as never, fs.mkdtempSync(path.join(daemon.root, "structured-")));
			daemon.onPrompt = completeOnPrompt(daemon, "the answer", "completed", { structuredOutput: { value: { answer: 42 } } });
			const runtime = structuredRuntime();
			const result = await runWaiting(daemon, "Do the work", { structuredOutput: runtime });
			assert.equal(result.exitCode, 0, result.error);
			assert.deepEqual(result.structuredOutput, { answer: 42 });
			assert.deepEqual(JSON.parse(fs.readFileSync(runtime.outputPath, "utf8")), { answer: 42 }, "the artifacts are written by the parent");
			publishWebCompanionState(sessionIdOf(daemon), undefined);

			const missing = await daemonForTest();
			missing.onOpen = readyOnOpen(missing);
			missing.onPrompt = completeOnPrompt(missing, "the answer", "failed", { structuredOutputError: MISSING_STRUCTURED_OUTPUT_CALL_ERROR }, MISSING_STRUCTURED_OUTPUT_CALL_ERROR);
			const failed = await runWaiting(missing, "Do the work", { structuredOutput: structuredRuntime() });
			assert.equal(failed.exitCode, 1);
			assert.equal(failed.error, MISSING_STRUCTURED_OUTPUT_CALL_ERROR);
			assert.equal(failed.structuredOutputFailed, true);
			publishWebCompanionState(sessionIdOf(missing), undefined);
		});

		it("names the claim of the output path to the companion and reports an output the companion could not save", async () => {
			const daemon = await daemonForTest();
			daemon.onOpen = readyOnOpen(daemon);
			const outputPath = path.join(daemon.root, "out.md");
			const changed = "Output path changed after it was claimed.";
			daemon.onPrompt = completeOnPrompt(daemon, "", "failed", { outputFatal: true, outputSaveError: changed }, changed);
			const result = await runWaiting(daemon, "Do the work", { outputPath, outputClaimPath: path.join(daemon.root, "claimed.md") });
			const policy = acceptedPolicy(daemon, 0);
			assert.equal(policy.asyncReport?.outputPath, outputPath);
			assert.equal(policy.asyncReport?.outputClaimPath, path.join(daemon.root, "claimed.md"));
			assert.equal(result.exitCode, 1);
			assert.match(String(result.error), /Output path changed after it was claimed\./);
			publishWebCompanionState(sessionIdOf(daemon), undefined);

			const saved = await daemonForTest();
			saved.onOpen = readyOnOpen(saved);
			saved.onPrompt = completeOnPrompt(saved, "the answer", "completed", { finalOutput: "the answer", savedOutputPath: outputPath });
			const done = await runWaiting(saved, "Do the work", { outputPath });
			assert.equal(done.exitCode, 0, done.error);
			assert.equal(done.savedOutputPath, outputPath);
			publishWebCompanionState(sessionIdOf(saved), undefined);
		});

		it("reads the failure a companion recorded for a timeout of the run or of a tool as the result of the call", async () => {
			for (const [reason, timeoutMs] of [["Subagent timed out after 5000ms.", 5000], ["Tool 'read' exceeded its timeout of 300ms.", 5000]] as const) {
				const daemon = await daemonForTest();
				daemon.onOpen = readyOnOpen(daemon);
				daemon.onPrompt = completeOnPrompt(daemon, "partial", "failed", {}, reason);
				const result = await runWaiting(daemon, "Do the work", { timeoutMs });
				assert.equal(result.exitCode, 1);
				assert.equal(result.timedOut, true);
				assert.equal(result.error, reason);
				assert.match(String(result.finalOutput), new RegExp(`^Subagent timed out after ${timeoutMs}ms\\.\\n\\nRecovery summary:`), "the output is the one runSync gives for a timeout of the run and for one of a tool");
				assert.ok(!daemon.requests.some((entry) => entry.url.endsWith("/abort")), "the parent aborts nothing");
				publishWebCompanionState(sessionIdOf(daemon), undefined);
			}
		});

		it("reports the timeout that closed the request as a run that timed out, though the report before it lacked the structured output", async () => {
			const schema = { type: "object", properties: { answer: { type: "number" } }, required: ["answer"] };
			for (const reason of ["Subagent timed out after 5000ms.", "Tool 'read' exceeded its timeout of 300ms."]) {
				const daemon = await daemonForTest();
				daemon.onOpen = readyOnOpen(daemon);
				daemon.onPrompt = completeOnPrompt(daemon, "partial", "failed", { structuredOutputError: MISSING_STRUCTURED_OUTPUT_CALL_ERROR }, reason);
				const result = await runWaiting(daemon, "Do the work", { timeoutMs: 5000, structuredOutput: createStructuredOutputRuntime(schema as never, fs.mkdtempSync(path.join(daemon.root, "structured-"))) });
				assert.equal(result.exitCode, 1);
				assert.equal(result.timedOut, true, reason);
				assert.equal(result.error, reason);
				assert.equal(result.structuredOutputFailed, undefined, "the timeout is the cause, not the missing call");
				publishWebCompanionState(sessionIdOf(daemon), undefined);
			}
		});

		it("does not abort the child after its agent_settled while the request that carries the task stays open", async () => {
			const daemon = await daemonForTest();
			daemon.onOpen = readyOnOpen(daemon);
			daemon.onPrompt = (sessionId, body) => setImmediate(() => {
				const requestId = claim(sessionId, body.text);
				turn(daemon, sessionId, "the answer");
				publishWebChildEvent(sessionId, { type: "compaction_start", reason: "manual" });
				// The compaction takes longer than the grace period of the parent's own drain.
				setTimeout(() => {
					publishWebChildEvent(sessionId, { type: "compaction_end", reason: "manual", willRetry: false });
					settle(sessionId, requestId, "completed");
				}, 2500);
			});
			const result = await runWaiting(daemon, "Do the work");
			assert.equal(result.exitCode, 0, result.error);
			assert.match(String(result.finalOutput), /the answer/);
			assert.ok(!daemon.requests.some((entry) => entry.url.endsWith("/abort") || entry.url.endsWith("/stop")), "nothing aborts the child before its request closes");
			assert.deepEqual(claimStates(daemon), ["awaiting", "returned"]);
			publishWebCompanionState(sessionIdOf(daemon), undefined);
		});

		it("does not judge the acceptance itself when the wait ended without a result of the request", async () => {
			const daemon = await daemonForTest();
			daemon.onOpen = readyOnOpen(daemon);
			daemon.onPrompt = (sessionId, body) => { claim(sessionId, body.text); };
			const marker = path.join(daemon.root, "verify-ran");
			const factory = factoryFor(daemon);
			const waiting = runSync(daemon.root, makeAgentConfigs(["worker"]), "worker", "Do the work", {
				runId: "no-result-run", waitToolEnabled: false,
				sessionFile: allocateWebChildSessionFile(daemon.root).sessionFile,
				childSessionFactory: factory,
				acceptance: { level: "verified", verify: [{ id: "marker", command: `${process.execPath} -e "require('node:fs').writeFileSync(process.argv[1], 'ran')" ${JSON.stringify(marker)}` }] },
			} as never);
			for (let attempt = 0; attempt < 200 && !daemon.requests.some((entry) => entry.url.endsWith("/prompt")); attempt++) await new Promise((resolve) => setTimeout(resolve, 10));
			await new Promise((resolve) => setTimeout(resolve, 50));
			await factory.dispose();
			const result = await waiting;
			assert.equal(result.exitCode, 1);
			assert.ok(!fs.existsSync(marker), "the verify command of the agent did not run while the child may still work");
			assert.equal(result.acceptance?.status, "rejected");
			assert.equal(result.acceptance?.runtimeChecks[0]?.id, "web-launch-result");
			publishWebCompanionState(sessionIdOf(daemon), undefined);
		});

		it("ends the wait on the signal of the call without aborting the child that accepted its task", async () => {
			const daemon = await daemonForTest();
			daemon.onOpen = readyOnOpen(daemon);
			const controller = new AbortController();
			daemon.onPrompt = (sessionId, body) => setImmediate(() => {
				claim(sessionId, body.text);
				setTimeout(() => controller.abort(), 30);
			});
			const result = await runWaiting(daemon, "Do the work", { signal: controller.signal, parentSignal: controller.signal });
			assert.equal(result.exitCode, 1);
			assert.equal(result.error, "Subagent stopped before completion.");
			await new Promise((resolve) => setTimeout(resolve, 100));
			assert.ok(!daemon.requests.some((entry) => entry.url.endsWith("/abort") || entry.url.endsWith("/stop")), "PI WEB aborts the child on Stop, the call does not");
			assert.deepEqual(claimStates(daemon), ["awaiting"], "the claim stays for PI WEB");
			assert.equal(readWebChildLedger(sessionIdOf(daemon))?.state, "prepared", "the child's own state file is not touched");
			publishWebCompanionState(sessionIdOf(daemon), undefined);
		});

		it("cancels the launch when the signal comes before the child accepted its task", async () => {
			const daemon = await daemonForTest();
			daemon.onOpen = readyOnOpen(daemon);
			daemon.promptDelayMs = 400;
			const controller = new AbortController();
			setTimeout(() => controller.abort(), 100);
			const result = await runWaiting(daemon, "Do the work", { signal: controller.signal, parentSignal: controller.signal });
			assert.equal(result.exitCode, 1);
			for (let attempt = 0; attempt < 100 && !daemon.requests.some((entry) => entry.url.endsWith("/stop")); attempt++) await new Promise((resolve) => setTimeout(resolve, 20));
			const sessionId = sessionIdOf(daemon);
			assert.ok(daemon.requests.some((entry) => entry.url === `/sessions/${sessionId}/abort`), "the request that may have reached the child is aborted");
			assert.ok(daemon.requests.some((entry) => entry.url === `/sessions/${sessionId}/stop`), "the child that never worked is stopped");
			assert.equal(readWebChildLedger(sessionId)?.state, "failed");
			publishWebCompanionState(sessionId, undefined);
		});

		it("ends a launch by the run timeout when the child never accepted the task", async () => {
			const daemon = await daemonForTest();
			daemon.onOpen = readyOnOpen(daemon);
			daemon.promptDelayMs = 1500;
			const result = await runWaiting(daemon, "Do the work", { timeoutMs: 200 });
			const sessionId = sessionIdOf(daemon);
			assert.equal(result.exitCode, 1);
			assert.equal(result.timedOut, true);
			assert.equal(result.error, "Subagent timed out after 200ms.");
			for (let attempt = 0; attempt < 100 && !daemon.requests.some((entry) => entry.url.endsWith("/stop")); attempt++) await new Promise((resolve) => setTimeout(resolve, 20));
			assert.ok(daemon.requests.some((entry) => entry.url === `/sessions/${sessionId}/abort`), "the request that may have reached the child is aborted");
			assert.ok(daemon.requests.some((entry) => entry.url === `/sessions/${sessionId}/stop`), "the child that never worked is stopped");
			const ledger = readWebChildLedger(sessionId);
			assert.equal(ledger?.state, "failed");
			assert.equal(ledger?.error, "Subagent timed out after 200ms.");
			assert.deepEqual(claimStates(daemon), ["awaiting", "returned"], "the result of the limit reached the call, so PI WEB must not wake the parent for the stop");
			publishWebCompanionState(sessionId, undefined);
		});

		it("leaves the run timeout to the companion once the child accepted the task", async () => {
			const daemon = await daemonForTest();
			daemon.onOpen = readyOnOpen(daemon);
			daemon.onPrompt = (sessionId, body) => setImmediate(() => {
				const requestId = claim(sessionId, body.text);
				setTimeout(() => settle(sessionId, requestId, "failed", "Subagent timed out after 200ms."), 400);
			});
			const result = await runWaiting(daemon, "Do the work", { timeoutMs: 200 });
			assert.equal(result.timedOut, true);
			assert.equal(result.error, "Subagent timed out after 200ms.");
			assert.ok(!daemon.requests.some((entry) => entry.url.endsWith("/abort") || entry.url.endsWith("/stop")), "the parent aborts nothing: the companion enforces the timeout");
			publishWebCompanionState(sessionIdOf(daemon), undefined);
		});

		it("creates no child for a signal that is already set", async () => {
			const daemon = await daemonForTest();
			daemon.onOpen = readyOnOpen(daemon);
			const controller = new AbortController();
			controller.abort();
			const result = await runWaiting(daemon, "Do the work", { signal: controller.signal, parentSignal: controller.signal });
			assert.equal(result.exitCode, 1);
			await new Promise((resolve) => setTimeout(resolve, 100));
			assert.ok(!daemon.requests.some((entry) => entry.url === "/sessions" || entry.url.endsWith("/prompt")));
			assert.deepEqual(daemon.claims, []);
		});

		it("aborts the child when the timer of its workflowScript ends the step while the call goes on", async () => {
			const daemon = await daemonForTest();
			daemon.onOpen = readyOnOpen(daemon);
			const stepSignal = new AbortController();
			const callSignal = new AbortController();
			daemon.onPrompt = (sessionId, body) => setImmediate(() => {
				claim(sessionId, body.text);
				setTimeout(() => stepSignal.abort(), 30);
			});
			const result = await runWaiting(daemon, "Do the work", { signal: stepSignal.signal, parentSignal: callSignal.signal });
			assert.equal(result.exitCode, 1);
			const sessionId = sessionIdOf(daemon);
			for (let attempt = 0; attempt < 100 && !daemon.requests.some((entry) => entry.url.endsWith("/abort")); attempt++) await new Promise((resolve) => setTimeout(resolve, 20));
			assert.ok(daemon.requests.some((entry) => entry.url === `/sessions/${sessionId}/abort`), "the timer of the script aborts the child of its step");
			assert.deepEqual(claimStates(daemon), ["awaiting"]);
			publishWebCompanionState(sessionId, undefined);
		});
	});

	it("refuses to recreate corrupt or unreadable ledgers without overwriting them", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		for (const unreadable of [false, true]) {
			const input = launch(daemon);
			const factory = factoryFor(daemon);
			const child = await factory.create(input);
			const file = path.join(webChildLedgerDir(), `${child.sessionId}.json`);
			fs.writeFileSync(file, "{damaged-ledger");
			const original = fsDefault.readFileSync;
			try {
				if (unreadable) {
					fsDefault.readFileSync = ((target: unknown, ...args: unknown[]) => {
						if (target === file) throw Object.assign(new Error("ledger denied"), { code: "EACCES" });
						return Reflect.apply(original, fsDefault, [target, ...args]);
					}) as typeof original;
					syncBuiltinESMExports();
				}
				await assert.rejects(factory.create(input), unreadable ? /cannot be read: .*\(EACCES\)/ : /not valid JSON/);
			} finally { fsDefault.readFileSync = original; syncBuiltinESMExports(); }
			assert.equal(fs.readFileSync(file, "utf8"), "{damaged-ledger");
			publishWebCompanionState(child.sessionId, undefined);
		}
	});

	it("writes nothing of a launch whose run limit passed in a synchronous check before its timer could run", async () => {
		for (const checked of ["session file", "parent file"]) {
			const daemon = await daemonForTest();
			daemon.onOpen = readyOnOpen(daemon);
			const request = launch(daemon);
			const sessionFile = (request.storage as { sessionFile: string }).sessionFile;
			const sessionId = path.basename(sessionFile).split("_")[1]!.replace(/\.jsonl$/, "");
			const parentSessionFile = checked === "parent file" ? path.join(daemon.root, "2026-11-09T00-00-00-000Z_fresh.jsonl") : parentFile(daemon);
			let persisted = 0;
			const factory = createWebChildSessionFactory({
				daemon: createPiWebDaemonForTest(daemon.root, daemon.endpoint), parentSessionFile, parentSessionId: "parent", parentCwd: daemon.root,
				claim: (id, state) => { daemon.claims.push({ sessionId: id, state, requestsBefore: daemon.requests.length }); },
				persistParent: () => { persisted += 1; },
			});
			const deadlineAt = Date.now() + 1000;
			const stat = fsDefault.statSync;
			let checks = 0;
			// The session file is waited for first; the check that decides is the second, synchronous one.
			const [watched, decisive] = checked === "session file" ? [sessionFile, 2] : [parentSessionFile, 1];
			try {
				fsDefault.statSync = ((target: unknown, ...args: unknown[]) => {
					if (target === watched && ++checks === decisive) {
						Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, deadlineAt - Date.now()) + 5);
						if (checked === "session file") throw Object.assign(new Error("EIO"), { code: "EIO" });
					}
					return Reflect.apply(stat, fsDefault, [target, ...args]);
				}) as typeof stat;
				syncBuiltinESMExports();
				await assert.rejects(factory.startAsync(request, { task: "Task: do it", report: { timeoutMs: 1000, deadlineAt } }), (error: Error) => error.message === "Subagent timed out after 1000ms.", checked);
			} finally { fsDefault.statSync = stat; syncBuiltinESMExports(); }
			assert.ok(checks >= decisive, checked);
			assert.deepEqual([persisted, readWebChildLedger(sessionId), fs.existsSync(sessionFile), daemon.claims], [0, undefined, false, []], checked);
			assert.ok(!daemon.requests.some((entry) => entry.url === "/sessions"), checked);
		}
	});

	/** A ledger and a session file of a closed child of the daemon's parent. */
	const closedChild = (daemon: ScriptedDaemon, sessionId: string): { sessionFile: string; ledgerFile: string } => {
		const sessionFile = path.join(daemon.root, `${sessionId}.jsonl`);
		fs.writeFileSync(sessionFile, "{}\n");
		writeWebChildLedger({ schemaVersion: 1, sessionId, sessionFile, cwd: daemon.root, parentSessionFile: parentFile(daemon), runId: `run-${sessionId}`, agent: "worker", digest: "d", state: "settled", updatedAt: new Date().toISOString() });
		return { sessionFile, ledgerFile: path.join(webChildLedgerDir(), `${sessionId}.json`) };
	};

	it("waits one ladder in all for the files of the children that a listing or a status reads", () => withOwnAgentDir(async () => {
		const daemon = await daemonForTest();
		const sessionFiles = ["one", "two", "three"].map((sessionId) => closedChild(daemon, sessionId).sessionFile);
		await asDaemonProcess(daemon, async () => {
			const executor = managementExecutor(daemon);
			const ctx = managementContext(daemon);
			const lstat = fsDefault.lstatSync;
			const read = fsDefault.readFileSync;
			const denied = () => { throw Object.assign(new Error("EACCES"), { code: "EACCES" }); };
			let attempts = 0;
			try {
				fsDefault.lstatSync = ((target: unknown, ...args: unknown[]) => {
					if (!sessionFiles.includes(String(target))) return Reflect.apply(lstat, fsDefault, [target, ...args]);
					attempts++;
					return denied();
				}) as typeof lstat;
				fsDefault.readFileSync = ((target: unknown, ...args: unknown[]) => {
					if (!String(target).endsWith(".activity")) return Reflect.apply(read, fsDefault, [target, ...args]);
					attempts++;
					return denied();
				}) as typeof read;
				syncBuiltinESMExports();
				const listed = await executor.execute("list", { action: "children.list" }, undefined, undefined, ctx);
				assert.equal(String(listed.content[0]?.text).match(/session file cannot be inspected/g)?.length, 3);
				assert.equal(attempts, sessionFiles.length + 3, "children.list: one ladder, then one attempt for each file");
				attempts = 0;
				const status = await executor.execute("status", { action: "status" }, undefined, undefined, ctx);
				assert.equal(String(status.content[0]?.text).match(/activity file unreadable/g)?.length, 3);
				assert.equal(attempts, sessionFiles.length + 3, "status: one ladder, then one attempt for each file");
			} finally { fsDefault.lstatSync = lstat; fsDefault.readFileSync = read; syncBuiltinESMExports(); }
		});
	}));

	it("names the ledgers that could not be read when view turns finds no run, in the tool and over RPC", () => withOwnAgentDir(async () => {
		const daemon = await daemonForTest();
		const { ledgerFile } = closedChild(daemon, "broken");
		await asDaemonProcess(daemon, async () => {
			const executor = managementExecutor(daemon);
			const ctx = managementContext(daemon);
			const handlers = new Map<string, (data: unknown) => void>();
			registerSubagentRpcBridge({
				events: { on: (event, handler) => { handlers.set(event, handler); return () => {}; }, emit: (event, data) => { handlers.get(event)?.(data); } },
				getContext: () => ctx,
				execute: (id, params, signal, onUpdate, context) => executor.execute(id, params, signal, onUpdate, context),
			});
			const overRpc = (): Promise<unknown> => new Promise((resolve) => {
				handlers.set(subagentRpcReplyEvent("turns"), resolve);
				handlers.get(SUBAGENT_RPC_REQUEST_EVENT)!({ version: SUBAGENT_RPC_PROTOCOL_VERSION, requestId: "turns", method: "status", params: { id: "run-broken", view: "turns" } });
			});
			const read = fsDefault.readFileSync;
			for (const damaged of [true, false]) {
				try {
					if (damaged) fs.writeFileSync(ledgerFile, "{");
					else {
						fsDefault.readFileSync = ((target: unknown, ...args: unknown[]) => {
							if (target === ledgerFile) throw Object.assign(new Error("EIO"), { code: "EIO" });
							return Reflect.apply(read, fsDefault, [target, ...args]);
						}) as typeof read;
						syncBuiltinESMExports();
					}
					const result = await executor.execute("status", { action: "status", id: "run-broken", view: "turns" }, undefined, undefined, ctx);
					assert.ok(result.isError);
					assert.ok(String(result.content[0]?.text).includes(`Child records that could not be read: ${ledgerFile}.`), String(result.content[0]?.text));
					const reply = JSON.stringify(await overRpc());
					assert.ok(reply.includes(`Child records that could not be read: ${ledgerFile}.`), reply);
				} finally { fsDefault.readFileSync = read; syncBuiltinESMExports(); }
			}
		});
	}));

	it("stops a closed child by its run id from one reading of the ledgers, or says why it cannot", () => withOwnAgentDir(async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		await asDaemonProcess(daemon, async () => {
			const executor = managementExecutor(daemon);
			const ctx = managementContext(daemon);
			const stops = {
				tool: async () => String((await executor.execute("stop", { action: "stop", id: "run-1" }, undefined, undefined, ctx)).content[0]?.text),
				slash: async () => runWebSlashCommand({} as never, {}, "stop run-1", ctx).catch((error: Error) => error.message),
			};
			for (const [caller, stop] of Object.entries(stops)) {
				// Which reading of the ledger directory fails; the header of an unmarked session then needs its ledger.
				for (const { failing, unmarked } of [{ failing: 1, unmarked: false }, { failing: 2, unmarked: false }, { failing: 1, unmarked: true }]) {
					const what = `${caller}, reading ${failing}, unmarked ${unmarked}`;
					const child = await factoryFor(daemon).create(launch(daemon));
					await child.dispose();
					publishWebCompanionState(child.sessionId, undefined);
					const ledgerDir = webChildLedgerDir();
					const ledgerFile = path.join(ledgerDir, `${child.sessionId}.json`);
					if (unmarked) {
						const [header, ...rest] = fs.readFileSync(child.sessionFile!, "utf8").split("\n");
						fs.writeFileSync(child.sessionFile!, [JSON.stringify({ ...JSON.parse(header!), piSubagentsChild: undefined }), ...rest].join("\n"));
					}
					const readdir = fsDefault.readdirSync;
					const lstat = fsDefault.lstatSync;
					let readings = 0;
					try {
						fsDefault.readdirSync = ((target: unknown, ...args: unknown[]) => {
							if (target === ledgerDir && ++readings === failing) throw Object.assign(new Error("EMFILE"), { code: "EMFILE" });
							return Reflect.apply(readdir, fsDefault, [target, ...args]);
						}) as typeof readdir;
						fsDefault.lstatSync = ((target: unknown, ...args: unknown[]) => {
							if (unmarked && target === ledgerFile) throw Object.assign(new Error("EMFILE"), { code: "EMFILE" });
							return Reflect.apply(lstat, fsDefault, [target, ...args]);
						}) as typeof lstat;
						syncBuiltinESMExports();
						const text = await stop();
						assert.equal(readings, 1, what);
						if (failing === 1) {
							assert.ok(text.includes(`Could not list the child ledgers: ${ledgerDir} (EMFILE)`), `${what}: ${text}`);
							if (unmarked) assert.ok(text.includes(`Cannot establish whether parent-linked session ${child.sessionId} is a pi-subagents child: `), `${what}: ${text}`);
							assert.ok(!daemon.requests.some((entry) => entry.url === `/sessions/${child.sessionId}/stop`), what);
						} else assert.ok(daemon.requests.some((entry) => entry.url === `/sessions/${child.sessionId}/stop`), `${what}: ${text}`);
					} finally { fsDefault.readdirSync = readdir; fsDefault.lstatSync = lstat; syncBuiltinESMExports(); }
					// The next child of the same run id must be the only one.
					fs.rmSync(ledgerFile);
					fs.rmSync(child.sessionFile!);
				}
			}
		});
	}));

	it("stops a closed child by /subagents-web stop with its current run id and with an earlier one", () => withOwnAgentDir(async () => {
		const daemon = await daemonForTest();
		await asDaemonProcess(daemon, async () => {
			for (const [sessionId, reference] of [["current", "run-current"], ["resumed", "first-run-resumed"]] as const) {
				closedChild(daemon, sessionId);
				updateWebChildLedger(sessionId, { runIds: [`first-run-${sessionId}`] });
				await runWebSlashCommand({} as never, {}, `stop ${reference}`, managementContext(daemon));
				assert.ok(daemon.requests.some((entry) => entry.url === `/sessions/${sessionId}/stop`), reference);
				assert.ok(readWebChildLedger(sessionId)?.terminated, reference);
			}
		});
	}));

	it("stops by a healthy ledger even when the parent directory is denied and limits damaged-ledger recovery", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		const ctx = { sessionManager: { getSessionFile: () => parentFile(daemon) } } as unknown as ExtensionContext;
		await asDaemonProcess(daemon, async () => {
			for (const damaged of [false, true]) {
				const child = await factoryFor(daemon).create(launch(daemon));
				if (damaged) fs.writeFileSync(path.join(webChildLedgerDir(), `${child.sessionId}.json`), "{bad");
				const original = fsDefault.readdirSync;
				try {
					fsDefault.readdirSync = ((target: unknown, ...args: unknown[]) => {
						if (target === daemon.root) throw Object.assign(new Error("parent denied"), { code: "EACCES" });
						return Reflect.apply(original, fsDefault, [target, ...args]);
					}) as typeof original;
					syncBuiltinESMExports();
					if (damaged) assert.ok(!webChildStopAddresses(ctx).some((address) => address.sessionId === child.sessionId));
					else {
						await runWebSlashCommand({} as never, {}, `stop ${child.sessionId}`, ctx);
						assert.ok(daemon.terminated.has(child.sessionId));
						assert.ok(readWebChildLedger(child.sessionId)?.terminated);
					}
				} finally { fsDefault.readdirSync = original; syncBuiltinESMExports(); }
				publishWebCompanionState(child.sessionId, undefined);
			}
		});
	});

	it("recovers stop addresses from only a bounded header of a large session", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		const child = await factoryFor(daemon).create(launch(daemon));
		fs.writeFileSync(path.join(webChildLedgerDir(), `${child.sessionId}.json`), "{bad");
		fs.appendFileSync(child.sessionFile!, "x".repeat(8 * 1024 * 1024));
		const originalRead = fsDefault.readFileSync;
		const originalChunk = fsDefault.readSync;
		let bytes = 0;
		try {
			fsDefault.readFileSync = ((target: unknown, ...args: unknown[]) => {
				if (target === child.sessionFile) throw new Error("whole session read forbidden");
				return Reflect.apply(originalRead, fsDefault, [target, ...args]);
			}) as typeof originalRead;
			fsDefault.readSync = ((...args: unknown[]) => {
				const count = Reflect.apply(originalChunk, fsDefault, args);
				bytes += count;
				return count;
			}) as typeof originalChunk;
			syncBuiltinESMExports();
			const ctx = { sessionManager: { getSessionFile: () => parentFile(daemon) } } as unknown as ExtensionContext;
			assert.ok(webChildStopAddresses(ctx).some((address) => address.sessionId === child.sessionId));
			assert.ok(bytes > 0 && bytes <= 65536, `read ${bytes} bytes`);
		} finally {
			fsDefault.readFileSync = originalRead;
			fsDefault.readSync = originalChunk;
			syncBuiltinESMExports();
			publishWebCompanionState(child.sessionId, undefined);
		}
	});

	it("hands every child to PI WEB tracked and labelled, opens it only through that request and refuses an old daemon", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		const child = await factoryFor(daemon).create(launch(daemon));
		const accepts = daemon.requests.filter((entry) => entry.url === "/sessions");
		assert.equal(accepts.length, 1);
		assert.deepEqual(accepts[0]?.body, { cwd: daemon.root, sessionFile: child.sessionFile, tracked: true, label: "worker, pi-subagents run run-1" });
		assert.ok(!daemon.requests.some((entry) => entry.url.endsWith("/status")), "an accepted file is not opened a second time");
		assert.equal(readWebChildLedger(child.sessionId)?.mode, "async");
		const header = JSON.parse(fs.readFileSync(child.sessionFile!, "utf8").split("\n")[0]!);
		assert.equal(header.parentSession, parentFile(daemon));
		publishWebCompanionState(child.sessionId, undefined);

		const old = await daemonForTest();
		old.capabilities = [];
		const request = launch(old);
		await assert.rejects(factoryFor(old).create(request), /does not accept ready session files \(sessions\.create\.from-file\).*1\.202609\.0-p025 or later/);
		assert.ok(!fs.existsSync((request.storage as { sessionFile: string }).sessionFile), "nothing is written for a daemon that cannot accept it");

		const unclaiming = await daemonForTest();
		unclaiming.capabilities = [PI_WEB_SESSION_FILE_CAPABILITY];
		const claimless = launch(unclaiming);
		await assert.rejects(factoryFor(unclaiming).create(claimless), /cannot record a claimed work period of a child \(subsessions\.claim\).*1\.202609\.0-p025 or later/);
		assert.ok(!fs.existsSync((claimless.storage as { sessionFile: string }).sessionFile), "nothing is written for a daemon that cannot record claims");
		assert.deepEqual(unclaiming.claims, [], "nothing is claimed either");

		const historyless = await daemonForTest();
		historyless.capabilities = [PI_WEB_SESSION_FILE_CAPABILITY, PI_WEB_SUBSESSION_CLAIM_CAPABILITY];
		const mixed = launch(historyless);
		await assert.rejects(factoryFor(historyless).create(mixed), /does not keep the history of a ready session file apart from the child's own \(sessions\.create\.from-file\.history\).*1\.202609\.0-p025 or later/);
		assert.ok(!fs.existsSync((mixed.storage as { sessionFile: string }).sessionFile), "nothing is written for a daemon that cannot tell a child's own history");
		assert.deepEqual(historyless.claims, [], "nothing is claimed either");

		for (const [capabilities, reason] of [
			[[PI_WEB_SESSION_FILE_CAPABILITY, PI_WEB_SUBSESSION_CLAIM_CAPABILITY, PI_WEB_SESSION_HISTORY_CAPABILITY], /cannot start a run of an idle session only \(sessions\.prompt\.idle-only\).*1\.202609\.0-p025 or later/],
			[[PI_WEB_SESSION_FILE_CAPABILITY, PI_WEB_SUBSESSION_CLAIM_CAPABILITY, PI_WEB_SESSION_HISTORY_CAPABILITY, PI_WEB_PROMPT_IDLE_ONLY_CAPABILITY], /cannot rename a tracked child \(subsessions\.label\).*1\.202609\.0-p025 or later/],
			[[PI_WEB_SESSION_FILE_CAPABILITY, PI_WEB_SUBSESSION_CLAIM_CAPABILITY, PI_WEB_SESSION_HISTORY_CAPABILITY, PI_WEB_PROMPT_IDLE_ONLY_CAPABILITY, PI_WEB_SUBSESSION_LABEL_CAPABILITY], /cannot keep a tracked child from waking its parent \(subsessions\.quiet\).*1\.202609\.0-p025 or later/],
		] as const) {
			const older = await daemonForTest();
			older.capabilities = [...capabilities];
			const refused = launch(older);
			await assert.rejects(factoryFor(older).create(refused), reason);
			assert.ok(!fs.existsSync((refused.storage as { sessionFile: string }).sessionFile), "nothing is written for a daemon without the capability");
			assert.deepEqual(older.claims, [], "nothing is claimed either");
		}
	});

	it("keeps the file of a child PI WEB may have opened and removes it only after an explicit refusal", async () => {
		for (const refusal of [{ status: 400, body: { error: "not in the session directory" }, kept: false }, { status: 409, body: { error: "already open" }, kept: false }, { status: 500, body: { error: "boom" }, kept: true }, { status: 200, body: { id: "another", path: "/elsewhere" }, kept: true }]) {
			const daemon = await daemonForTest();
			daemon.onOpen = readyOnOpen(daemon);
			daemon.refuseAccept = { status: refusal.status, body: refusal.body };
			const request = launch(daemon);
			const file = (request.storage as { sessionFile: string }).sessionFile;
			await assert.rejects(factoryFor(daemon).create(request), /PI WEB could not accept the child session/);
			assert.equal(fs.existsSync(file), refusal.kept, `HTTP ${refusal.status}`);
			assert.deepEqual(daemon.claims.map((entry) => entry.state), refusal.kept ? ["awaiting"] : ["awaiting", "released"], `the claim of a child PI WEB refused is released, HTTP ${refusal.status}`);
			const sessionId = path.basename(file).split("_")[1]!.replace(/\.jsonl$/, "");
			assert.equal(readWebChildLedger(sessionId)?.state, "failed");
			assert.ok(!daemon.requests.some((entry) => entry.url.endsWith("/prompt")));
		}
	});

	describe("a child forked from its parent", () => {
		/** A fork prepared as upstream prepares it: its header, the parent's history and the recovery of its pruning. */
		const preparedFork = (daemon: ScriptedDaemon) => {
			const forksDir = path.join(daemon.root, path.basename(parentFile(daemon), ".jsonl"), "forks");
			fs.mkdirSync(forksDir, { recursive: true });
			const forkFile = path.join(forksDir, "2026-11-08T00-00-01-000Z_fork.jsonl");
			const entries = [
				{ type: "message", id: "u1", parentId: null, timestamp: "2026-11-08T00:00:00.000Z", message: { role: "user", content: "Remember: 42", timestamp: 1 } },
				{ type: "message", id: "a1", parentId: "u1", timestamp: "2026-11-08T00:00:01.000Z", message: { role: "assistant", content: [{ type: "text", text: "Noted." }], timestamp: 2 } },
			];
			const header = { type: "session", version: 3, id: "fork-1", timestamp: "2026-11-08T00:00:01.000Z", cwd: daemon.root, parentSession: parentFile(daemon) };
			fs.writeFileSync(forkFile, `${[header, ...entries].map((entry) => JSON.stringify(entry)).join("\n")}\n`);
			fs.writeFileSync(prunedForkRecoveryPath(forkFile), "{\"version\":1}\n", { mode: 0o600 });
			return { forksDir, forkFile, entries };
		};
		/** A parent whose file holds history up to the leaf `u1`, or no leaf at all (`null`). */
		const forkingContext = (daemon: ScriptedDaemon, leaf: string | null = "u1"): ExtensionContext => {
			const file = parentFile(daemon);
			if (!fs.readFileSync(file, "utf8").includes("Remember: 42")) {
				fs.appendFileSync(file, `${JSON.stringify({ type: "message", id: "u1", parentId: null, timestamp: "2026-11-08T00:00:00.000Z", message: { role: "user", content: "Remember: 42", timestamp: 1 } })}\n`);
			}
			const context = managementContext(daemon);
			return { ...context, sessionManager: { ...context.sessionManager, getLeafId: () => leaf } } as unknown as ExtensionContext;
		};
		const forksDirOf = (daemon: ScriptedDaemon) => path.join(daemon.root, path.basename(parentFile(daemon), ".jsonl"), "forks");
		/** The entries of the n-th session file PI WEB was asked to accept. */
		const acceptedEntries = (daemon: ScriptedDaemon, index: number) => {
			const accepted = daemon.requests.filter((entry) => entry.url === "/sessions")[index];
			return fs.readFileSync(String(accepted?.body?.sessionFile), "utf8").trim().split("\n").map((line) => JSON.parse(line));
		};
		const resultText = (result: { content: { type: string; text?: string }[] }) => result.content.map((item) => item.text ?? "").join("\n");

		it("copies the history of the fork into the child's file and hands the pruning recovery over", async () => {
			const daemon = await daemonForTest();
			daemon.onOpen = readyOnOpen(daemon);
			const { forksDir, forkFile, entries } = preparedFork(daemon);
			fs.writeFileSync(path.join(forksDir, "other.jsonl"), "");
			const request = launch(daemon);
			const file = (request.storage as { sessionFile: string }).sessionFile;
			const fork = takeWebFork(forkFile);
			assert.ok(!fs.existsSync(forkFile) && !fs.existsSync(prunedForkRecoveryPath(forkFile)), "the fork is gone once its history is taken");
			assert.deepEqual(fs.readdirSync(forksDir), ["other.jsonl"], "the forks directory stays while another fork is in it");
			registerWebChildFork(file, fork);
			const created = factoryFor(daemon).create(request);
			// The call ends while its launch waits for PI WEB: the launch has taken the history already.
			releaseWebChildFork(file);
			const child = await created;
			assert.equal(webChildFork(file), undefined, "the launch took the history out of the registry");
			releaseWebChildFork(file);
			assert.equal(webChildFork(file), undefined, "the end of the call leaves no mark for a launched child");
			const [header, ...rest] = fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
			assert.equal(header.id, child.sessionId);
			assert.equal(header.parentSession, parentFile(daemon));
			assert.deepEqual(rest.slice(0, entries.length), entries, "the child's branch starts with the parent's history");
			assert.equal(rest[entries.length].type, "session_info");
			assert.equal(rest[entries.length].parentId, "a1");
			const recovery = prunedForkRecoveryPath(file);
			assert.equal(fs.readFileSync(recovery, "utf8"), "{\"version\":1}\n");
			assert.equal(fs.statSync(recovery).mode & 0o777, 0o600);
			publishWebCompanionState(child.sessionId, undefined);
		});

		it("refuses the launch without a child file when the fork's history cannot be handed over, and removes what a refusal left", async () => {
			const broken = await daemonForTest();
			broken.onOpen = readyOnOpen(broken);
			const request = launch(broken);
			const file = (request.storage as { sessionFile: string }).sessionFile;
			registerWebChildFork(file, takeWebFork(preparedFork(broken).forkFile));
			const rename = fsDefault.renameSync;
			fsDefault.renameSync = ((from, to) => {
				if (String(to) === prunedForkRecoveryPath(file)) throw new Error("ENOSPC recovery");
				return rename(from, to);
			}) as typeof rename;
			syncBuiltinESMExports();
			try {
				await assert.rejects(factoryFor(broken).create(request), /PI WEB hosting: .*\(ENOSPC recovery\)/);
			} finally {
				fsDefault.renameSync = rename;
				syncBuiltinESMExports();
			}
			assert.ok(!fs.existsSync(file) && !fs.existsSync(prunedForkRecoveryPath(file)), "no child file is left");
			assert.ok(!broken.requests.some((entry) => entry.url === "/sessions"), "PI WEB never learns of the child");
			assert.deepEqual(broken.claims.map((entry) => entry.state), ["awaiting", "released"]);

			for (const kind of ["missing", "unremovable", "released"] as const) {
				const failing = await daemonForTest();
				failing.onOpen = readyOnOpen(failing);
				const failed = launch(failing);
				const failedFile = (failed.storage as { sessionFile: string }).sessionFile;
				if (kind === "missing") registerWebChildFork(failedFile, takeWebFork(path.join(forksDirOf(failing), "missing.jsonl")));
				if (kind === "unremovable") {
					const { forkFile } = preparedFork(failing);
					const rm = fsDefault.rmSync;
					fsDefault.rmSync = ((target, options) => {
						if (String(target) === forkFile) throw new Error("EBUSY fork");
						return rm(target, options);
					}) as typeof rm;
					syncBuiltinESMExports();
					try {
						registerWebChildFork(failedFile, takeWebFork(forkFile));
					} finally {
						fsDefault.rmSync = rm;
						syncBuiltinESMExports();
					}
				}
				if (kind === "released") {
					registerWebChildFork(failedFile, takeWebFork(preparedFork(failing).forkFile));
					releaseWebChildFork(failedFile);
				}
				await assert.rejects(factoryFor(failing).create(failed), kind === "released" ? /the call that prepared the fork of the parent for this child has ended/ : kind === "missing" ? /could not take the fork of the parent/ : /could not take the fork of the parent.*EBUSY fork/);
				assert.ok(!fs.existsSync(failedFile), "a fork child without its history never gets a file");
				assert.equal(webChildFork(failedFile), undefined, "the refused launch dropped its fork or mark");
				assert.ok(!failing.requests.some((entry) => entry.url === "/sessions"), "PI WEB never learns of it");
			}

			const refusing = await daemonForTest();
			refusing.onOpen = readyOnOpen(refusing);
			refusing.refuseAccept = { status: 400, body: { error: "refused" } };
			const refused = launch(refusing);
			const refusedFile = (refused.storage as { sessionFile: string }).sessionFile;
			registerWebChildFork(refusedFile, takeWebFork(preparedFork(refusing).forkFile));
			const rm = fsDefault.rmSync;
			fsDefault.rmSync = ((target, options) => {
				if (String(target) === refusedFile) throw new Error("EBUSY child file");
				return rm(target, options);
			}) as typeof rm;
			syncBuiltinESMExports();
			try {
				await assert.rejects(factoryFor(refusing).create(refused), (error: Error) => {
					assert.match(error.message, /PI WEB could not accept the child session.*; the file PI WEB did not accept stays: .*EBUSY child file/);
					assert.ok(error.message.includes(refusedFile));
					return true;
				});
			} finally {
				fsDefault.rmSync = rm;
				syncBuiltinESMExports();
			}
			assert.ok(!fs.existsSync(prunedForkRecoveryPath(refusedFile)), "the recovery the child took over goes even when its file cannot");
			fs.rmSync(refusedFile, { force: true });
		});

		it("launches context fork with the parent's history up to its leaf and leaves no fork behind", async () => {
			const daemon = await daemonForTest();
			daemon.onOpen = readyOnOpen(daemon);
			daemon.onPrompt = settleOnPrompt(daemon, "done");
			await asDaemonProcess(daemon, async () => {
				const result = await launchingExecutor(daemon).execute("fork", { agent: "worker", task: "Task: work", context: "fork", async: false }, undefined, undefined, forkingContext(daemon));
				assert.ok(!result.isError, resultText(result));
			});
			const entries = acceptedEntries(daemon, 0);
			const remembered = entries.findIndex((entry) => entry.type === "message" && entry.message?.content === "Remember: 42");
			assert.ok(remembered > 0, "the child's file holds the parent's history");
			const info = entries.find((entry) => entry.type === "session_info");
			assert.equal(info.parentId, entries[remembered].id);
			assert.ok(!fs.existsSync(forksDirOf(daemon)), "the fork and its directory are gone");
			publishWebCompanionState(daemon.claims[0]!.sessionId, undefined);
		});

		it("forks for an agent that defaults to fork and starts it fresh without a leaf of the parent", async () => {
			const agents = makeAgentConfigs(["worker"]).map((agent) => ({ ...agent, defaultContext: "fork" as const }));
			for (const leaf of ["u1", null]) {
				const daemon = await daemonForTest();
				daemon.onOpen = readyOnOpen(daemon);
				daemon.onPrompt = settleOnPrompt(daemon, "done");
				await asDaemonProcess(daemon, async () => {
					const result = await launchingExecutor(daemon, { agents }).execute("implicit", { agent: "worker", task: "Task: work", async: false }, undefined, undefined, forkingContext(daemon, leaf));
					assert.ok(!result.isError, resultText(result));
				});
				const copied = acceptedEntries(daemon, 0).some((entry) => entry.type === "message" && entry.message?.content === "Remember: 42");
				assert.equal(copied, leaf !== null, `leaf ${String(leaf)}`);
				assert.ok(!fs.existsSync(forksDirOf(daemon)), `no fork is left, leaf ${String(leaf)}`);
				publishWebCompanionState(daemon.claims[0]!.sessionId, undefined);
			}
		});

		it("removes the fork it prepared when PI WEB cannot tell the child's own history", async () => {
			const daemon = await daemonForTest();
			daemon.onOpen = readyOnOpen(daemon);
			daemon.capabilities = [PI_WEB_SESSION_FILE_CAPABILITY, PI_WEB_SUBSESSION_CLAIM_CAPABILITY];
			await asDaemonProcess(daemon, async () => {
				const result = await launchingExecutor(daemon).execute("old", { agent: "worker", task: "Task: work", context: "fork", async: false }, undefined, undefined, forkingContext(daemon));
				assert.equal(result.isError, true);
				assert.match(resultText(result), /sessions\.create\.from-file\.history.*1\.202609\.0-p025 or later/);
			});
			assert.ok(!daemon.requests.some((entry) => entry.url === "/sessions"), "PI WEB never learns of a child");
			assert.ok(!fs.existsSync(forksDirOf(daemon)), "the fork it prepared is removed");
		});

		it("removes a fork the resolver created when inspecting, rewriting or writing it fails", async () => {
			const signed = { type: "message", id: "a1", parentId: null, message: { role: "assistant", provider: "anthropic", content: [{ type: "thinking", thinking: "x", thinkingSignature: "sig" }] } };
			const cases = [
				{ content: "{\"type\":\"session\"}\nnot json\n", error: /invalid JSONL/ },
				{ content: `{"type":"session"}\n${JSON.stringify(signed)}\n`, error: /ENOSPC rewrite/ },
				// Pi returns a path it did not write, and the resolver's own write of it fails halfway.
				{ content: undefined, error: /ENOSPC fallback/ },
			];
			for (const { content, error } of cases) {
				const daemon = await daemonForTest();
				daemon.onOpen = readyOnOpen(daemon);
				const context = forkingContext(daemon);
				const forkFile = path.join(forksDirOf(daemon), "2026-11-08T00-00-02-000Z_broken.jsonl");
				const write = fsDefault.writeFileSync;
				const openSession = () => ({
					createBranchedSession: () => {
						fs.mkdirSync(forksDirOf(daemon), { recursive: true });
						if (content !== undefined) write(forkFile, content);
						return forkFile;
					},
					getHeader: () => ({ type: "session", id: "fork", timestamp: "2026-11-08T00:00:00.000Z", cwd: "/work" }),
					getEntries: () => [signed],
				});
				const broken = { ...context, sessionManager: { ...context.sessionManager, openSession } } as unknown as ExtensionContext;
				// Every write of the fork by the resolver fails: the rewrite of signed thinking, or the fallback after a partial write.
				fsDefault.writeFileSync = ((target, data, options) => {
					if (String(target) !== forkFile) return write(target, data, options);
					if (fs.existsSync(forkFile)) throw new Error("ENOSPC rewrite");
					write(target, "{\"type\":\"session\"", options);
					throw new Error("ENOSPC fallback");
				}) as typeof write;
				syncBuiltinESMExports();
				try {
					await asDaemonProcess(daemon, async () => {
						const result = await launchingExecutor(daemon).execute("broken", { agent: "worker", task: "Task: work", context: "fork", async: false }, undefined, undefined, broken);
						assert.equal(result.isError, true);
						assert.match(resultText(result), error);
					});
				} finally {
					fsDefault.writeFileSync = write;
					syncBuiltinESMExports();
				}
				assert.ok(!daemon.requests.some((entry) => entry.url === "/sessions"), "PI WEB never learns of a child");
				assert.ok(!fs.existsSync(forksDirOf(daemon)), "the fork the resolver created is removed");
			}
		});

		for (const mode of ["full", "pruned"] as const) {
			for (const implicit of [false, true]) {
				for (const other of [false, true]) {
					for (const cleanupFails of [false, true]) {
						it(`cleans partial ${mode} ${implicit ? "implicit" : "explicit"} fork, other=${other}, failure=${cleanupFails}`, async () => {
							const daemon = await daemonForTest();
							const context = forkingContext(daemon);
							const forkFile = path.join(forksDirOf(daemon), "partial.jsonl");
							const otherFile = path.join(forksDirOf(daemon), "other.jsonl");
							if (other) {
								fs.mkdirSync(forksDirOf(daemon), { recursive: true });
								fs.writeFileSync(otherFile, "other call");
							}
							let currentFile = parentFile(daemon);
							const openSession = () => ({
								getSessionFile: () => currentFile,
								createBranchedSession: () => {
									currentFile = forkFile;
									fs.mkdirSync(forksDirOf(daemon), { recursive: true });
									fs.writeFileSync(forkFile, "partial");
									throw new Error("ENOSPC Pi write");
								},
							});
							const model = { provider: "test", id: "pruner", name: "pruner" };
							const broken = { ...context, sessionManager: { ...context.sessionManager, openSession },
								modelRegistry: { getAvailable: () => [model], find: () => model,
									getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test" }) },
							} as unknown as ExtensionContext;
							const agents = makeAgentConfigs(["worker"]).map((agent) => ({
								...agent, defaultContext: "fork" as const,
							}));
							const config = mode === "pruned" ? { forkContext: { mode, model: "test/pruner" } } : {};
							const rm = fsDefault.rmSync;
							fsDefault.rmSync = ((target, options) => {
								if (cleanupFails && String(target) === forkFile) throw new Error("EIO cleanup");
								return rm(target, options);
							}) as typeof rm;
							syncBuiltinESMExports();
							try {
								await asDaemonProcess(daemon, async () => {
									const params = { agent: "worker", task: "Task: work", async: false,
										...(implicit ? {} : { context: "fork" as const }) };
									const result = await launchingExecutor(daemon, { agents, config }).execute(
										"partial", params, undefined, undefined, broken,
									);
									assert.equal(result.isError, true);
									assert.match(resultText(result), /ENOSPC Pi write/);
									if (cleanupFails) assert.match(resultText(result), /EIO cleanup/);
								});
							} finally {
								fsDefault.rmSync = rm;
								syncBuiltinESMExports();
							}
							assert.ok(!daemon.requests.some((entry) => entry.url === "/sessions"));
							assert.equal(fs.existsSync(forkFile), cleanupFails);
							assert.equal(fs.existsSync(otherFile), other);
							assert.equal(fs.existsSync(forksDirOf(daemon)), other || cleanupFails);
						});
					}
				}
			}
		}
		for (const failure of ["fork", "recovery", "both", "directory"] as const) {
			it(`releases remaining fork files when ${failure} removal fails`, async () => {
				const daemon = await daemonForTest();
				const context = forkingContext(daemon);
				const forkFile = path.join(forksDirOf(daemon), "partial.jsonl");
				const recovery = prunedForkRecoveryPath(forkFile);
				let activeFile = parentFile(daemon);
				const openSession = () => ({
					getSessionFile: () => activeFile,
					createBranchedSession: () => {
						activeFile = forkFile;
						fs.mkdirSync(forksDirOf(daemon), { recursive: true });
						fs.writeFileSync(forkFile, "partial");
						fs.writeFileSync(recovery, "recovery");
						throw new Error("ENOSPC Pi write");
					},
				});
				const broken = { ...context, sessionManager: { ...context.sessionManager, openSession } } as unknown as ExtensionContext;
				const rm = fsDefault.rmSync;
				const rmdir = fsDefault.rmdirSync;
				let attemptedDir = false;
				fsDefault.rmSync = ((target, options) => {
					if ((failure === "fork" || failure === "both") && String(target) === forkFile) throw new Error("EIO fork");
					if ((failure === "recovery" || failure === "both") && String(target) === recovery) throw new Error("EIO recovery");
					return rm(target, options);
				}) as typeof rm;
				fsDefault.rmdirSync = ((target, options) => {
					if (String(target) === forksDirOf(daemon)) {
						attemptedDir = true;
						if (failure === "directory") throw new Error("EIO directory");
					}
					return rmdir(target, options);
				}) as typeof rmdir;
				syncBuiltinESMExports();
				try {
					await asDaemonProcess(daemon, async () => {
						const result = await launchingExecutor(daemon).execute("broken", {
							agent: "worker", task: "Task: work", context: "fork", async: false,
						}, undefined, undefined, broken);
						const text = resultText(result);
						assert.equal(result.isError, true);
						assert.match(text, /ENOSPC Pi write/);
						if (failure === "fork" || failure === "both") assert.ok(text.includes(`${forkFile} (EIO fork)`));
						if (failure === "recovery" || failure === "both") assert.ok(text.includes(`${recovery} (EIO recovery)`));
						if (failure === "directory") assert.ok(text.includes(`${forksDirOf(daemon)} (EIO directory)`));
					});
					assert.ok(attemptedDir);
					assert.equal(fs.existsSync(forkFile), failure === "fork" || failure === "both");
					assert.equal(fs.existsSync(recovery), failure === "recovery" || failure === "both");
					assert.ok(!daemon.requests.some((entry) => entry.url === "/sessions"));
				} finally {
					fsDefault.rmSync = rm;
					fsDefault.rmdirSync = rmdir;
					syncBuiltinESMExports();
				}
			});
			it(`tries every fork cleanup step when ${failure} removal fails`, async () => {
				const daemon = await daemonForTest();
				const { forksDir, forkFile } = preparedFork(daemon);
				const recovery = prunedForkRecoveryPath(forkFile);
				const rm = fsDefault.rmSync;
				const rmdir = fsDefault.rmdirSync;
				let attemptedDir = false;
				fsDefault.rmSync = ((target, options) => {
					if ((failure === "fork" || failure === "both") && String(target) === forkFile) throw new Error("EIO fork");
					if ((failure === "recovery" || failure === "both") && String(target) === recovery) throw new Error("EIO recovery");
					return rm(target, options);
				}) as typeof rm;
				fsDefault.rmdirSync = ((target, options) => {
					if (String(target) === forksDir) {
						attemptedDir = true;
						if (failure === "directory") throw new Error("EIO directory");
					}
					return rmdir(target, options);
				}) as typeof rmdir;
				syncBuiltinESMExports();
				const logged = mock.method(console, "error", () => {});
				try {
					const result = takeWebFork(forkFile);
					assert.ok("failure" in result);
					assert.ok(logged.mock.calls.some((call) => String(call.arguments[0]).startsWith("[pi-subagents]") && String(call.arguments[0]).includes(result.failure)), "the failure is logged as well as returned");
					if (failure === "fork" || failure === "both") assert.ok(result.failure.includes(`${forkFile} (EIO fork)`));
					if (failure === "recovery" || failure === "both") assert.ok(result.failure.includes(`${recovery} (EIO recovery)`));
					if (failure === "directory") assert.ok(result.failure.includes(`${forksDir} (EIO directory)`));
					assert.ok(attemptedDir);
					assert.equal(fs.existsSync(forkFile), failure === "fork" || failure === "both");
					assert.equal(fs.existsSync(recovery), failure === "recovery" || failure === "both");
				} finally {
					logged.mock.restore();
					fsDefault.rmSync = rm;
					fsDefault.rmdirSync = rmdir;
					syncBuiltinESMExports();
				}
			});
		}
		for (const code of ["EIO", "EACCES"]) {
			it(`preserves unread recovery through a pruned web call (${code})`, async () => {
				for (const outcome of [code, "ENOENT", "success"]) {
					const daemon = await daemonForTest();
					daemon.onOpen = readyOnOpen(daemon);
					daemon.onPrompt = settleOnPrompt(daemon, "done");
					const context = forkingContext(daemon);
					const model = { provider: "test", id: "pruner", name: "pruner" };
					context.modelRegistry = { getAvailable: () => [model], find: () => model,
						getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test" }) } as never;
					const read = fsDefault.readFileSync;
					let recovery = "";
					const content = "original recovery contents";
					fsDefault.readFileSync = ((file, ...args) => {
						if (String(file).endsWith(".pruned-recovery.json") && String(file).includes("/forks/")) {
							recovery = String(file);
							if (outcome !== "ENOENT") fs.writeFileSync(recovery, content);
							if (outcome === code) throw Object.assign(new Error(`${code} recovery`), { code });
						}
						return (read as Function)(file, ...args);
					}) as typeof read;
					syncBuiltinESMExports();
					try {
						await asDaemonProcess(daemon, async () => {
							const result = await launchingExecutor(daemon, {
								config: { forkContext: { mode: "pruned", model: "test/pruner" } },
							}).execute("pruned", { agent: "worker", task: "Task: work", context: "fork", async: false }, undefined, undefined, context);
							assert.ok(recovery, "the prepared recovery was checked");
							if (outcome === code) {
								assert.equal(result.isError, true);
								assert.ok(resultText(result).includes(recovery), resultText(result));
							} else assert.ok(!result.isError, resultText(result));
						});
					} finally {
						fsDefault.readFileSync = read;
						syncBuiltinESMExports();
					}
					if (outcome === code) {
						assert.equal(fs.readFileSync(recovery, "utf8"), content);
						assert.ok(!daemon.requests.some((entry) => entry.url === "/sessions"));
					} else {
						assert.ok(!fs.existsSync(recovery));
						assert.ok(!fs.existsSync(forksDirOf(daemon)));
						publishWebCompanionState(daemon.claims[0]!.sessionId, undefined);
					}
				}
			});
			it(`refuses a fork whose recovery cannot be read (${code}) and keeps both files`, async () => {
				const daemon = await daemonForTest();
				const { forkFile, entries } = preparedFork(daemon);
				const recovery = prunedForkRecoveryPath(forkFile);
				const read = fsDefault.readFileSync;
				fsDefault.readFileSync = ((file, ...args) => {
					if (String(file) === recovery) throw Object.assign(new Error(`${code} recovery`), { code });
					return (read as Function)(file, ...args);
				}) as typeof read;
				syncBuiltinESMExports();
				const logged = mock.method(console, "error", () => {});
				try {
					const result = takeWebFork(forkFile);
					assert.ok("failure" in result);
					assert.ok(result.failure.includes(forkFile) && result.failure.includes(`${recovery} (${code})`), result.failure);
					assert.ok(fs.existsSync(forkFile) && fs.existsSync(recovery), "this call lost neither the fork nor its recovery");
				} finally {
					logged.mock.restore();
					fsDefault.readFileSync = read;
					syncBuiltinESMExports();
				}
				const again = takeWebFork(forkFile);
				assert.ok("entries" in again && again.entries.length === entries.length && again.recovery?.toString() === "{\"version\":1}\n", "a later call still has the recovery");
			});
		}
		/** A parent whose branch to the leaf `r1` is above the pruning threshold, and a pruner that really summarizes it. */
		const pruningParent = (daemon: ScriptedDaemon) => {
			const file = parentFile(daemon);
			const context = forkingContext(daemon, "r1");
			const timestamp = "2026-11-08T00:00:02.000Z";
			const call = { type: "toolCall", id: "tool-1", name: "read", arguments: { path: "large.txt" } };
			fs.appendFileSync(file, `${[
				{ type: "message", id: "a1", parentId: "u1", timestamp, message: { role: "assistant", provider: "test", api: "test-api", model: "pruner", content: [call], timestamp: 2 } },
				{ type: "message", id: "r1", parentId: "a1", timestamp, message: { role: "toolResult", toolCallId: "tool-1", toolName: "read", content: [{ type: "text", text: "raw-parent-output-".repeat(6_000) }], isError: false, timestamp: 3 } },
			].map((entry) => JSON.stringify(entry)).join("\n")}\n`);
			const faux = registerFauxProvider({ api: "web-adapter-pruner-api", provider: "test", models: [{ id: "pruner" }] });
			const summarize: FauxResponseFactory = (request) => {
				const content = (request.messages[0] as { content: { text: string }[] }).content[0]!.text;
				const items = (JSON.parse(content) as { items: { itemId: string }[] }).items;
				return fauxAssistantMessage(JSON.stringify({ summaries: items.map(({ itemId }) => ({ itemId, summary: "The large read established the current state." })) }));
			};
			faux.setResponses([summarize]);
			const model = faux.getModel();
			context.modelRegistry = { getAvailable: () => [model], find: () => model, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test" }) } as never;
			return { context, faux, summarize };
		};
		/** Fail the reads of the recovery that the first take of a fork makes (reads without an encoding), remember what it held. */
		const failingRecoveryReads = (code: string) => {
			const read = fsDefault.readFileSync;
			const state = { failed: [] as string[], held: new Map<string, string>() };
			fsDefault.readFileSync = ((file, ...args) => {
				if (args.length === 0 && String(file).endsWith(".pruned-recovery.json") && String(file).includes("/forks/")) {
					if (String(file) === (state.failed[0] ?? String(file))) {
						state.failed.push(String(file));
						state.held.set(String(file), (read as Function)(file, "utf8"));
						throw Object.assign(new Error(`${code} recovery`), { code });
					}
				}
				return (read as Function)(file, ...args);
			}) as typeof read;
			syncBuiltinESMExports();
			return { state, restore: () => { fsDefault.readFileSync = read; syncBuiltinESMExports(); } };
		};
		const keptRecovery = (recovery: string, held: string | undefined) => {
			assert.equal(fs.readFileSync(recovery, "utf8"), held, "the recovery stays as it was");
			const payload = JSON.parse(held!) as { version: number; records: { body: string }[] };
			assert.ok(payload.version === 1 && payload.records.length > 0 && payload.records[0]!.body.startsWith("raw-parent-output-"), "it is the recovery the pruning wrote");
		};
		for (const code of ["EIO", "EACCES"]) {
			for (const async of [false, true]) {
				it(`keeps the recovery of a really pruned fork whose read fails (${code}, ${async ? "async" : "foreground"})`, async () => {
					const daemon = await daemonForTest();
					daemon.onOpen = readyOnOpen(daemon);
					daemon.onPrompt = settleOnPrompt(daemon, "done");
					const { context, faux, summarize } = pruningParent(daemon);
					const failing = failingRecoveryReads(code);
					const config = { forkContext: { mode: "pruned", model: "test/pruner" } };
					try {
						await asDaemonProcess(daemon, async () => {
							const result = await launchingExecutor(daemon, { config })
								.execute("pruned", { agent: "worker", task: "Task: work", context: "fork", async }, undefined, undefined, context);
							assert.equal(faux.state.callCount, 1, "the fork was really summarized");
							assert.equal(result.isError, true);
							assert.ok(failing.state.failed.length === 4 && resultText(result).includes(failing.state.failed[0]!), resultText(result));
						});
					} finally {
						failing.restore();
					}
					const [recovery] = failing.state.failed;
					keptRecovery(recovery!, failing.state.held.get(recovery!));
					assert.ok(!daemon.requests.some((entry) => entry.url === "/sessions"));
					for (const name of fs.readdirSync(forksDirOf(daemon))) {
						assert.ok(name === path.basename(recovery!) || name === path.basename(recovery!, ".pruned-recovery.json"), `${name} of the call was removed`);
					}
					// The next call forks again and takes its own fork; the recovery a call kept is not its to remove.
					faux.setResponses([summarize]);
					try {
						await asDaemonProcess(daemon, async () => {
							const result = await launchingExecutor(daemon, { config })
								.execute("again", { agent: "worker", task: "Task: work", context: "fork", async: false }, undefined, undefined, context);
							assert.ok(!result.isError, resultText(result));
						});
					} finally {
						faux.unregister();
					}
					keptRecovery(recovery!, failing.state.held.get(recovery!));
					assert.deepEqual(fs.readdirSync(forksDirOf(daemon)).sort(), [path.basename(recovery!, ".pruned-recovery.json"), path.basename(recovery!)].sort());
					publishWebCompanionState(daemon.claims[0]!.sessionId, undefined);
				});
			}
		}
		for (const scenario of ["EIO", "EACCES", "truncated JSON", "missing header", "missing id", "take throws"] as const) {
			for (const async of [false, true]) {
				it(`keeps recovery when taking a damaged fork fails (${scenario}, ${async ? "async" : "foreground"})`, async () => {
					const daemon = await daemonForTest();
					daemon.onOpen = readyOnOpen(daemon);
					daemon.onPrompt = settleOnPrompt(daemon, "done");
					const { context, faux } = pruningParent(daemon);
					const read = fsDefault.readFileSync;
					let forkFile = "";
					let recovery = "";
					let held = "";
					const logged = scenario === "take throws" ? mock.method(console, "error", () => { throw new Error("logging failed"); }) : undefined;
					fsDefault.readFileSync = ((file, ...args) => {
						const target = String(file);
						if (target.includes("/forks/") && target.endsWith(".jsonl") && args[0] === "utf8") {
							forkFile = target;
							recovery = prunedForkRecoveryPath(target);
							held = (read as Function)(recovery, "utf8");
							if (scenario === "EIO" || scenario === "EACCES" || scenario === "take throws") {
								throw Object.assign(new Error(`${scenario} fork`), { code: scenario });
							}
							const broken = scenario === "truncated JSON" ? '{"type":' : scenario === "missing header"
								? '{"type":"message","id":"x"}\n' : '{"type":"session"}\n{"type":"message"}\n';
							fs.writeFileSync(target, broken);
						}
						return (read as Function)(file, ...args);
					}) as typeof read;
					syncBuiltinESMExports();
					try {
						await asDaemonProcess(daemon, async () => {
							const result = await launchingExecutor(daemon, {
								config: { forkContext: { mode: "pruned", model: "test/pruner" } },
							}).execute("pruned", { agent: "worker", task: "Task: work", context: "fork", async }, undefined, undefined, context);
							assert.equal(faux.state.callCount, 1);
							assert.equal(result.isError, true);
							assert.ok(recovery && resultText(result).includes(recovery), resultText(result));
						});
					} finally {
						fsDefault.readFileSync = read;
						syncBuiltinESMExports();
						logged?.mock.restore();
						faux.unregister();
					}
					keptRecovery(recovery, held);
					assert.ok(fs.existsSync(forkFile), "the fork stays");
					assert.ok(!daemon.requests.some((entry) => entry.url === "/sessions"));
				});
			}
		}
		it("takes a fork without recovery when the recovery file does not exist", async () => {
			const daemon = await daemonForTest();
			const { forkFile, entries } = preparedFork(daemon);
			fs.rmSync(prunedForkRecoveryPath(forkFile));
			const taken = takeWebFork(forkFile);
			assert.ok("entries" in taken && taken.entries.length === entries.length);
			assert.equal(taken.recovery, undefined);
			assert.ok(!fs.existsSync(forkFile));
		});
		for (const scenario of ["empty", "foreign file", "cleanup failure"] as const) {
			it(`removes the forks directory a failed open of the parent created, ${scenario}`, async () => {
				const daemon = await daemonForTest();
				const context = forkingContext(daemon);
				const foreign = path.join(forksDirOf(daemon), "other.jsonl");
				const openSession = (_file: string, sessionDir?: string) => {
					fs.mkdirSync(sessionDir!, { recursive: true });
					if (scenario === "foreign file") fs.writeFileSync(foreign, "other call");
					throw new Error("EIO open parent");
				};
				const broken = { ...context, sessionManager: { ...context.sessionManager, openSession } } as unknown as ExtensionContext;
				const rmdir = fsDefault.rmdirSync;
				fsDefault.rmdirSync = ((target, options) => {
					if (scenario === "cleanup failure" && String(target) === forksDirOf(daemon)) throw new Error("EIO directory");
					return rmdir(target, options);
				}) as typeof rmdir;
				syncBuiltinESMExports();
				try {
					await asDaemonProcess(daemon, async () => {
						const result = await launchingExecutor(daemon).execute("open", { agent: "worker", task: "Task: work", context: "fork", async: false }, undefined, undefined, broken);
						const text = resultText(result);
						assert.equal(result.isError, true);
						assert.match(text, /EIO open parent/);
						if (scenario === "cleanup failure") assert.ok(text.includes(`Could not remove the directory: ${forksDirOf(daemon)} (EIO directory)`), text);
					});
				} finally {
					fsDefault.rmdirSync = rmdir;
					syncBuiltinESMExports();
				}
				assert.ok(!daemon.requests.some((entry) => entry.url === "/sessions"));
				assert.equal(fs.existsSync(forksDirOf(daemon)), scenario !== "empty");
				assert.equal(fs.existsSync(foreign), scenario === "foreign file");
			});
		}
		for (const spelling of ["the same", "dot segment", "relative", "symlink", "unknown before the call"] as const) {
			it(`never removes the parent's file when the fork fails before the file changes, ${spelling}`, async () => {
				const daemon = await daemonForTest();
				const context = forkingContext(daemon);
				const parent = parentFile(daemon);
				const before = fs.readFileSync(parent, "utf8");
				const link = path.join(daemon.root, "parent-link.jsonl");
				fs.symlinkSync(parent, link);
				const spelled = {
					"the same": parent,
					"dot segment": `${path.dirname(parent)}/./${path.basename(parent)}`,
					relative: path.relative(process.cwd(), parent),
					symlink: link,
					"unknown before the call": link,
				}[spelling];
				let calls = 0;
				const openSession = () => ({
					getSessionFile: () => {
						if (spelling === "unknown before the call" && calls++ === 0) throw new Error("no file yet");
						return spelled;
					},
					createBranchedSession: () => { throw new Error("ENOSPC before the file changed"); },
				});
				const broken = { ...context, sessionManager: { ...context.sessionManager, openSession } } as unknown as ExtensionContext;
				await asDaemonProcess(daemon, async () => {
					const result = await launchingExecutor(daemon).execute("same", { agent: "worker", task: "Task: work", context: "fork", async: false }, undefined, undefined, broken);
					assert.equal(result.isError, true);
					assert.match(resultText(result), /ENOSPC before the file changed/);
				});
				assert.equal(fs.readFileSync(parent, "utf8"), before, "the file of the parent is untouched");
				assert.ok(fs.existsSync(link));
			});
		}
		describe("/subagents-web result of a fork child", () => {
			const message = (id: string, text: string) => JSON.stringify({ type: "message", id, parentId: null, timestamp: "2026-11-08T00:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text }] } });
			/** The child's reply to `result` when its file holds `lines` after the header (`POLICY` stands for its own policy line). */
			const resultOf = async (lines: string[], end = "\n") => {
				const daemon = await daemonForTest();
				daemon.onOpen = readyOnOpen(daemon);
				const owner = {};
				const ctx = managementContext(daemon);
				let reply = "";
				await asDaemonProcess(daemon, async () => {
					const factory = webChildSessionFactoryFor(owner, ctx, { appendEntry() {} } as never);
					assert.ok(factory);
					const child = await factory.startAwaited(launch(daemon), { report: {} });
					const file = readWebChildLedger(child.sessionId)!.sessionFile;
					const own = fs.readFileSync(file, "utf8").split("\n").filter((line) => line.trim());
					const policy = own.find((line) => line.includes(WEB_CHILD_POLICY_TYPE))!;
					assert.ok(policy);
					const entry = JSON.parse(policy);
					const { digest: _digest, schemaVersion: _schema, piVersion: _version, ...body } = entry.data;
					const ancestor = JSON.stringify({ ...entry, data: createWebChildPolicy({ ...body, runId: "ancestor" }) });
					fs.writeFileSync(file, `${[own[0]!, ...lines.map((line) => line === "POLICY" ? policy : line === "ANCESTOR" ? ancestor : line)].join("\n")}${end}`);
					reply = await runWebSlashCommand({} as never, owner, `result ${child.sessionId}`, ctx).catch((error: Error) => `failed: ${error.message}`);
					await child.dispose();
					publishWebCompanionState(child.sessionId, undefined);
				});
				return reply;
			};
			it("shows no answer of the parent's copied history when the child's file has no policy", async () => {
				assert.match(await resultOf([message("p1", "PARENT ANSWER")]), /no saved assistant answer yet/);
			});
			it("shows no answer when the policy line is unreadable", async () => {
				const reply = await resultOf([message("p1", "PARENT ANSWER"), `{"type":"custom","customType":"${WEB_CHILD_POLICY_TYPE}","da`]);
				assert.match(reply, /no saved assistant answer yet/);
				assert.ok(!reply.includes("PARENT ANSWER"));
			});
			it("shows no answer of a policy-less file even when an answer follows the broken line", async () => {
				const reply = await resultOf([message("p1", "PARENT ANSWER"), "{broken policy", message("c1", "CHILD ANSWER")]);
				assert.match(reply, /no saved assistant answer yet/);
			});
			it("shows only the answer after the child's policy", async () => {
				const reply = await resultOf([message("p1", "PARENT ANSWER"), "POLICY", message("c1", "CHILD ANSWER")]);
				assert.match(reply, /CHILD ANSWER/);
				assert.ok(!reply.includes("PARENT ANSWER"));
			});
			const damagedFailure = /^failed: the session file is damaged, a line that may hold the last answer is not JSON: \S+\.jsonl$/;
			it("names the damaged file instead of an earlier answer when a line after it is damaged", async () => {
				const history = ["POLICY", message("c1", "EARLIER ANSWER"), `{"type":"message","id":"c2","message":{"role":"assist`];
				for (const end of ["\n", ""]) assert.match(await resultOf(history, end), damagedFailure, JSON.stringify(end));
			});
			it("shows the answer that follows a damaged line", async () => {
				assert.match(await resultOf(["POLICY", "{broken", message("c1", "CHILD ANSWER")]), /CHILD ANSWER/);
			});
			it("names the damaged file when a line after the policy is damaged and there is no answer", async () => {
				assert.match(await resultOf([message("p1", "PARENT ANSWER"), "POLICY", "{broken"]), damagedFailure);
			});
			it("shows no answer of the parent's history for a child that has not answered yet", async () => {
				assert.match(await resultOf([message("p1", "PARENT ANSWER"), "POLICY"]), /no saved assistant answer yet/);
			});
			it("requires the child's own policy even when copied history contains an ancestor policy", async () => {
				const history = ["ANCESTOR", message("p1", "PARENT ANSWER")];
				for (const suffix of [[], [`{"type":"custom","customType":"${WEB_CHILD_POLICY_TYPE}","data":`]]) {
					const reply = await resultOf([...history, ...suffix]);
					assert.match(reply, /no saved assistant answer yet/);
					assert.ok(!reply.includes("PARENT ANSWER"));
				}
				const reply = await resultOf([...history, "POLICY", message("c1", "CHILD ANSWER")]);
				assert.match(reply, /CHILD ANSWER/);
				assert.ok(!reply.includes("PARENT ANSWER"));
			});
			it("counts only the answers after the last policy when the parent is itself a PI WEB child", async () => {
				const parentPolicy = JSON.stringify({ type: "custom", customType: WEB_CHILD_POLICY_TYPE, id: "pp", parentId: null, timestamp: "2026-11-08T00:00:01.000Z", data: {} });
				const history = [message("g1", "GRANDPARENT ANSWER"), parentPolicy, message("p1", "PARENT ANSWER")];
				assert.match(await resultOf([...history, "POLICY"]), /no saved assistant answer yet/);
				const reply = await resultOf([...history, "POLICY", message("c1", "CHILD ANSWER")]);
				assert.match(reply, /CHILD ANSWER/);
				assert.ok(!reply.includes("PARENT ANSWER") && !reply.includes("GRANDPARENT ANSWER"));
			});
		});
		it("refuses a pruned fork whose summary model is unavailable before any child exists", async () => {
			const daemon = await daemonForTest();
			daemon.onOpen = readyOnOpen(daemon);
			await asDaemonProcess(daemon, async () => {
				const executor = launchingExecutor(daemon, { config: { forkContext: { mode: "pruned", model: "faux/summary" } } });
				const ctx = forkingContext(daemon);
				ctx.modelRegistry = { getAvailable: () => [], find: () => undefined } as never;
				const result = await executor.execute("pruned", { agent: "worker", task: "Task: work", context: "fork", async: false }, undefined, undefined, ctx);
				assert.equal(result.isError, true);
				assert.match(resultText(result), /Pruned fork model 'faux\/summary'/);
			});
			assert.ok(!daemon.requests.some((entry) => entry.url === "/sessions"), "PI WEB never learns of a child");
			assert.deepEqual(daemon.claims, []);
			assert.ok(!fs.existsSync(forksDirOf(daemon)), "no fork is left");
		});
	});

	it("stops a tracked child whose acceptance got no answer and leaves one PI WEB refused alone", async () => {
		const cases: { name: string; script: (daemon: ScriptedDaemon) => void; stopped: boolean }[] = [
			{ name: "no answer", script: (daemon) => { daemon.dropAccept = true; }, stopped: true },
			{ name: "HTTP 500", script: (daemon) => { daemon.refuseAccept = { status: 500, body: { error: "boom" } }; }, stopped: true },
			{ name: "another id", script: (daemon) => { daemon.refuseAccept = { status: 200, body: { id: "another", path: "/elsewhere" } }; }, stopped: true },
			{ name: "HTTP 400", script: (daemon) => { daemon.refuseAccept = { status: 400, body: { error: "refused" } }; }, stopped: false },
		];
		for (const scenario of cases) {
			const daemon = await daemonForTest();
			daemon.onOpen = readyOnOpen(daemon);
			scenario.script(daemon);
			const request = launch(daemon);
			const file = (request.storage as { sessionFile: string }).sessionFile;
			await assert.rejects(factoryFor(daemon).startAsync(request, { task: "Task: do it", report: {} }), /PI WEB hosting: /, scenario.name);
			const sessionId = path.basename(file).split("_")[1]!.replace(/\.jsonl$/, "");
			const stops = daemon.requests.filter((entry) => entry.method === "POST" && entry.url === `/sessions/${sessionId}/stop`);
			assert.equal(stops.length, scenario.stopped ? 1 : 0, scenario.name);
			assert.equal(fs.existsSync(file), scenario.stopped, scenario.name);
			assert.equal(readWebChildLedger(sessionId)?.state, "failed", scenario.name);
			assert.ok(!daemon.requests.some((entry) => entry.url.endsWith("/prompt")), scenario.name);
		}
	});

	it("starts an asynchronous child as a tracked, labelled session and lets go of it once it accepted the task", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		let observed = 0;
		daemon.onObserve = () => { observed++; };
		daemon.onPrompt = (sessionId, body) => setImmediate(() => { claim(sessionId, body.text); });
		const factory = factoryFor(daemon);
		const started = await factory.startAsync(launch(daemon), {
			task: "Task: do it",
			report: { outputPath: path.join(daemon.root, "out.md"), acceptance: { level: "none" }, stagedIndexBaseline: undefined },
		});
		const accept = daemon.requests.find((entry) => entry.url === "/sessions");
		assert.deepEqual(accept?.body, { cwd: daemon.root, sessionFile: started.sessionFile, tracked: true, label: "worker, pi-subagents run run-1" });
		const prompt = daemon.requests.find((entry) => entry.url.endsWith("/prompt"));
		assert.equal(webChildInputText(String(prompt?.body?.text)), "Task: do it");
		assert.equal(started.runId, "run-1");
		assert.equal(started.agent, "worker");
		assert.equal(readWebChildLedger(started.sessionId)?.mode, "async");
		const entries = fs.readFileSync(started.sessionFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
		const verified = verifyWebChildPolicy(findWebChildPolicyEntry(entries));
		assert.ok("policy" in verified);
		const { launchRequestId, ...reportBody } = verified.policy.asyncReport ?? {};
		assert.deepEqual(reportBody, { outputPath: path.join(daemon.root, "out.md"), acceptance: { level: "none" } });
		assert.equal(String(prompt?.body?.text).match(/pi-subagents-request:([a-zA-Z0-9-]+)/)?.[1], launchRequestId, "the policy names the request that carries the task");
		assert.equal(webChildChannel(started.sessionId).listeners.size, 0, "nothing observes the child any more");
		assert.equal(factory.children.size, 0);
		assert.equal(observed, 1);
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.ok(!daemon.requests.some((entry) => entry.url.endsWith("/abort") || entry.url.endsWith("/stop")), "letting go neither aborts nor stops the accepted request");
		publishWebCompanionState(started.sessionId, undefined);
	});

	it("claims the work period before PI WEB can open the file, also when it opens it inside the accepting request", async () => {
		const daemon = await daemonForTest();
		daemon.openBeforeReply = true;
		daemon.onOpen = readyOnOpen(daemon);
		const hooks = [{ name: "structured-output", factory: () => {} }];
		const child = await factoryFor(daemon).create(launch(daemon, { hooks }));
		try {
			assert.deepEqual(daemon.claims.map((entry) => [entry.sessionId, entry.state]), [[child.sessionId, "awaiting"]]);
			assert.equal(daemon.claims[0]?.requestsBefore, daemon.requests.findIndex((entry) => entry.url === "/sessions"), "the claim precedes the request that accepts the file");
			assert.equal(readWebChildLedger(child.sessionId)?.mode, "async");
		} finally { await child.dispose(); }
		publishWebCompanionState(child.sessionId, undefined);
	});

	it("creates no child when the claim of its work period cannot be recorded", async () => {
		const daemon = await daemonForTest();
		daemon.failClaim = (state) => state === "awaiting" ? new Error("the parent session cannot append the claim") : undefined;
		const request = launch(daemon);
		const file = (request.storage as { sessionFile: string }).sessionFile;
		await assert.rejects(factoryFor(daemon).create(request), /the parent session cannot append the claim/);
		assert.ok(!daemon.requests.some((entry) => entry.url === "/sessions"), "PI WEB is not asked to accept the file");
		assert.equal(fs.existsSync(file), false);
		assert.equal(readWebChildLedger(path.basename(file).split("_")[1]!.replace(/\.jsonl$/, "")), undefined);
	});

	it("marks the child failed and releases the claim when its session file cannot be prepared", () => withOwnAgentDir(async () => {
		const daemon = await daemonForTest();
		const request = launch(daemon, { hooks: [{ name: "structured-output", factory: () => {} }] });
		const file = (request.storage as { sessionFile: string }).sessionFile;
		const sessionId = path.basename(file).split("_")[1]!.replace(/\.jsonl$/, "");
		const link = fsDefault.linkSync;
		try {
			fsDefault.linkSync = ((from, to) => {
				if (String(to) === file) throw Object.assign(new Error("session file denied"), { code: "ENOSPC" });
				return link(from, to);
			}) as typeof link;
			syncBuiltinESMExports();
			await assert.rejects(factoryFor(daemon).create(request), /PI WEB hosting: .*\(ENOSPC\)/);
		} finally { fsDefault.linkSync = link; syncBuiltinESMExports(); }
		assert.deepEqual(daemon.claims.map((entry) => entry.state), ["awaiting", "released"], "PI WEB never learned of the child, so its claim is released");
		assert.equal(readWebChildLedger(sessionId)?.state, "failed");
		assert.equal(fs.existsSync(file), false);

		const unwritable = await daemonForTest();
		const ledgerDir = webChildLedgerDir();
		const saved = `${ledgerDir}.saved-${process.pid}`;
		const hadDir = fs.existsSync(ledgerDir);
		if (hadDir) fs.renameSync(ledgerDir, saved);
		unwritable.failClaim = (state) => {
			if (state === "awaiting") fs.writeFileSync(ledgerDir, "");
			return undefined;
		};
		try {
			const blocked = launch(unwritable);
			await assert.rejects(factoryFor(unwritable).create(blocked), /EEXIST|ENOTDIR/);
			assert.deepEqual(unwritable.claims.map((entry) => entry.state), ["awaiting", "released"], "a child whose first ledger cannot be written was never accepted either");
			assert.ok(!unwritable.requests.some((entry) => entry.url === "/sessions"), "PI WEB is not asked to accept the file");
		} finally {
			fs.rmSync(ledgerDir, { force: true });
			if (hadDir) fs.renameSync(saved, ledgerDir);
		}
	}));

	it("does not abort an asynchronous child that claimed its task while the answer to the prompt is still pending", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		daemon.promptDelayMs = 300;
		daemon.onPromptArrival = (sessionId, body) => { claim(sessionId, body.text); };
		const factory = factoryFor(daemon);
		const starting = factory.startAsync(launch(daemon), { task: "Task: do it", report: {} });
		for (let attempt = 0; attempt < 100 && !daemon.requests.some((entry) => entry.url.endsWith("/prompt")); attempt++) await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal((await starting).runId, "run-1", "the launch returns at the claim, without the answer to the prompt");
		assert.equal(factory.children.size, 0, "the claimed child is not held by the launch any more");
		await factory.dispose();
		assert.deepEqual(daemon.requests.filter((entry) => entry.url.endsWith("/abort") || entry.url.endsWith("/stop")), [], "closing the parent leaves the claimed task running");
		const channel = webChildChannel((await starting).sessionId);
		for (let attempt = 0; attempt < 100 && channel.listeners.size > 0; attempt++) await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(channel.listeners.size, 0, "nothing observes the child once the answer to the prompt came");
		publishWebCompanionState((await starting).sessionId, undefined);
	});

	it("fails an asynchronous launch by the run timeout when the child never accepted the task", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		daemon.promptDelayMs = 1500;
		const request = launch(daemon);
		const sessionId = path.basename((request.storage as { sessionFile: string }).sessionFile).split("_")[1]!.replace(/\.jsonl$/, "");
		await assert.rejects(
			factoryFor(daemon).startAsync(request, { task: "Task: do it", report: { timeoutMs: 200, deadlineAt: Date.now() + 200 } }),
			(error: Error) => error.message === "Subagent timed out after 200ms.",
		);
		assert.ok(await requestSent(daemon, `/sessions/${sessionId}/abort`), "the request that may have reached the child is aborted");
		assert.ok(await requestSent(daemon, `/sessions/${sessionId}/stop`), "the child that never worked is stopped");
		assert.equal(readWebChildLedger(sessionId)?.state, "failed");
		assert.equal(readWebChildLedger(sessionId)?.error, "Subagent timed out after 200ms.");
		publishWebCompanionState(sessionId, undefined);
	});

	it("still fails an asynchronous launch by the run timeout after the parent closed before the child accepted the task", { timeout: 20_000 }, async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		daemon.promptDelayMs = 1500;
		const request = launch(daemon);
		const sessionId = path.basename((request.storage as { sessionFile: string }).sessionFile).split("_")[1]!.replace(/\.jsonl$/, "");
		const factory = factoryFor(daemon);
		const starting = factory.startAsync(request, { task: "Task: do it", report: { timeoutMs: 300, deadlineAt: Date.now() + 300 } });
		const outcome = assert.rejects(starting, (error: Error) => error.message === "Subagent timed out after 300ms.");
		for (let attempt = 0; attempt < 100 && !daemon.requests.some((entry) => entry.url.endsWith("/prompt")); attempt++) await new Promise((resolve) => setTimeout(resolve, 10));
		await factory.dispose();
		assert.ok(!daemon.requests.some((entry) => entry.url.endsWith("/abort") || entry.url.endsWith("/stop")), "closing the parent alone cancels nothing");
		await outcome;
		assert.ok(await requestSent(daemon, `/sessions/${sessionId}/abort`), "the request that may have reached the child is aborted");
		assert.ok(await requestSent(daemon, `/sessions/${sessionId}/stop`), "the child that never worked is stopped");
		assert.equal(readWebChildLedger(sessionId)?.state, "failed");
		assert.equal(readWebChildLedger(sessionId)?.error, "Subagent timed out after 300ms.");
		publishWebCompanionState(sessionId, undefined);
	});

	it("cancels the launch of a child whose task did not reach it: the child is stopped and its ledger fails, waiting or not", async () => {
		for (const kind of ["awaited", "asynchronous"]) {
			const daemon = await daemonForTest();
			const ready = readyOnOpen(daemon);
			// Like the real companion, it lets a request that no claim won be cancelled, so the failed POST refuses it.
			daemon.onOpen = (sessionId, file) => {
				ready(sessionId, file);
				const handle = webChildChannel(sessionId).companion;
				if (handle) handle.cancelRequest = () => true;
			};
			daemon.promptStatus = 500;
			const request = launch(daemon);
			const sessionId = path.basename((request.storage as { sessionFile: string }).sessionFile).split("_")[1]!.replace(/\.jsonl$/, "");
			const factory = factoryFor(daemon);
			await assert.rejects(async () => {
				if (kind === "awaited") await (await factory.startAwaited(request, { report: {} })).prompt("Task: do it");
				else await factory.startAsync(request, { task: "Task: do it", report: {} });
			}, /PI WEB prompt failed: .*prompt refused by PI WEB/, kind);
			assert.ok(await requestSent(daemon, `/sessions/${sessionId}/stop`), `${kind}: the child that never got its task is stopped`);
			assert.equal(readWebChildLedger(sessionId)?.state, "failed", kind);
			assert.match(String(readWebChildLedger(sessionId)?.error), /prompt refused by PI WEB/, kind);
			publishWebCompanionState(sessionId, undefined);
		}
	});

	describe("the run limit of a launch covers everything up to the claim of its task", () => {
		const limit = (ms: number) => ({ timeoutMs: ms, deadlineAt: Date.now() + ms });
		const timedOut = (ms: number) => `Subagent timed out after ${ms}ms.`;
		const sessionIdFor = (request: ChildSessionLaunch) => path.basename((request.storage as { sessionFile: string }).sessionFile).split("_")[1]!.replace(/\.jsonl$/, "");
		const stopped = (daemon: ScriptedDaemon, sessionId: string) => requestSent(daemon, `/sessions/${sessionId}/stop`);
		/** An asynchronous child is not claimed; the result of the limit reaches a waiting call, so PI WEB must not wake the parent. */
		const assertMarks = (daemon: ScriptedDaemon, sessionId: string, kind: string, message: string): void => {
			assert.deepEqual(daemon.claims.filter((entry) => entry.sessionId === sessionId).map((entry) => entry.state), kind === "awaited" ? ["awaiting", "returned"] : [], message);
		};
		/** `send` is what hands a waiting child its task, which an asynchronous launch does while it is created. */
		interface Launched { send(): Promise<void>; finish(): Promise<void> }
		const starters: Record<string, (daemon: ScriptedDaemon, request: ChildSessionLaunch, report: object) => Promise<Launched>> = {
			awaited: async (daemon, request, report) => {
				const session = await factoryFor(daemon).startAwaited(request, { report });
				return { send: () => session.prompt("Task: do it"), finish: () => session.dispose() };
			},
			asynchronous: async (daemon, request, report) => {
				await factoryFor(daemon).startAsync(request, { task: "Task: do it", report });
				return { send: async () => undefined, finish: async () => undefined };
			},
		};
		/** The records of a failed cleanup of the child that the factory wrote to the log. */
		const cleanupLog = (logged: ReturnType<typeof mock.method>, sessionId: string, route: "abort" | "stop") => logged.mock.calls.map((call) => call.arguments.map(String).join(" ")).filter((text) => text.includes("[pi-subagents]") && text.includes(sessionId) && text.includes(`/sessions/${sessionId}/${route}`));
		const logWaited = async (logged: ReturnType<typeof mock.method>, sessionId: string, route: "abort" | "stop", count: number): Promise<boolean> => {
			for (let attempt = 0; attempt < 200 && cleanupLog(logged, sessionId, route).length < count; attempt++) await new Promise((resolve) => setTimeout(resolve, 20));
			await new Promise((resolve) => setTimeout(resolve, 100));
			return cleanupLog(logged, sessionId, route).length === count;
		};
		const endedByLimitQuickly = async (daemon: ScriptedDaemon, start: (daemon: ScriptedDaemon, request: ChildSessionLaunch, report: object) => Promise<Launched>, request: ChildSessionLaunch, ms: number): Promise<void> => {
			const begun = Date.now();
			await assert.rejects(async () => {
				const started = await start(daemon, request, limit(ms));
				await started.send();
			}, (error: Error) => error.message === timedOut(ms));
			assert.ok(Date.now() - begun < ms + 700, `the call ended at the limit, not with the cleanup (${Date.now() - begun}ms)`);
		};
		for (const check of ["first", "second"] as const) {
			it(`ends a launch at the limit while the ${check} check of the parent's file fails`, async () => {
				const daemon = await daemonForTest();
				const parentSessionFile = path.join(daemon.root, "2026-11-09T00-00-00-000Z_slow.jsonl");
				let persisted = 0;
				const factory = createWebChildSessionFactory({
					daemon: createPiWebDaemonForTest(daemon.root, daemon.endpoint),
					parentSessionFile, parentSessionId: "slow", parentCwd: daemon.root,
					claim: () => {},
					persistParent: () => {
						persisted += 1;
						fs.writeFileSync(parentSessionFile, `${JSON.stringify({ type: "session", version: 3, id: "slow", cwd: daemon.root })}\n`);
					},
				});
				const request = launch(daemon);
				const original = fs.statSync;
				let checks = 0;
				// The first check fails twice and then finds no file; the second one fails on every attempt.
				fsDefault.statSync = ((file: fs.PathLike, options?: never) => {
					if (file === parentSessionFile && (check === "first" ? checks++ < 2 : persisted > 0 && ++checks > 0)) {
						throw Object.assign(new Error("EIO"), { code: "EIO" });
					}
					return original(file, options);
				}) as typeof fs.statSync;
				syncBuiltinESMExports();
				const logged = mock.method(console, "error", () => {});
				try {
					await assert.rejects(factory.startAsync(request, { task: "Task: do it", report: limit(5) }), (error: Error) => error.message === timedOut(5));
					// The abandoned check goes through its ladder of waits.
					await new Promise((resolve) => setTimeout(resolve, 200));
					assert.ok(checks >= 2, "the check failed past the limit");
					assert.equal(persisted, check === "first" ? 0 : 1);
					assert.equal(readWebChildLedger(sessionIdFor(request)), undefined);
					assert.ok(!daemon.requests.some((entry) => entry.url === "/sessions"));
				} finally {
					logged.mock.restore();
					fsDefault.statSync = original;
					syncBuiltinESMExports();
				}
			});
		}
		for (const [kind, start] of Object.entries(starters)) {
			for (const written of ["ledger", "session file"]) {
				it(`asks PI WEB for no child when the limit of an ${kind} launch passes while its ${written} is written`, async () => {
					const daemon = await daemonForTest();
					daemon.onOpen = readyOnOpen(daemon);
					const request = launch(daemon);
					const sessionId = sessionIdFor(request);
					const { sessionFile } = request.storage as { sessionFile: string };
					const target = written === "ledger" ? path.join(webChildLedgerDir(), `${sessionId}.json`) : sessionFile;
					const report = limit(1000);
					const rename = fsDefault.renameSync;
					const link = fsDefault.linkSync;
					let writes = 0;
					// The write holds the thread past the limit, so no timer can end the launch before the request.
					const outlast = (to: unknown): void => {
						if (to === target && writes++ === 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, report.deadlineAt - Date.now() + 10);
					};
					try {
						fsDefault.renameSync = ((from, to) => { outlast(to); rename(from, to); }) as typeof rename;
						fsDefault.linkSync = ((from, to) => { outlast(to); link(from, to); }) as typeof link;
						syncBuiltinESMExports();
						await assert.rejects(start(daemon, request, report), (error: Error) => error.message === timedOut(1000));
					} finally { fsDefault.renameSync = rename; fsDefault.linkSync = link; syncBuiltinESMExports(); }
					// A request sent past the limit would reach PI WEB by now.
					await new Promise((resolve) => setTimeout(resolve, 200));
					assert.ok(writes > 0, "the limit passed during the write");
					assert.ok(!daemon.requests.some((entry) => entry.url === "/sessions"), "PI WEB is not asked for the child");
					assert.equal(readWebChildLedger(sessionId)?.state, "failed");
					assert.equal(readWebChildLedger(sessionId)?.error, timedOut(1000));
					assert.equal(fs.existsSync(sessionFile), false);
					assert.deepEqual(daemon.claims.map((entry) => entry.state), kind === "awaited" ? ["awaiting", "released"] : []);
				});
			}
		}
		for (const [kind, start] of Object.entries(starters)) {
			it(`ends an ${kind} launch at the limit while PI WEB is still accepting the child`, async () => {
				const daemon = await daemonForTest();
				daemon.onOpen = readyOnOpen(daemon);
				daemon.acceptDelayMs = 1500;
				const request = launch(daemon);
				const sessionId = sessionIdFor(request);
				const begun = Date.now();
				await assert.rejects(start(daemon, request, limit(600)), (error: Error) => error.message === timedOut(600));
				assert.ok(Date.now() - begun < 900, `the launch ended at the limit, not with the answer of PI WEB (${Date.now() - begun}ms)`);
				assert.ok(await stopped(daemon, sessionId), "the child PI WEB may be opening is stopped");
				assert.equal(readWebChildLedger(sessionId)?.state, "failed");
				assert.equal(readWebChildLedger(sessionId)?.error, timedOut(600));
				assertMarks(daemon, sessionId, kind, "the limit returned its result to the call, also when PI WEB answers later");
				publishWebCompanionState(sessionId, undefined);
			});
			it(`ends an ${kind} launch at the limit while the companion has not confirmed the child`, async () => {
				const daemon = await daemonForTest();
				const ready = readyOnOpen(daemon);
				const timers: ReturnType<typeof setTimeout>[] = [];
				daemon.onOpen = (sessionId, file) => { timers.push(setTimeout(() => ready(sessionId, file), 1500)); };
				const request = launch(daemon);
				const sessionId = sessionIdFor(request);
				const begun = Date.now();
				try {
					await assert.rejects(start(daemon, request, limit(600)), (error: Error) => error.message === timedOut(600));
					assert.ok(Date.now() - begun < 900, `the launch ended at the limit, not with the confirmation (${Date.now() - begun}ms)`);
					assert.ok(await stopped(daemon, sessionId), "the child that never confirmed is stopped");
					assert.equal(readWebChildLedger(sessionId)?.error, timedOut(600));
					assertMarks(daemon, sessionId, kind, "the limit returned its result to the call");
				} finally {
					for (const timer of timers) clearTimeout(timer);
					publishWebCompanionState(sessionId, undefined);
				}
			});
			it(`does not wait for the answer of PI WEB to a task of an ${kind} launch the child has not accepted when the limit passes`, async () => {
				const daemon = await daemonForTest();
				daemon.onOpen = readyOnOpen(daemon);
				daemon.promptDelayMs = 1500;
				const request = launch(daemon);
				const sessionId = sessionIdFor(request);
				const begun = Date.now();
				await assert.rejects(async () => {
					const started = await start(daemon, request, limit(600));
					await started.send();
				}, (error: Error) => error.message === timedOut(600));
				assert.ok(Date.now() - begun < 1000, `the call ended at the limit, not with the answer to the prompt (${Date.now() - begun}ms)`);
				assert.ok(await stopped(daemon, sessionId), "the child that never worked is stopped");
				assertMarks(daemon, sessionId, kind, "the limit returned its result to the call");
				publishWebCompanionState(sessionId, undefined);
			});
			it(`ends an ${kind} launch at the limit without waiting for slow answers to the cleanup of PI WEB`, async () => {
				const daemon = await daemonForTest();
				const ready = readyOnOpen(daemon);
				const timers: ReturnType<typeof setTimeout>[] = [];
				daemon.cleanupDelayMs = 2500;
				for (const scenario of ["unconfirmed", "unaccepted"]) {
					if (scenario === "unconfirmed") daemon.onOpen = (sessionId, file) => { timers.push(setTimeout(() => ready(sessionId, file), 2500)); };
					else {
						daemon.onOpen = ready;
						daemon.promptDelayMs = 2500;
					}
					const request = launch(daemon);
					const sessionId = sessionIdFor(request);
					const begun = Date.now();
					try {
						await assert.rejects(async () => {
							const started = await start(daemon, request, limit(600));
							await started.send();
						}, (error: Error) => error.message === timedOut(600));
						assert.ok(Date.now() - begun < 1500, `${scenario}: the call ended at the limit, not with the answers to the cleanup (${Date.now() - begun}ms)`);
						assert.equal(readWebChildLedger(sessionId)?.state, "failed", scenario);
						assert.equal(readWebChildLedger(sessionId)?.error, timedOut(600), scenario);
						assert.ok(await stopped(daemon, sessionId), `${scenario}: the child is still stopped`);
					} finally {
						for (const timer of timers) clearTimeout(timer);
						publishWebCompanionState(sessionId, undefined);
					}
				}
			});
			it(`ends an ${kind} launch at the limit when the companion refused the child and the stop answers late`, async () => {
				const logged = mock.method(console, "error", () => undefined);
				const daemon = await daemonForTest();
				daemon.onOpen = (sessionId) => { publishWebCompanionState(sessionId, companion(daemon, sessionId, { kind: "failed", reason: "refused by the test" })); };
				daemon.cleanupDelayMs = 2500;
				const request = launch(daemon);
				const sessionId = sessionIdFor(request);
				try {
					await endedByLimitQuickly(daemon, start, request, 600);
					assert.equal(readWebChildLedger(sessionId)?.state, "failed");
					assert.ok(await stopped(daemon, sessionId), "the child is still stopped, in the background");
					assertMarks(daemon, sessionId, kind, "the limit returned its result to the call");
				} finally {
					logged.mock.restore();
					publishWebCompanionState(sessionId, undefined);
				}
			});
			it(`logs the failed abort of the task of an ${kind} launch ended by the limit, though the stop succeeds`, async () => {
				const logged = mock.method(console, "error", () => undefined);
				const daemon = await daemonForTest();
				daemon.onOpen = readyOnOpen(daemon);
				daemon.promptDelayMs = 1500;
				daemon.cleanupAnswer = (action) => action === "abort" ? 500 : undefined;
				const request = launch(daemon);
				const sessionId = sessionIdFor(request);
				try {
					await endedByLimitQuickly(daemon, start, request, 600);
					assert.ok(await stopped(daemon, sessionId), "the child is stopped");
					assert.ok(await logWaited(logged, sessionId, "abort", 1), "the failed abort is logged");
					assert.match(cleanupLog(logged, sessionId, "abort")[0]!, /abort refused by PI WEB/);
					assert.equal(cleanupLog(logged, sessionId, "stop").length, 0, "the successful stop is not logged");
				} finally {
					logged.mock.restore();
					publishWebCompanionState(sessionId, undefined);
				}
			});
			it(`logs the refused stop of the child of an ${kind} launch ended by the limit`, async () => {
				const logged = mock.method(console, "error", () => undefined);
				const daemon = await daemonForTest();
				daemon.onOpen = readyOnOpen(daemon);
				daemon.promptDelayMs = 1500;
				daemon.cleanupAnswer = (action) => action === "stop" ? 500 : undefined;
				const request = launch(daemon);
				const sessionId = sessionIdFor(request);
				try {
					await endedByLimitQuickly(daemon, start, request, 600);
					assert.ok(await logWaited(logged, sessionId, "stop", 1), "the refused stop is logged");
					assert.match(cleanupLog(logged, sessionId, "stop")[0]!, /stop refused by PI WEB/);
					assert.equal(cleanupLog(logged, sessionId, "abort").length, 0, "the successful abort is not logged");
				} finally {
					logged.mock.restore();
					publishWebCompanionState(sessionId, undefined);
				}
			});
			it(`logs the stop of the child of an ${kind} launch ended by the limit that fails with an exception of the request`, async () => {
				const logged = mock.method(console, "error", () => undefined);
				const daemon = await daemonForTest();
				daemon.onOpen = readyOnOpen(daemon);
				daemon.promptDelayMs = 1500;
				daemon.cleanupAnswer = (action) => action === "stop" ? "drop" : undefined;
				const request = launch(daemon);
				const sessionId = sessionIdFor(request);
				try {
					await endedByLimitQuickly(daemon, start, request, 600);
					assert.ok(await logWaited(logged, sessionId, "stop", 1), "the stop that lost its connection is logged");
					assert.equal(cleanupLog(logged, sessionId, "abort").length, 0, "the successful abort is not logged");
				} finally {
					logged.mock.restore();
					publishWebCompanionState(sessionId, undefined);
				}
			});
			it(`logs the refused stop of a child PI WEB accepts after the limit ended an ${kind} launch`, async () => {
				const logged = mock.method(console, "error", () => undefined);
				const daemon = await daemonForTest();
				daemon.onOpen = readyOnOpen(daemon);
				daemon.acceptDelayMs = 1000;
				daemon.cleanupAnswer = (action, attempt) => action === "stop" && attempt > 1 ? 500 : undefined;
				const request = launch(daemon);
				const sessionId = sessionIdFor(request);
				try {
					await endedByLimitQuickly(daemon, start, request, 600);
					assert.ok(await stopped(daemon, sessionId), "the child PI WEB may be opening is stopped at the limit");
					for (let attempt = 0; attempt < 200 && daemon.requests.filter((entry) => entry.url === `/sessions/${sessionId}/stop`).length < 2; attempt++) await new Promise((resolve) => setTimeout(resolve, 20));
					assert.equal(daemon.requests.filter((entry) => entry.url === `/sessions/${sessionId}/stop`).length, 2, "the child accepted after the limit is stopped again");
					assert.ok(await logWaited(logged, sessionId, "stop", 1), "the refused late stop is logged");
					assert.match(cleanupLog(logged, sessionId, "stop")[0]!, /stop refused by PI WEB/);
				} finally {
					logged.mock.restore();
					publishWebCompanionState(sessionId, undefined);
				}
			});
			it(`leaves an ${kind} launch the child claimed alone when the answer of PI WEB comes after the limit`, async () => {
				const daemon = await daemonForTest();
				daemon.onOpen = readyOnOpen(daemon);
				daemon.promptDelayMs = 900;
				let requestId: string | undefined;
				daemon.onPromptArrival = (sessionId, body) => { requestId = claim(sessionId, body.text); };
				daemon.onPrompt = (sessionId) => setImmediate(() => settle(sessionId, requestId, "completed"));
				const request = launch(daemon);
				const sessionId = sessionIdFor(request);
				const started = await start(daemon, request, limit(600));
				try {
					await started.send();
					assert.deepEqual(daemon.requests.filter((entry) => entry.url.endsWith("/abort") || entry.url.endsWith("/stop")), [], "the accepted task is not cancelled by the limit");
					assert.notEqual(readWebChildLedger(sessionId)?.state, "failed");
				} finally {
					await started.finish();
					publishWebCompanionState(sessionId, undefined);
				}
			});
		}
		it("logs the refused stop of a launch the signal of the call cancelled before the claim", async () => {
			const logged = mock.method(console, "error", () => undefined);
			const daemon = await daemonForTest();
			daemon.onOpen = readyOnOpen(daemon);
			daemon.promptDelayMs = 1500;
			daemon.cleanupAnswer = (action) => action === "stop" ? 500 : undefined;
			const request = launch(daemon);
			const sessionId = sessionIdFor(request);
			const controller = new AbortController();
			try {
				const session = await factoryFor(daemon).startAwaited(request, { report: {}, signal: controller.signal });
				const sending = session.prompt("Task: do it");
				setTimeout(() => controller.abort(), 200);
				await assert.rejects(sending, /cancelled before the child accepted its task/);
				assert.ok(await logWaited(logged, sessionId, "stop", 1), "the refused stop is logged");
				assert.match(cleanupLog(logged, sessionId, "stop")[0]!, /stop refused by PI WEB/);
			} finally {
				logged.mock.restore();
				publishWebCompanionState(sessionId, undefined);
			}
		});
	});

	describe("a child that took its task does not make the call wait for the answer of PI WEB to the request", () => {
		const sessionIdFor = (request: ChildSessionLaunch) => path.basename((request.storage as { sessionFile: string }).sessionFile).split("_")[1]!.replace(/\.jsonl$/, "");
		const lateFailure = (logged: ReturnType<typeof mock.method>, sessionId: string) => logged.mock.calls.map((call) => call.arguments.map(String).join(" ")).filter((text) => text.includes("[pi-subagents]") && text.includes(sessionId) && text.includes(`/sessions/${sessionId}/prompt`) && text.includes("prompt refused by PI WEB"));
		const lateFailureLogged = async (logged: ReturnType<typeof mock.method>, sessionId: string): Promise<number> => {
			for (let attempt = 0; attempt < 300 && lateFailure(logged, sessionId).length === 0; attempt++) await new Promise((resolve) => setTimeout(resolve, 20));
			return lateFailure(logged, sessionId).length;
		};
		const slowErrorOnClaim = async (): Promise<{ daemon: ScriptedDaemon; request: ChildSessionLaunch; sessionId: string }> => {
			const daemon = await daemonForTest();
			daemon.onOpen = readyOnOpen(daemon);
			daemon.promptDelayMs = 2500;
			daemon.promptStatus = 500;
			const request = launch(daemon);
			return { daemon, request, sessionId: sessionIdFor(request) };
		};

		it("returns the id of an asynchronous child as soon as it claims the task and logs the late error of PI WEB", async () => {
			const logged = mock.method(console, "error", () => undefined);
			const { daemon, request, sessionId } = await slowErrorOnClaim();
			daemon.onPromptArrival = (id, body) => { claim(id, body.text); };
			try {
				const begun = Date.now();
				const started = await factoryFor(daemon).startAsync(request, { task: "Task: do it", report: {} });
				assert.equal(started.sessionId, sessionId);
				assert.ok(Date.now() - begun < 1500, `the call did not wait for the answer of PI WEB (${Date.now() - begun}ms)`);
				assert.equal(await lateFailureLogged(logged, sessionId), 1, "the late error is logged");
				assert.deepEqual(daemon.requests.filter((entry) => entry.url.endsWith("/abort") || entry.url.endsWith("/stop")), [], "the claimed task is not cancelled");
				assert.notEqual(readWebChildLedger(sessionId)?.state, "failed");
			} finally {
				logged.mock.restore();
				publishWebCompanionState(sessionId, undefined);
			}
		});

		it("returns the result of a waiting call as soon as the request of the child closed and logs the late error of PI WEB", async () => {
			const logged = mock.method(console, "error", () => undefined);
			const { daemon, request, sessionId } = await slowErrorOnClaim();
			daemon.onPromptArrival = (id, body) => {
				const requestId = claim(id, body.text);
				setTimeout(() => { turn(daemon, id, "the answer"); settle(id, requestId, "completed"); }, 200);
			};
			try {
				const begun = Date.now();
				const session = await factoryFor(daemon).startAwaited(request, { report: {} });
				await session.prompt("Task: do it");
				assert.ok(Date.now() - begun < 1500, `the call did not wait for the answer of PI WEB (${Date.now() - begun}ms)`);
				assert.equal(session.awaited?.launchResult()?.outcome, "completed");
				assert.equal(await lateFailureLogged(logged, sessionId), 1, "the late error is logged");
				assert.deepEqual(daemon.requests.filter((entry) => entry.url.endsWith("/abort") || entry.url.endsWith("/stop")), [], "the outcome is not touched");
				await session.dispose();
			} finally {
				logged.mock.restore();
				publishWebCompanionState(sessionId, undefined);
			}
		});
	});

	it("asks for the queue snapshot of an observed child with its cwd and keeps one connection", async () => {
		const daemon = await daemonForTest();
		let upgrades = 0;
		daemon.onObserve = () => { upgrades++; };
		const events: Record<string, unknown>[] = [];
		const stop = await createPiWebDaemonForTest(daemon.root, daemon.endpoint).observe("child-1", (event) => events.push(event), daemon.root);
		try {
			for (let attempt = 0; attempt < 100 && !events.some((event) => event.type === "status.update"); attempt++) await new Promise((resolve) => setTimeout(resolve, 10));
			await new Promise((resolve) => setTimeout(resolve, 700));
			assert.deepEqual(daemon.requests.filter((entry) => entry.url.startsWith("/sessions/child-1/status")).map((entry) => entry.url), [`/sessions/child-1/status?cwd=${encodeURIComponent(daemon.root)}`]);
			assert.equal(events.filter((event) => event.type === "status.update").length, 1);
			assert.equal(events.filter((event) => event.type === "pi_subagents_observation_interrupted").length, 0, "the snapshot did not close the connection");
			assert.equal(upgrades, 1, "no reconnection");
		} finally { stop(); }
	});

	// Earlier tests leave damaged ledgers in the shared directory, and replies name them.
	it("status, steer, interrupt and bg_wait reach an asynchronous child through its ledger", () => withOwnAgentDir(async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		daemon.onPrompt = (sessionId, body) => setImmediate(() => { claim(sessionId, body.text); });
		const started = await factoryFor(daemon).startAsync(launch(daemon), { task: "Task: go", report: {} });
		await asDaemonProcess(daemon, async () => {
			const executor = managementExecutor(daemon);
			const ctx = managementContext(daemon);
			const textOf = (result: Awaited<ReturnType<typeof executor.execute>>) => String(result.content[0]?.text);
			for (const id of [started.runId, started.sessionId, started.sessionId.slice(0, 12)]) {
				const status = await executor.execute("status", { action: "status", id }, undefined, undefined, ctx);
				assert.ok(!status.isError, textOf(status));
				assert.match(textOf(status), new RegExp(`${started.sessionId} worker \\(run run-1, tracked\\)`));
			}
			assert.match(textOf(await executor.execute("status", { action: "status" }, undefined, undefined, ctx)), /PI WEB children:\n- .* worker \(run run-1, tracked\)/);

			// An idle child gets a new turn, and the tool returns once the child accepted it.
			const continued = await executor.execute("steer", { action: "steer", id: started.sessionId, message: "once more" }, undefined, undefined, ctx);
			assert.ok(!continued.isError, textOf(continued));
			assert.equal(textOf(continued), `Started a new turn of asynchronous PI WEB child ${started.sessionId}; its completion notice wakes you.`);
			assert.equal(readWebChildLedger(started.sessionId)?.mode, "async");

			// Interrupt aborts the turn and leaves the child usable.
			daemon.streaming.set(started.sessionId, true);
			const aborts = daemon.requests.filter((entry) => entry.url.endsWith("/abort")).length;
			const interrupted = await executor.execute("interrupt", { action: "interrupt", id: started.sessionId }, undefined, undefined, ctx);
			assert.ok(!interrupted.isError, textOf(interrupted));
			assert.match(textOf(interrupted), /Aborted the current turn of child/);
			assert.equal(daemon.requests.filter((entry) => entry.url.endsWith("/abort")).length, aborts + 1);
			assert.ok(!daemon.requests.some((entry) => entry.url.endsWith("/stop")));
			const unknown = await executor.execute("interrupt", { action: "interrupt", id: "no-such-run" }, undefined, undefined, ctx);
			assert.equal(textOf(unknown), "No interrupt-capable run found in this session.");

			// bg_wait does not wait for PI WEB children.
			const state = { currentSessionId: "parent", asyncJobs: new Map(), foregroundRuns: new Map(), foregroundControls: new Map() };
			const waited = await waitForSubagents({ id: started.sessionId }, undefined, { state: state as never, webChildren: { owns: (id) => id === started.sessionId } });
			assert.equal(String(waited.content[0]?.text), "bg_wait does not wait for PI WEB children. Call yield_to_subsessions alone and last at the join point; their completion notices wake you.");
		});
		publishWebCompanionState(started.sessionId, undefined);
	}));

	it("stops an asynchronous child whose task was not accepted and reports why", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		// A locked companion answers the input itself: it reports the failure without claiming the request.
		daemon.onPrompt = (sessionId, body) => setImmediate(() => {
			const request = typeof body.text === "string" ? claimWebChildPendingRequest(sessionId, body.text) : undefined;
			publishWebChildEvent(sessionId, { type: "pi_subagents_turn_settled", requestIds: [request?.id], outcome: "failed", error: "the child session is locked" });
		});
		const request = launch(daemon);
		await assert.rejects(factoryFor(daemon).startAsync(request, { task: "Task: do it", report: {} }), /PI WEB hosting: the child session is locked/);
		const sessionId = path.basename((request.storage as { sessionFile: string }).sessionFile).split("_")[1]!.replace(/\.jsonl$/, "");
		assert.equal(readWebChildLedger(sessionId)?.state, "failed");
		assert.ok(daemon.requests.some((entry) => entry.url === `/sessions/${sessionId}/stop`));
		publishWebCompanionState(sessionId, undefined);
	});
	it("puts the run timeout, the tool timeout and the checkpoint of a launch into the policy of its child, a waiting one included", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		daemon.onPrompt = settleOnPrompt(daemon, "done");
		await asDaemonProcess(daemon, async () => {
			const executor = launchingExecutor(daemon);
			const ctx = managementContext(daemon);
			const launched = async (params: Record<string, unknown>) => {
				const result = await executor.execute("timeout", { agent: "worker", task: "Task: work", ...params }, undefined, undefined, ctx);
				assert.ok(!result.isError, String(result.content[0]?.text));
			};
			const before = Date.now();
			await launched({});
			const byDefault = acceptedPolicy(daemon, 0).asyncReport;
			assert.equal(byDefault?.timeoutMs, DEFAULT_ASYNC_TIMEOUT_MS, "without settings the upstream default of an asynchronous run applies");
			assert.ok(byDefault?.deadlineAt !== undefined && byDefault.deadlineAt >= before + DEFAULT_ASYNC_TIMEOUT_MS && byDefault.deadlineAt <= Date.now() + DEFAULT_ASYNC_TIMEOUT_MS, "the deadline counts from the launch");
			await launched({ timeoutMs: 45000 });
			assert.equal(acceptedPolicy(daemon, 1).asyncReport?.timeoutMs, 45000);
			await launched({ maxRuntimeMs: 50000 });
			assert.equal(acceptedPolicy(daemon, 2).asyncReport?.timeoutMs, 50000);
			const waiting = Date.now();
			await launched({ async: false, timeoutMs: 60000 });
			const waited = acceptedPolicy(daemon, 3).asyncReport;
			assert.equal(waited?.timeoutMs, 60000, "a waiting child carries the run timeout as well");
			assert.ok(waited?.deadlineAt !== undefined && waited.deadlineAt >= waiting + 60000 && waited.deadlineAt <= Date.now() + 60000);
			assert.equal(waited?.checkpointBeforeDeadlineMs, undefined);
			assert.equal(waited?.toolTimeoutMs, undefined);
			await launched({ async: false });
			assert.equal(acceptedPolicy(daemon, 4).asyncReport?.timeoutMs, 30 * 60 * 1000, "without settings a waiting child gets the upstream foreground limit");
			await launched({ async: false, timeoutMs: 60000, toolTimeoutMs: 1234, checkpointBeforeDeadlineMs: 5000 });
			const limited = acceptedPolicy(daemon, 5).asyncReport;
			assert.equal(limited?.toolTimeoutMs, 1234);
			assert.equal(limited?.checkpointBeforeDeadlineMs, 5000);
			assert.equal(limited?.acceptanceReportOptional, false);
			await launched({ timeoutMs: 70000, toolTimeoutMs: 4321, checkpointBeforeDeadlineMs: 6000 });
			const background = acceptedPolicy(daemon, 6).asyncReport;
			assert.deepEqual([background?.toolTimeoutMs, background?.checkpointBeforeDeadlineMs], [4321, 6000]);
		});
	});

	it("removes the structured output directory of an asynchronous launch while the child still gets its schema", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		daemon.onPrompt = settleOnPrompt(daemon, "done");
		const tmp = fs.mkdtempSync(path.join(daemon.root, "tmp-"));
		const savedTmp = process.env.TMPDIR;
		process.env.TMPDIR = tmp;
		const schema = { type: "object", properties: { answer: { type: "number" } }, required: ["answer"] };
		const leftovers = () => fs.readdirSync(tmp).filter((name) => name.startsWith("pi-subagent-structured-"));
		try {
			await asDaemonProcess(daemon, async () => {
				const executor = launchingExecutor(daemon);
				const ctx = managementContext(daemon);
				for (const [index, params] of [{}, { async: false }].entries()) {
					const result = await executor.execute("structured", { agent: "worker", task: "Task: work", outputSchema: schema, artifacts: false, ...params }, undefined, undefined, ctx);
					if (index === 0) assert.ok(!result.isError, String(result.content[0]?.text));
					assert.deepEqual(leftovers(), [], index === 0 ? "the asynchronous launch left its directory" : "the foreground launch left its directory");
					const config = acceptedPolicy(daemon, index).runtime.config as { structuredOutput?: { schema?: unknown } };
					assert.deepEqual(config.structuredOutput?.schema, schema, "the policy carries the schema, the child needs no file of the parent");
				}
			});
		} finally {
			if (savedTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = savedTmp;
		}
	});
});
