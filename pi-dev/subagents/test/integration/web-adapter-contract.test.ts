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
import { createHash } from "node:crypto";
import type { Socket } from "node:net";
import fsDefault, * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { after, afterEach, describe, it } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createSubagentExecutor, DEFAULT_ASYNC_TIMEOUT_MS } from "../../src/runs/foreground/subagent-executor.ts";
import { runSync } from "../../src/runs/foreground/execution.ts";
import type { ChildSessionLaunch } from "../../src/runs/shared/child-session.ts";
import { createWebChildSessionFactory } from "../../src/web/child-session-factory.ts";
import { PI_WEB_SESSION_FILE_CAPABILITY, createPiWebDaemonForTest, readProcessStartTime, resetPiWebDaemonDetection, type PiWebEndpoint } from "../../src/web/daemon.ts";
import { disposeWebChildSessions, webChildStopAddresses, stopWebChildByLedger } from "../../src/web/host-integration.ts";
import { allocateWebChildSessionFile, findWebChildPolicyEntry, readWebChildLedger, updateWebChildLedger, verifyWebChildPolicy, webChildLedgerDir } from "../../src/web/policy.ts";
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
	/** Called when a prompt request arrives, before the answer is delayed. */
	onPromptArrival?: (sessionId: string, body: Record<string, unknown>) => void;
	/** Open the accepted file before answering `POST /sessions`, as PI WEB restores the child inside that request. */
	openBeforeReply: boolean;
	/** What the registry held for the child when the daemon opened it. */
	liveAtOpen: Map<string, ReturnType<typeof webChildChannel>["live"]>;
	/** Answer `POST /sessions` with this instead of accepting the file. */
	refuseAccept?: { status: number; body: unknown };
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

function settle(sessionId: string, requestId: string | undefined, outcome: WebChildTurnOutcome, error?: string): void {
	if (!requestId) return;
	updateWebChildLedger(sessionId, { state: outcome === "completed" ? "settled" : outcome, lastTurn: { requestIds: [requestId], outcome, at: new Date().toISOString() } });
	publishWebChildEvent(sessionId, { type: "pi_subagents_turn_settled", requestIds: [requestId], outcome, ...(error ? { error } : {}) });
}

function turn(daemon: ScriptedDaemon, sessionId: string, answer: string): void {
	daemon.streaming.set(sessionId, true);
	publishWebChildEvent(sessionId, { type: "agent_start" });
	publishWebChildEvent(sessionId, { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: answer }], stopReason: "stop" } });
	daemon.streaming.set(sessionId, false);
	publishWebChildEvent(sessionId, { type: "agent_settled" });
}

function readyOnOpen(daemon: ScriptedDaemon) {
	return (sessionId: string, sessionFile: string | undefined) => {
		const entries = fs.readFileSync(sessionFile!, "utf8").trim().split("\n").map((line) => JSON.parse(line));
		const verified = verifyWebChildPolicy(findWebChildPolicyEntry(entries));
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

async function startDaemon(host?: string): Promise<ScriptedDaemon> {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-web-contract-"));
	roots.push(root);
	const socketPath = path.join(root, "sessiond.sock");
	const sessionFiles = new Map<string, string>();
	const daemon: ScriptedDaemon = {
		requests: [],
		capabilities: [PI_WEB_SESSION_FILE_CAPABILITY],
		onOpen: () => {},
		onPrompt: () => {},
		promptDelayMs: 0,
		openBeforeReply: false,
		liveAtOpen: new Map(),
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
			if (url === "/health") return reply(200, { ok: true, version: { runtimeVersion: "1.202609.0-p020", piVersion: "0.85.1" } });
			if (url === "/runtime") return reply(200, { capabilities: daemon.capabilities });
			if (url === "/sessions" && request.method === "POST") {
				const file = String(body?.sessionFile);
				const id = /_([0-9a-f-]{36})\.jsonl$/.exec(file)?.[1] ?? "";
				if (daemon.dropAccept) return request.socket.destroy();
				if (daemon.refuseAccept) return reply(daemon.refuseAccept.status, daemon.refuseAccept.body);
				sessionFiles.set(id, file);
				if (daemon.openBeforeReply) {
					daemon.liveAtOpen.set(id, webChildChannel(id).live);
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
					reply(200, { accepted: true });
					daemon.onPrompt(sessionId, body ?? {});
				}, daemon.promptDelayMs);
				return;
			}
			if (action === "abort") return reply(200, { aborted: true });
			if (action === "stop") return reply(200, { stopped: true });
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
	return createWebChildSessionFactory({
		daemon: createPiWebDaemonForTest(daemon.root, daemon.endpoint),
		parentSessionFile: parentFile(daemon),
		parentSessionId: "parent",
		parentCwd: daemon.root,
		timeouts: { openMs: 1000, abortMs: 1000 },
	});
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
function launchingExecutor(daemon: ScriptedDaemon) {
	const state = {
		baseCwd: daemon.root, currentSessionId: parentFile(daemon), asyncJobs: new Map(), foregroundRuns: new Map(), foregroundControls: new Map(),
		lastForegroundControlId: null, pendingForegroundControlNotices: new Map(), cleanupTimers: new Map(),
		lastUiContext: null, poller: null, completionSeen: new Map(), watcher: null,
		watcherRestartTimer: null, resultFileCoalescer: { schedule: () => false, clear() {} },
	};
	return createSubagentExecutor({
		pi: { events: { emit() {}, on() { return () => {}; } }, getSessionName: () => "parent" } as never,
		state: state as never, config: { maxSubagentDepth: 2, control: {}, intercomBridge: {} } as never,
		asyncByDefault: true, tempArtifactsDir: daemon.root,
		getSubagentSessionRoot: () => daemon.root, expandTilde: (value) => value,
		discoverAgents: () => ({ agents: makeAgentConfigs(["worker"]) }),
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
		assert.deepEqual(daemon.requests[2]!.body, { cwd: daemon.root, sessionFile: child.sessionFile }, "a foreground child is accepted untracked");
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
			{ cwd: daemon.root, sessionFile: child.sessionFile },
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
		// The orchestrator's run is over; only the saved child session remains.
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

	it("closing the parent aborts only the children of runs in progress, without closing their sessions", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		daemon.onPrompt = settleOnPrompt(daemon, "done");
		const factory = factoryFor(daemon);
		const running = await factory.create(launch(daemon));
		const finished = await factory.create(launch(daemon, { runtime: { ...launch(daemon).runtime, runId: "run-2" } }));
		await finished.prompt("Task: finished");
		await finished.dispose();
		const asynchronous = await factory.startAsync(launch(daemon, { runtime: { ...launch(daemon).runtime, runId: "run-3" } }), { task: "Task: asynchronous", report: {} });
		assert.deepEqual([...factory.children.keys()], [running.sessionId], "only the run in progress is held");
		const before = daemon.requests.length;
		await factory.dispose();
		const urls = daemon.requests.slice(before).map((request) => request.url);
		assert.deepEqual(urls, [`/sessions/${running.sessionId}/abort`]);
		assert.equal(running.shutDown, true);
		assert.ok(asynchronous.sessionId);
		for (const id of [running.sessionId, finished.sessionId, asynchronous.sessionId]) publishWebCompanionState(id, undefined);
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

	it("preserves budget and outcomes when recreating the same child", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		const input = launch(daemon);
		const factory = factoryFor(daemon);
		const child = await factory.create(input);
		const lastTurn = { requestIds: ["previous"], outcome: "aborted" as const, at: "now" };
		const structuredOutput = { value: { answer: 42 }, at: "now" };
		updateWebChildLedger(child.sessionId, { toolBudgetUsed: 7, lastTurn, structuredOutput });
		await factory.create(input);
		const ledger = readWebChildLedger(child.sessionId)!;
		assert.equal(ledger.toolBudgetUsed, 7);
		assert.deepEqual(ledger.lastTurn, lastTurn);
		assert.deepEqual(ledger.structuredOutput, structuredOutput);
		publishWebCompanionState(child.sessionId, undefined);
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
			};
			const result = await runSync(daemon.root, makeAgentConfigs(["worker"]), "worker", reason, {
				runId: "preflight-timeout", waitToolEnabled: false, timeoutMs: 200,
				sessionFile: allocateWebChildSessionFile(daemon.root).sessionFile,
				childSessionFactory: factoryFor(daemon),
			});
			assert.equal(result.timedOut, true);
			assert.match(result.error!, /timed out/);
			assert.ok(daemon.requests.some((entry) => entry.url === `/sessions/${childId}/abort`));
			assert.ok(daemon.released.includes(requestId!), "timeout releases its request");
			publishWebCompanionState(childId!, undefined);
			const child = await factoryFor(daemon).create(launch(daemon));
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
				await assert.rejects(factory.create(input), unreadable ? /ledger denied/ : /not valid JSON/);
			} finally { fsDefault.readFileSync = original; syncBuiltinESMExports(); }
			assert.equal(fs.readFileSync(file, "utf8"), "{damaged-ledger");
			publishWebCompanionState(child.sessionId, undefined);
		}
	});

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

	it("hands a foreground child to PI WEB untracked, opens it only through that request and refuses an old daemon", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		const child = await factoryFor(daemon).create(launch(daemon));
		const accepts = daemon.requests.filter((entry) => entry.url === "/sessions");
		assert.equal(accepts.length, 1);
		assert.deepEqual(accepts[0]?.body, { cwd: daemon.root, sessionFile: child.sessionFile });
		assert.ok(!daemon.requests.some((entry) => entry.url.endsWith("/status")), "an accepted file is not opened a second time");
		assert.equal(readWebChildLedger(child.sessionId)?.mode, "sync");
		const header = JSON.parse(fs.readFileSync(child.sessionFile!, "utf8").split("\n")[0]!);
		assert.equal(header.parentSession, parentFile(daemon));
		publishWebCompanionState(child.sessionId, undefined);

		daemon.capabilities = [];
		const old = await daemonForTest();
		old.capabilities = [];
		const request = launch(old);
		await assert.rejects(factoryFor(old).create(request), /does not accept ready session files \(sessions\.create\.from-file\).*1\.202609\.0-p020 or later/);
		assert.ok(!fs.existsSync((request.storage as { sessionFile: string }).sessionFile), "nothing is written for a daemon that cannot accept it");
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
			const sessionId = path.basename(file).split("_")[1]!.replace(/\.jsonl$/, "");
			assert.equal(readWebChildLedger(sessionId)?.state, "failed");
			assert.ok(!daemon.requests.some((entry) => entry.url.endsWith("/prompt")));
		}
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
		assert.equal(webChildChannel(started.sessionId).live, undefined, "the launching run is not handed over");
		assert.equal(webChildChannel(started.sessionId).listeners.size, 0, "nothing observes the child any more");
		assert.equal(factory.children.size, 0);
		assert.equal(observed, 1);
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.ok(!daemon.requests.some((entry) => entry.url.endsWith("/abort") || entry.url.endsWith("/stop")), "letting go neither aborts nor stops the accepted request");
		publishWebCompanionState(started.sessionId, undefined);
	});

	it("hands the hooks of a synchronous run to the registry before PI WEB restores the accepted file", async () => {
		const daemon = await daemonForTest();
		daemon.openBeforeReply = true;
		daemon.onOpen = readyOnOpen(daemon);
		const hooks = [{ name: "structured-output", factory: () => {} }];
		const child = await factoryFor(daemon).create(launch(daemon, { hooks }));
		try {
			const live = daemon.liveAtOpen.get(child.sessionId!);
			assert.ok(live, "the registry holds the launch when the daemon opens the file");
			assert.equal(live.hooks, hooks);
			assert.equal(webChildChannel(child.sessionId!).live?.hooks, hooks, "and until the run is released");
		} finally { await child.dispose(); }
		assert.equal(webChildChannel(child.sessionId!).live, undefined);

		const asynchronous = await daemonForTest();
		asynchronous.openBeforeReply = true;
		asynchronous.onOpen = readyOnOpen(asynchronous);
		asynchronous.onPrompt = (sessionId, body) => setImmediate(() => { claim(sessionId, body.text); });
		const started = await factoryFor(asynchronous).startAsync(launch(asynchronous, { hooks }), { task: "Task: do it", report: {} });
		assert.equal(asynchronous.liveAtOpen.get(started.sessionId), undefined, "an asynchronous child restores its runtime from the policy");
		publishWebCompanionState(started.sessionId, undefined);
	});

	it("does not leave the hooks of a refused synchronous launch in the registry", async () => {
		const daemon = await daemonForTest();
		daemon.refuseAccept = { status: 400, body: { error: "refused" } };
		const request = launch(daemon, { hooks: [{ name: "structured-output", factory: () => {} }] });
		const file = (request.storage as { sessionFile: string }).sessionFile;
		await assert.rejects(factoryFor(daemon).create(request), /PI WEB hosting: /);
		assert.equal(webChildChannel(path.basename(file).split("_")[1]!.replace(/\.jsonl$/, "")).live, undefined);
	});

	it("does not leave the hooks of a synchronous launch whose session file cannot be prepared", async () => {
		const daemon = await daemonForTest();
		const request = launch(daemon, { hooks: [{ name: "structured-output", factory: () => {} }] });
		const file = (request.storage as { sessionFile: string }).sessionFile;
		const sessionId = path.basename(file).split("_")[1]!.replace(/\.jsonl$/, "");
		fs.writeFileSync(path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`), "");
		await assert.rejects(factoryFor(daemon).create(request), /PI WEB hosting: .*EEXIST/);
		assert.equal(webChildChannel(sessionId).live, undefined);
		assert.equal(readWebChildLedger(sessionId)?.state, "failed");
		assert.equal(fs.existsSync(file), false);
	});

	it("does not abort an asynchronous child that claimed its task while the answer to the prompt is still pending", async () => {
		const daemon = await daemonForTest();
		daemon.onOpen = readyOnOpen(daemon);
		daemon.promptDelayMs = 300;
		daemon.onPromptArrival = (sessionId, body) => { claim(sessionId, body.text); };
		const factory = factoryFor(daemon);
		const starting = factory.startAsync(launch(daemon), { task: "Task: do it", report: {} });
		for (let attempt = 0; attempt < 100 && !daemon.requests.some((entry) => entry.url.endsWith("/prompt")); attempt++) await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(factory.children.size, 1, "the child is still held by the launch");
		await factory.dispose();
		assert.deepEqual(daemon.requests.filter((entry) => entry.url.endsWith("/abort") || entry.url.endsWith("/stop")), [], "closing the parent leaves the claimed task running");
		assert.equal((await starting).runId, "run-1");
		assert.equal(factory.children.size, 0);
		assert.equal(webChildChannel((await starting).sessionId).listeners.size, 0, "nothing observes the child any more");
		publishWebCompanionState((await starting).sessionId, undefined);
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

	it("status, steer, interrupt and bg_wait reach an asynchronous child through its ledger", async () => {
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
				assert.match(textOf(status), new RegExp(`${started.sessionId} worker \\(run run-1, asynchronous\\)`));
			}
			assert.match(textOf(await executor.execute("status", { action: "status" }, undefined, undefined, ctx)), /PI WEB children:\n- .* worker \(run run-1, asynchronous\)/);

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
	});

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
	it("puts the run timeout of an asynchronous launch into the policy of its child and none into a foreground child's", async () => {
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
			await launched({ async: false, timeoutMs: 60000 });
			assert.equal(acceptedPolicy(daemon, 3).asyncReport, undefined, "a foreground child carries no asynchronous report");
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
