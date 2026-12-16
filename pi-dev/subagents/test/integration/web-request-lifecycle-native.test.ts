import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fsDefault, * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import type { AgentSession, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Socket } from "node:net";
import { runSync } from "../../src/runs/foreground/execution.ts";
import { createDefaultChildSessionFactory, type ChildSession } from "../../src/runs/shared/child-session.ts";
import { createWebChildSessionFactory, queueWebChildInput } from "../../src/web/child-session-factory.ts";
import { registerWebChildCompanion } from "../../src/web/companion.ts";
import { createPiWebDaemonForTest, readProcessStartTime, resetPiWebDaemonDetection } from "../../src/web/daemon.ts";
import { allocateWebChildSessionFile, readWebChildLedger } from "../../src/web/policy.ts";
import { webChildChannel, webChildInputText, type WebChildEvent } from "../../src/web/registry.ts";
import { continueWebChild, runWebSlashCommand } from "../../src/web/slash.ts";
import { makeAgentConfigs } from "../support/helpers.ts";

it("correlates delayed input and releases abandoned requests on the real Pi SDK", {
	skip: !process.env.PI_SUBAGENTS_NATIVE_PI_ROOT && "Requires native Pi SDK",
	timeout: 120000,
}, async (t) => {
	const { AgentSession } = await import("@earendil-works/pi-coding-agent");
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-lifecycle-native-"));
	const audit = path.join(root, "audit.jsonl");
	const socketPath = path.join(root, "sessiond.sock");
	const parentFile = path.join(root, "parent.jsonl");
	const keys = ["PI_CODING_AGENT_DIR", "PI_OFFLINE", "PI_SUBAGENTS_WEB_AUDIT", "PI_WEB_SESSION", "PI_WEB_DATA_DIR", "PI_WEB_SESSIOND_SOCKET", "PI_WEB_SESSIOND_PORT"];
	const saved = keys.map((key) => [key, process.env[key]] as const);
	process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
	process.env.PI_OFFLINE = "1";
	process.env.PI_SUBAGENTS_WEB_AUDIT = audit;
	process.env.PI_WEB_SESSION = "1";
	process.env.PI_WEB_DATA_DIR = root;
	process.env.PI_WEB_SESSIOND_SOCKET = socketPath;
	delete process.env.PI_WEB_SESSIOND_PORT;
	fs.mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
	fs.writeFileSync(path.join(process.env.PI_CODING_AGENT_DIR, "settings.json"), JSON.stringify({ defaultProvider: "web-fixture", defaultModel: "worker", compaction: { enabled: false }, retry: { enabled: false } }));
	fs.writeFileSync(parentFile, `${JSON.stringify({ type: "session", version: 3, id: "parent", cwd: root, timestamp: new Date().toISOString() })}\n`);
	fs.writeFileSync(path.join(root, "sessiond-owner.json"), JSON.stringify({ pid: process.pid, processStartTime: readProcessStartTime(process.pid), endpoint: socketPath }));
	resetPiWebDaemonDetection();
	const nativeFactory = createDefaultChildSessionFactory();
	const sessions = new Map<string, ChildSession>();
	const nativeSessions = new Map<string, AgentSession>();
	const sockets = new Map<string, Set<Socket>>();
	const disconnected = new Set<string>();
	const bindExtensions = AgentSession.prototype.bindExtensions;
	AgentSession.prototype.bindExtensions = async function (...args) {
		nativeSessions.set(this.sessionId, this);
		this.subscribe(() => {
			const payload = Buffer.from(JSON.stringify({ type: "status.update", status: {
				isStreaming: this.isStreaming,
				queuedMessages: [...this.getSteeringMessages(), ...this.getFollowUpMessages()].map((text) => ({ text })),
			} }));
			const header = Buffer.alloc(4);
			header[0] = 0x81;
			header[1] = 126;
			header.writeUInt16BE(payload.length, 2);
			for (const socket of sockets.get(this.sessionId) ?? []) {
				if (!socket.destroyed && !socket.writableEnded) socket.write(Buffer.concat([header, payload]));
			}
		});
		return bindExtensions.apply(this, args);
	};
	const senders = new Map<string, (text: string, mode: "steer" | "followUp") => void>();
	const inputText = (text: string) => webChildInputText(text).replace(/^profile prefix /, "").replace(/\nprofile suffix$/, "").replace(/^Task: /, "");
	const inputs = new Set<string>();
	const dropped = new Set<string>();
	const claims = new Map<string, string>();
	const inputTokens = new Map<string, string>();
	const events: WebChildEvent[] = [];
	const gates = new Map<string, { phase: string; entered: boolean; wait: Promise<void>; release: () => void }>();
	const notifications: string[] = [];
	const heldTools = new Map<string, { release: () => void; abort: () => void }>();
	let promptReplyGate: Promise<void> | undefined;
	let abortFailure = false;
	let promptFailure = false;
	let promptFailureOrder: "before-claim" | "after-claim" | "lost-response" | undefined;
	const deliveryOrder = new Map<string, string[]>();
	let reconnectMode: "steer" | "followUp" = "followUp";
	let transformInput = true;
	let transformAfterCompanion = false;
	let abortResponseGate: Promise<void> | undefined;
	let abortGate: Promise<void> | undefined;
	let abortSeen = false;
	let endGate: { entered: boolean; wait: Promise<void> } | undefined;
	let settledGate: { entered: boolean; wait: Promise<void> } | undefined;
	const provider = fileURLToPath(new URL("../fixtures/web-hosting-provider.ts", import.meta.url));
	const runtime = { runId: "native-lifecycle", agent: "worker", childIndex: 0, depth: 1, fanoutChild: false, fast: false, waitTool: { enabled: false, defaultTimeoutMs: 1000 } };
	const calls = () => fs.existsSync(audit) ? fs.readFileSync(audit, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
	const holdSeen = (hold: string) => calls().some((line: { event?: string; hold?: string }) => line.event === "hold" && line.hold === hold);
	const waitFor = async (check: () => boolean) => {
		for (let i = 0; i < 300 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
		assert.ok(check(), "the observed SDK operation completed");
	};
	const openSession = async (id: string) => {
		if (sessions.has(id)) return;
		const file = fs.readdirSync(root).find((name) => name.endsWith(`_${id}.jsonl`));
		assert.ok(file);
		webChildChannel(id).listeners.add((event) => {
			events.push(event);
			if (event.type === "pi_subagents_turn_claimed") {
				const requestId = (event.requestIds as string[])[0]!;
				claims.set(id, requestId);
				deliveryOrder.get(id)?.push("claim");
			}
		});
		const session = await nativeFactory.create({
			cwd: root, storage: { kind: "file", sessionFile: path.join(root, file) },
			extensionPaths: [provider], ambientExtensions: false,
			noSkills: true, noContextFiles: true, runtime: runtime as never,
			hooks: [{ name: "earlier-input", factory: (pi: ExtensionAPI) => {
				senders.set(id, (text, mode) => pi.sendUserMessage(text, { deliverAs: mode }));
				pi.registerTool({
					name: "abort_fixture", label: "Held tool", description: "Hold until aborted or released",
					parameters: Type.Object({ key: Type.String(), terminate: Type.Boolean() }),
					async execute(_id, params, signal, _update, ctx) {
						await new Promise<void>((resolve) => {
							heldTools.set(params.key, { release: resolve, abort: () => ctx.abort() });
							if (signal?.aborted) resolve();
							else signal?.addEventListener("abort", () => resolve(), { once: true });
						});
						return { content: [{ type: "text", text: "tool finished" }],
							details: {}, terminate: params.terminate };
					},
				});
				pi.on("session_start", (_event, ctx) => { ctx.ui.notify = (message) => { notifications.push(message); }; });
				pi.on("input", async (event) => {
					const text = inputText(event.text);
					const gate = gates.get(text);
					if (gate?.phase === "early" && !gate.entered) { gate.entered = true; await gate.wait; }
					if (text.startsWith("slow")) await new Promise((resolve) => setTimeout(resolve, 350));
					if (text.startsWith("handled")) {
						inputs.add(text);
						return { action: "handled" as const };
					}
					if (transformInput) return { action: "transform" as const, text: `profile prefix ${event.text}\nprofile suffix` };
					return undefined;
				});
			} }, { name: "companion", factory: registerWebChildCompanion }, {
				name: "later-input", factory: (pi: ExtensionAPI) => {
					pi.on("agent_end", async () => {
						if (endGate) { endGate.entered = true; await endGate.wait; }
					});
					pi.on("agent_settled", async () => {
						if (settledGate) { settledGate.entered = true; await settledGate.wait; }
					});
					pi.on("before_agent_start", async (event) => {
						const gate = gates.get(inputText(event.prompt));
						if (gate?.phase === "before" && !gate.entered) { gate.entered = true; await gate.wait; }
					});
					pi.on("input", async (event) => {
						const text = inputText(event.text);
						const token = /<!-- pi-subagents-request:([a-zA-Z0-9-]+) -->/.exec(event.text)?.[1];
						if (token) inputTokens.set(text, token);
						const gate = gates.get(text);
						if (gate?.phase === "later" && !gate.entered) { gate.entered = true; await gate.wait; }
						inputs.add(text);
						if (text.startsWith("discard")) return { action: "handled" as const };
						if (transformAfterCompanion) return { action: "transform" as const,
							text: `profile prefix ${event.text}\nprofile suffix` };
						return undefined;
					});
				},
			}],
		});
		sessions.set(id, session);
	};
	const server = http.createServer((request, response) => {
		void (async () => {
			const chunks: Buffer[] = [];
			for await (const chunk of request) chunks.push(chunk);
			const text = Buffer.concat(chunks).toString("utf8");
			const body = text ? JSON.parse(text) : {};
			const reply = (value: unknown) => {
				response.setHeader("content-type", "application/json");
				response.end(JSON.stringify(value));
			};
			if (request.url === "/health") return reply({ ok: true, version: { runtimeVersion: "1.202609.0-p020", piVersion: "0.85.1" } });
			if (request.url === "/runtime") return reply({ capabilities: ["sessions.create.from-file"] });
			if (request.url === "/sessions" && request.method === "POST") {
				const id = /_([0-9a-f-]{36})\.jsonl$/.exec(String(body.sessionFile))?.[1];
				assert.ok(id);
				await openSession(id);
				return reply({ id, path: body.sessionFile });
			}
			const match = /^\/sessions\/([^/]+)\/([a-z]+)/.exec(request.url!);
			assert.ok(match);
			const id = match[1]!;
			const action = match[2]!;
			if (action === "status") await openSession(id);
			const session = sessions.get(id)!;
			if (action === "prompt") {
				if (promptFailureOrder) {
					const order = promptFailureOrder;
					const previous = claims.get(id);
					deliveryOrder.set(id, []);
					const fail = () => {
						deliveryOrder.get(id)!.push("error");
						if (order === "lost-response") { response.destroy(); return; }
						response.statusCode = 500;
						reply({ error: "fixture response lost for accepted input" });
					};
					if (order === "before-claim") fail();
					if (body.streamingBehavior) senders.get(id)!(body.text, body.streamingBehavior);
					else void session.prompt(body.text).catch(() => undefined);
					await waitFor(() => claims.get(id) !== previous);
					if (order !== "before-claim") fail();
					return;
				}
				if (promptFailure) response.statusCode = 500;
				const replyPrompt = () => reply(promptFailure ? { error: "fixture prompt failed after delivery" } : { accepted: true });
				if (promptReplyGate) void promptReplyGate.then(replyPrompt);
				else replyPrompt();
				const text = webChildInputText(String(body.text)).replace(/^Task: /, "");
				const gate = gates.get(text);
				if (gate?.phase === "transport") { gate.entered = true; await gate.wait; }
				if (text.startsWith("undelivered")) { inputs.add(text); return; }
				if (nativeSessions.get(id)!.isStreaming) {
					senders.get(id)!(body.text, text.startsWith("reconnect B ")
						? reconnectMode : body.streamingBehavior ?? "followUp");
					return;
				}
				void session.prompt(body.text).finally(() => dropped.add(text)).catch(() => undefined);
				return;
			}
			if (action === "abort") {
				abortSeen = true;
				if (abortGate) await abortGate;
				if (abortFailure) { response.statusCode = 500; return reply({ error: "fixture abort failed" }); }
				nativeSessions.get(id)!.clearQueue();
				await session.abort();
				if (abortResponseGate) await abortResponseGate;
			}
			const native = nativeSessions.get(id)!;
			reply({ isStreaming: native.isStreaming, isCompacting: false,
				pendingMessageCount: native.pendingMessageCount,
				queuedMessages: [...native.getSteeringMessages(), ...native.getFollowUpMessages()].map((text) => ({ text })),
			});
		})().catch((error) => { response.statusCode = 500; response.end(String(error)); });
	});
	server.on("upgrade", (request, socket) => {
		if (disconnected.has(request.url!.split("/")[2]!)) { socket.destroy(); return; }
		const accept = createHash("sha1").update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
		socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
		const id = request.url!.split("/")[2]!;
		const set = sockets.get(id) ?? new Set<Socket>();
		sockets.set(id, set);
		set.add(socket);
		socket.on("data", () => socket.end());
		socket.on("close", () => set.delete(socket));
		socket.on("error", () => set.delete(socket));
	});
	await new Promise<void>((resolve) => server.listen(socketPath, resolve));
	const hosted = createWebChildSessionFactory({
		daemon: createPiWebDaemonForTest(root, { kind: "socket", socketPath }),
		parentSessionFile: parentFile, parentCwd: root,
		timeouts: { openMs: 2000 },
	});
	const launch = () => ({
		cwd: root, storage: { kind: "file" as const, sessionFile: allocateWebChildSessionFile(root).sessionFile },
		model: "web-fixture/worker", tools: ["read"], extensionPaths: [],
		ambientExtensions: false, hooks: [], noSkills: true, noContextFiles: true,
		systemPrompt: "You are the fixture worker.", runtime: runtime as never,
	});
	const ctx = { sessionManager: { getSessionFile: () => parentFile } } as unknown as ExtensionContext;
	try {
		for (const terminate of [false, true]) {
			for (const route of ["natural", "browser", "slash", "extension"]) {
				for (const queue of route === "natural" ? ["none"] : ["none", "steer", "followUp", "late"]) {
					await t.test(`tool abort witness terminate=${terminate} ${route} queue=${queue}`, async () => {
						const child = await hosted.create({ ...launch(), tools: ["read", "abort_fixture"] });
						const id = [...sessions.keys()].at(-1)!;
						const key = `tool${terminate}${route}${queue}`;
						const start = events.length;
						const text = `reconnect B ${key} CALL_READ`;
						let release!: () => void;
						const gate = { phase: "later", entered: false,
							wait: new Promise<void>((resolve) => { release = resolve; }), release: () => release() };
						const first = child.prompt(`HELD_TOOL#${key}${terminate ? " TERMINATE_TOOL" : ""}`);
						first.catch(() => undefined);
						try {
							await waitFor(() => heldTools.has(key));
							const firstId = claims.get(id)!;
							let queuedId: string | undefined;
							if (queue !== "none") {
								disconnected.add(id);
								for (const socket of sockets.get(id) ?? []) socket.destroy();
								await new Promise((resolve) => setTimeout(resolve, 50));
								if (queue === "late") gates.set(text, gate);
								reconnectMode = queue === "steer" ? "steer" : "followUp";
								await queueWebChildInput(createPiWebDaemonForTest(root, { kind: "socket", socketPath }), id, root, text, reconnectMode);
								queuedId = claims.get(id)!;
								assert.notEqual(queuedId, firstId);
								await waitFor(() => queue === "late" ? gate.entered : nativeSessions.get(id)!.pendingMessageCount > 0);
							}
							if (route === "natural") heldTools.get(key)!.release();
							else if (route === "slash") {
								// SAFETY: abort only needs ctx and the daemon, not ExtensionAPI.
								await runWebSlashCommand({} as never, {}, `abort ${id}`, ctx);
							}
							else if (route === "browser") await createPiWebDaemonForTest(root, { kind: "socket", socketPath }).request("POST", `/sessions/${id}/abort`, { cwd: root });
							else {
								nativeSessions.get(id)!.clearQueue();
								heldTools.get(key)!.abort();
							}
							await first;
							const outcome = route === "natural" ? "completed" : "aborted";
							const settlements = () => events.slice(start).filter((event) => event.type === "pi_subagents_turn_settled");
							const firstLedger = readWebChildLedger(id);
							// SAFETY: status only needs the parent session context, not ExtensionAPI.
							const firstStatus = await runWebSlashCommand({} as never, {}, `status ${id}`, ctx);
							if (queuedId) {
								disconnected.delete(id);
								// SAFETY: settlement events are emitted by companion with string request ids.
								await waitFor(() => settlements().some((event) => (event.requestIds as string[]).includes(queuedId!)));
								// SAFETY: these are the same companion-owned settlement events.
								const outcomes = settlements().filter((event) => (event.requestIds as string[]).includes(queuedId!));
								assert.equal(outcomes.length, 1);
								assert.equal(outcomes[0]!.outcome, "aborted");
								assert.equal(readWebChildLedger(id)?.lastTurn?.outcome, "aborted");
								assert.equal(readWebChildLedger(id)?.state, "aborted");
								const notices = notifications.length;
								if (queue === "late") {
									gate.release();
									await waitFor(() => notifications.length > notices);
									assert.ok(notifications.slice(notices).some((message) => /cancelled input was discarded/.test(message)));
								}
								assert.ok(!calls().some((call) => call.lastUser?.includes(text)));
								// SAFETY: companion attaches its string request ids to forwarded tool events.
								assert.ok(!events.slice(start).some((event) => event.type === "tool_execution_start" && (event.requestIds as string[])?.includes(queuedId!)));
							}
							// SAFETY: companion settlement events carry its own string request ids.
							assert.equal(settlements().filter((event) => (event.requestIds as string[]).includes(firstId)).length, 1);
							// SAFETY: these are the same companion-owned settlement events.
							assert.equal(settlements().find((event) => (event.requestIds as string[]).includes(firstId))?.outcome, outcome);
							assert.equal(firstLedger?.lastTurn?.outcome, outcome);
							assert.equal(firstLedger?.state, outcome === "completed" ? "settled" : outcome);
							assert.match(firstStatus, new RegExp(outcome === "completed" ? "settled" : outcome));
							await sessions.get(id)!.prompt(`browser after ${key}`);
							assert.ok(calls().some((call) => call.lastUser?.includes(`browser after ${key}`)));
						} finally {
							disconnected.delete(id);
							gate.release();
							gates.delete(text);
							heldTools.get(key)?.release();
							await child.dispose();
						}
					});
				}
			}
		}
		for (const [scenario, mode] of ["queued-before", "queued-during", "delivered", "delivered-aborted", "still-queued", "late-input", "missing-without-abort", "late-without-abort"].flatMap((scenario) =>
			(["steer", "followUp"] as const).map((mode) => [scenario, mode] as const))) {
			await t.test(`queue reconnect reconciles ${mode} ${scenario} without borrowing another turn`, async () => {
				reconnectMode = mode;
				const child = await hosted.create(launch());
				const id = [...sessions.keys()].at(-1)!;
				const hold = `reconnect${mode}${scenario.replaceAll("-", "")}`;
				const first = sessions.get(id)!.prompt(`HOLD#${hold}`);
				await waitFor(() => calls().some((call) => call.hold === hold));
				const text = `reconnect B ${scenario} CALL_READ${scenario === "delivered-aborted" ? ` HOLD#${hold}B` : ""}`;
				const late = scenario === "late-input" || scenario === "late-without-abort";
				const noAbort = scenario.endsWith("without-abort");
				let release!: () => void;
				const gate = { phase: "later", entered: false,
					wait: new Promise<void>((resolve) => { release = resolve; }), release: () => release() };
				let releaseTransport!: () => void;
				const transportGate = { phase: "transport", entered: false,
					wait: new Promise<void>((resolve) => { releaseTransport = resolve; }),
					release: () => releaseTransport() };
				if (scenario !== "queued-before") gates.set(text, transportGate);
				const start = events.length;
				let second: Promise<void> | undefined;
				const disconnect = async () => {
					disconnected.add(id);
					for (const socket of sockets.get(id) ?? []) socket.destroy();
					await new Promise((resolve) => setTimeout(resolve, 50));
				};
				try {
					second = child.prompt(text);
					second.catch(() => undefined);
					if (scenario !== "queued-before") {
						await waitFor(() => transportGate.entered);
						await disconnect();
						if (late) gates.set(text, gate);
						else gates.delete(text);
						transportGate.release();
					}
					await waitFor(() => events.slice(start).some((event) => event.type === "pi_subagents_turn_claimed"));
					const requestId = claims.get(id)!;
					if (!late) await waitFor(() => nativeSessions.get(id)!.pendingMessageCount > 0);
					else await waitFor(() => gate.entered);
					if (scenario === "queued-before") await disconnect();
					if (scenario === "still-queued") {
						disconnected.delete(id);
						await waitFor(() => (sockets.get(id)?.size ?? 0) > 0);
						await new Promise((resolve) => setTimeout(resolve, 50));
						assert.ok(!events.slice(start).some((event) => event.type === "pi_subagents_turn_settled" && (event.requestIds as string[])?.includes(requestId)));
					}
					const delivered = scenario === "delivered" || scenario === "still-queued" || scenario === "delivered-aborted";
					if (delivered) {
						fs.writeFileSync(`${audit}.release-${hold}`, "");
						if (scenario === "delivered-aborted") {
							await waitFor(() => calls().some((call) => call.hold === `${hold}B`));
							await createPiWebDaemonForTest(root, { kind: "socket", socketPath }).request("POST", `/sessions/${id}/abort`, { cwd: root });
						}
						await first;
						await second;
					} else if (noAbort) {
						nativeSessions.get(id)!.clearQueue();
						fs.writeFileSync(`${audit}.release-${hold}`, "");
						await first;
					} else {
						await createPiWebDaemonForTest(root, { kind: "socket", socketPath }).request("POST", `/sessions/${id}/abort`, { cwd: root });
						await first;
					}
					disconnected.delete(id);
					await waitFor(() => events.slice(start).some((event) => event.type === "pi_subagents_turn_settled" && (event.requestIds as string[])?.includes(requestId)));
					if (noAbort) await assert.rejects(second!, /Delivery unconfirmed: queue observation was interrupted/);
					else await second;
					gate.release();
					await waitFor(() => !late || inputs.has(text));
					await waitFor(() => nativeSessions.get(id)!.isStreaming === false);
					const outcomes = events.slice(start).filter((event) => event.type === "pi_subagents_turn_settled" && (event.requestIds as string[])?.includes(requestId));
					assert.equal(outcomes.length, 1);
					const outcome = noAbort ? "failed" : delivered && scenario !== "delivered-aborted" ? "completed" : "aborted";
					assert.equal(outcomes[0]!.outcome, outcome);
					assert.equal(readWebChildLedger(id)?.lastTurn?.outcome, outcome);
					assert.equal(readWebChildLedger(id)?.state, outcome === "completed" ? "settled" : outcome);
					const status = await runWebSlashCommand({} as never, {}, `status ${id}`, ctx);
					assert.match(status, new RegExp(outcome === "completed" ? "settled" : outcome));
					assert.equal(calls().some((call) => call.lastUser?.includes(text)
						|| (scenario === "delivered-aborted" && call.hold === `${hold}B`)), delivered);
					if (outcome !== "completed") {
						assert.ok(!events.slice(start).some((event) => event.type === "tool_execution_start"
							&& (event.requestIds as string[])?.includes(requestId)));
					}
					if (late) assert.ok(notifications.some((message) => /cancelled input was discarded/.test(message)));
				} finally {
					disconnected.delete(id);
					gate.release();
					transportGate.release();
					gates.delete(text);
					await child.dispose();
				}
			});
		}
		for (const source of ["tool-running", "adapter", "idle-continuation"]) {
			for (const phase of ["early", "later", "delivered-success", "delivered-failure"]) {
				await t.test(`${source} cancellation waits for durable result at ${phase}`, async () => {
					const child = await hosted.create(launch());
					const id = [...sessions.keys()].at(-1)!;
					const running = source !== "idle-continuation";
					const holdA = `cancelA${source.replaceAll("-", "")}${phase.replaceAll("-", "")}`;
					const holdB = `${holdA}B`;
					const first = running ? child.prompt(`HOLD#${holdA}`) : Promise.resolve();
					if (running) await waitFor(() => calls().some((call) => call.hold === holdA));
					const text = `HOLD#${holdB} CALL_READ`;
					let releaseInput!: () => void;
					const gate = { phase, entered: false,
						wait: new Promise<void>((resolve) => { releaseInput = resolve; }), release: () => releaseInput() };
					if (!phase.startsWith("delivered")) gates.set(text, gate);
					let releaseReply!: () => void;
					promptReplyGate = new Promise<void>((resolve) => { releaseReply = resolve; });
					const controller = new AbortController();
					let finished = false;
					const result = source === "adapter"
						? queueWebChildInput(createPiWebDaemonForTest(root, { kind: "socket", socketPath }), id, root, text, "steer", controller.signal)
						: continueWebChild(ctx, id, text, controller.signal);
					void result.finally(() => { finished = true; }).catch(() => undefined);
					let releaseAbort!: () => void;
					try {
						if (phase.startsWith("delivered")) {
							if (running) {
								await waitFor(() => nativeSessions.get(id)!.pendingMessageCount > 0);
								fs.writeFileSync(`${audit}.release-${holdA}`, "");
							}
							await waitFor(() => calls().some((call) => call.hold === holdB));
							abortSeen = false;
							abortFailure = phase === "delivered-failure";
							abortGate = new Promise<void>((resolve) => { releaseAbort = resolve; });
							controller.abort();
							await waitFor(() => abortSeen);
							// Acceptance must not win the race against an outstanding abort.
							releaseReply();
							await new Promise((resolve) => setTimeout(resolve, 40));
							assert.equal(finished, false, "caller still awaits daemon cancellation");
							assert.equal(nativeSessions.get(id)!.isStreaming, true);
							assert.equal(readWebChildLedger(id)?.state, "running");
							releaseAbort();
							await assert.rejects(result, phase === "delivered-failure" ? /cancellation failed.*fixture abort failed/ : /cancelled/);
							if (phase === "delivered-failure") {
								assert.equal(nativeSessions.get(id)!.isStreaming, true);
								fs.writeFileSync(`${audit}.release-${holdB}`, "");
								await waitFor(() => readWebChildLedger(id)?.lastTurn?.outcome === "completed");
							} else await waitFor(() => readWebChildLedger(id)?.lastTurn?.outcome === "aborted");
						} else {
							await waitFor(() => gate.entered);
							const before = calls().length;
							abortSeen = false;
							abortFailure = true;
							controller.abort();
							await assert.rejects(result, /cancelled/);
							assert.equal(abortSeen, false, "pre-turn cancellation needs no unscoped abort");
							gate.release();
							releaseReply();
							if (running) {
								fs.writeFileSync(`${audit}.release-${holdA}`, "");
								await first;
							}
							await waitFor(() => notifications.some((message) => /cancelled input was discarded/.test(message)));
							await new Promise((resolve) => setTimeout(resolve, 100));
							assert.equal(calls().slice(before).some((call) => call.hold === holdB || call.lastUser?.includes(text)), false);
						}
					} finally {
						gate.release();
						releaseReply();
						releaseAbort?.();
						promptReplyGate = undefined;
						abortGate = undefined;
						abortFailure = false;
						gates.delete(text);
						await child.dispose();
						await first.catch(() => undefined);
					}
				});
			}
		}
		for (const mode of ["steer", "follow-up"]) {
			for (const ending of ["browser", "slash", "interrupt", "completed", "dispose"]) {
				await t.test(`Pi queue removal owns ${mode} outcome after ${ending}`, async () => {
					const child = await hosted.create(launch());
					const id = child.sessionId!;
					const hold = `queue${mode.replaceAll("-", "")}${ending}`;
					const first = child.prompt(`HOLD#${hold}`);
					first.catch(() => undefined);
					await waitFor(() => calls().some((call) => call.hold === hold));
					const text = `queued ${mode} ${ending} CALL_READ`;
					await runWebSlashCommand({} as never, {}, `${mode} ${id} ${text}`, ctx);
					const requestId = claims.get(id)!;
					await waitFor(() => nativeSessions.get(id)!.pendingMessageCount === 1);
					// The transport must have observed the actual queue before its removal.
					await new Promise((resolve) => setTimeout(resolve, 30));
					if (ending === "browser") {
						const response = await createPiWebDaemonForTest(root, { kind: "socket", socketPath }).request("POST", `/sessions/${id}/abort`, { cwd: root });
						assert.equal(response.status, 200);
					} else if (ending === "slash") await runWebSlashCommand({} as never, {}, `abort ${id}`, ctx);
					else if (ending === "interrupt") await child.abort();
					else if (ending === "dispose") await hosted.dispose();
					else fs.writeFileSync(`${audit}.release-${hold}`, "");
					await waitFor(() => events.some((event) => event.type === "pi_subagents_turn_settled" && (event.requestIds as string[]).includes(requestId)));
					const outcomes = events.filter((event) => event.type === "pi_subagents_turn_settled" && (event.requestIds as string[]).includes(requestId));
					assert.equal(outcomes.length, 1);
					assert.equal(outcomes[0]!.outcome, ending === "completed" ? "completed" : "aborted");
					assert.notEqual(readWebChildLedger(id)?.state, "running");
					if (ending !== "completed") assert.ok(!calls().some((call) => call.lastUser?.includes(text)));
					else assert.ok(calls().some((call) => call.lastUser?.includes(text)));
					await first.catch(() => undefined);
					await child.dispose();
				});
			}
		}
		for (const ending of ["browser", "slash", "dispose", "completed"]) {
			await t.test(`adapter caller settles discarded Pi follow-up after ${ending}`, async () => {
				const child = await hosted.create(launch());
				const id = child.sessionId!;
				const hold = `adapterqueue${ending}`;
				const browser = sessions.get(id)!.prompt(`HOLD#${hold}`);
				browser.catch(() => undefined);
				await waitFor(() => calls().some((call) => call.hold === hold));
				const text = `adapter queued ${ending} CALL_READ`;
				let finished = false;
				const pending = child.prompt(text).then(() => { finished = true; });
				pending.catch(() => undefined);
				try {
					await waitFor(() => nativeSessions.get(id)!.pendingMessageCount === 1);
					const requestId = claims.get(id)!;
					assert.equal(finished, false);
					await new Promise((resolve) => setTimeout(resolve, 30));
					if (ending === "browser") await createPiWebDaemonForTest(root, { kind: "socket", socketPath }).request("POST", `/sessions/${id}/abort`, { cwd: root });
					else if (ending === "slash") await runWebSlashCommand({} as never, {}, `abort ${id}`, ctx);
					else if (ending === "dispose") await hosted.dispose();
					else fs.writeFileSync(`${audit}.release-${hold}`, "");
					if (ending === "dispose") await pending.catch((error) => assert.match(String(error), /released observation/));
					else {
						await waitFor(() => finished);
						await pending;
					}
					await waitFor(() => events.some((event) => event.type === "pi_subagents_turn_settled" && (event.requestIds as string[]).includes(requestId)));
					const outcomes = events.filter((event) => event.type === "pi_subagents_turn_settled" && (event.requestIds as string[]).includes(requestId));
					assert.equal(outcomes.length, 1);
					assert.equal(outcomes[0]!.outcome, ending === "completed" ? "completed" : "aborted");
					assert.notEqual(readWebChildLedger(id)?.state, "running");
					assert.equal(calls().some((call) => call.lastUser?.includes(text)), ending === "completed");
				} finally {
					fs.writeFileSync(`${audit}.release-${hold}`, "");
					await browser.catch(() => undefined);
					await child.dispose();
					await pending.catch(() => undefined);
				}
			});
		}
		for (const ending of ["abort", "interrupt", "completed"]) {
			await t.test(`queued follow-up delayed after companion owns its delivered turn: ${ending}`, async () => {
				const child = await hosted.create(launch());
				const id = child.sessionId!;
				const hold = `delayedqueued${ending}`;
				const first = child.prompt(`HOLD#${hold}`);
				await waitFor(() => calls().some((call) => call.hold === hold));
				let release!: () => void;
				const text = `delayed queued ${ending} CALL_READ`;
				const gate = { phase: "later", entered: false, wait: new Promise<void>((resolve) => { release = resolve; }), release: () => release() };
				gates.set(text, gate);
				try {
					await runWebSlashCommand({} as never, {}, `follow-up ${id} ${text}`, ctx);
					await waitFor(() => gate.entered);
					const requestId = claims.get(id)!;
					const start = events.length;
					if (ending === "abort") await runWebSlashCommand({} as never, {}, `abort ${id}`, ctx);
					else if (ending === "interrupt") await child.abort();
					else fs.writeFileSync(`${audit}.release-${hold}`, "");
					await first;
					if (ending === "abort") {
						assert.equal(readWebChildLedger(id)?.lastTurn?.outcome, "aborted", "explicit cancellation settles undelivered B even if Pi drops its queue");
						assert.deepEqual(readWebChildLedger(id)?.lastTurn?.requestIds, [requestId]);
					}
					else assert.ok(!events.slice(start).some((event) => event.type === "pi_subagents_turn_settled" && (event.requestIds as string[])?.includes(requestId)), "undelivered queued input is not settled by A");
					const before = calls().length;
					const notices = notifications.length;
					const releasedAt = events.length;
					gate.release();
					await waitFor(() => events.slice(releasedAt).some((event) => event.type === "agent_settled"));
					assert.equal(readWebChildLedger(id)?.lastTurn?.outcome, ending === "abort" ? "aborted" : "completed");
					if (ending === "abort") {
						assert.equal(calls().length, before, "cancelled B invokes neither model nor tools");
						assert.ok(notifications.slice(notices).some((message) => /cancelled input/.test(message)));
						await sessions.get(id)!.prompt("browser after cancelled queue");
						assert.ok(calls().at(-1).users.every((user: string) => !user.includes(text)), "cancelled input is absent even from future model history");
					} else {
						assert.ok(calls().slice(before).some((call) => call.lastUser?.includes(text)));
						assert.ok(events.slice(start).some((event) => event.type === "tool_execution_start"));
					}
				} finally { gate.release(); gates.delete(text); await sessions.get(id)?.abort(); await child.dispose(); }
			});
		}
		await t.test("cancellation between agent_end and settled posts abort and records aborted outcome", async () => {
			const child = await hosted.create(launch());
			let release!: () => void;
			endGate = { entered: false, wait: new Promise<void>((resolve) => { release = resolve; }) };
			try {
				const pending = child.prompt("end window cancellation");
				await waitFor(() => endGate!.entered);
				abortSeen = false;
				const aborted = child.abort();
				await waitFor(() => abortSeen);
				release();
				await aborted;
				await pending;
				assert.equal(readWebChildLedger(child.sessionId!)?.lastTurn?.outcome, "aborted");
			} finally { release(); endGate = undefined; await child.dispose(); }
		});
		for (const mode of ["steer", "followUp"] as const) {
			for (const ending of ["stop", "natural", "late-stop"]) {
				await t.test(`agent_end gap ${mode} ${ending} preserves run abort evidence`, async () => {
					reconnectMode = mode;
					const child = await hosted.create(launch());
					const id = child.sessionId!;
					let releaseEnd!: () => void;
					endGate = { entered: false,
						wait: new Promise<void>((resolve) => { releaseEnd = resolve; }) };
					const text = `reconnect B end-gap ${mode} ${ending} CALL_READ`;
					let releaseInput!: () => void;
					const gate = { phase: "later", entered: false,
						wait: new Promise<void>((resolve) => { releaseInput = resolve; }),
						release: () => releaseInput() };
					const start = events.length;
					try {
						const first = child.prompt(`end-gap A ${mode} ${ending}`);
						await waitFor(() => endGate!.entered);
						const firstId = claims.get(id)!;
						disconnected.add(id);
						for (const socket of sockets.get(id) ?? []) socket.destroy();
						await new Promise((resolve) => setTimeout(resolve, 50));
						if (ending === "late-stop") gates.set(text, gate);
						const second = queueWebChildInput(
							createPiWebDaemonForTest(root, { kind: "socket", socketPath }),
							id, root, text, mode,
						);
						second.catch(() => undefined);
						await waitFor(() => claims.get(id) !== firstId);
						const secondId = claims.get(id)!;
						if (ending === "late-stop") await waitFor(() => gate.entered);
						else await waitFor(() => nativeSessions.get(id)!.pendingMessageCount > 0);
						let stopping: Promise<unknown> | undefined;
						if (ending !== "natural") {
							abortSeen = false;
							stopping = createPiWebDaemonForTest(root, { kind: "socket", socketPath })
								.request("POST", `/sessions/${id}/abort`, { cwd: root });
							await waitFor(() => abortSeen && nativeSessions.get(id)!.pendingMessageCount === 0);
						}
						endGate = undefined;
						releaseEnd();
						await stopping;
						await first;
						disconnected.delete(id);
						await second;
						// SAFETY: the companion publishes request ids on every settlement.
						await waitFor(() => events.slice(start).some((event) =>
							event.type === "pi_subagents_turn_settled"
							&& (event.requestIds as string[]).includes(secondId)));
						const outcome = ending === "natural" ? "completed" : "aborted";
						for (const requestId of [secondId, firstId]) {
							// SAFETY: the companion publishes request ids on every settlement.
							const settled = events.slice(start).filter((event) =>
								event.type === "pi_subagents_turn_settled"
								&& (event.requestIds as string[]).includes(requestId));
							assert.equal(settled.length, 1);
							assert.equal(settled[0]!.outcome, outcome);
						}
						assert.equal(readWebChildLedger(id)?.lastTurn?.outcome, outcome);
						const notices = notifications.length;
						gate.release();
						if (ending === "late-stop") {
							await waitFor(() => notifications.slice(notices).some((message) =>
								/cancelled input was discarded/.test(message)));
						}
						assert.equal(calls().some((call) => call.lastUser?.includes(text)),
							ending === "natural");
						// SAFETY: companion-forwarded tool events carry their request ids.
						assert.equal(events.slice(start).some((event) =>
							event.type === "tool_execution_start"
							&& (event.requestIds as string[])?.includes(secondId)), ending === "natural");
						await sessions.get(id)!.prompt("browser after end-gap");
						assert.ok(calls().some((call) => call.lastUser?.includes("browser after end-gap")));
					} finally {
						endGate = undefined;
						releaseEnd();
						gate.release();
						gates.delete(text);
						disconnected.delete(id);
						await child.dispose();
					}
				});
			}
		}
		await t.test("Stop in a later agent_settled handler cannot abort an already idle run", async () => {
			const child = await hosted.create(launch());
			const id = child.sessionId!;
			let release!: () => void;
			settledGate = { entered: false,
				wait: new Promise<void>((resolve) => { release = resolve; }) };
			try {
				const pending = child.prompt("settled-window A");
				await waitFor(() => settledGate!.entered);
				assert.equal(nativeSessions.get(id)!.isIdle, true);
				assert.equal(nativeSessions.get(id)!.agent.signal, undefined);
				await createPiWebDaemonForTest(root, { kind: "socket", socketPath })
					.request("POST", `/sessions/${id}/abort`, { cwd: root });
				await pending;
				assert.equal(readWebChildLedger(id)?.lastTurn?.outcome, "completed");
				settledGate = undefined;
				release();
				await child.prompt("settled-window B");
				assert.equal(readWebChildLedger(id)?.lastTurn?.outcome, "completed");
			} finally { settledGate = undefined; release(); await child.dispose(); }
		});
		await t.test("token-preserving prefix and suffix deliver single, parallel and continuation results", async () => {
			const children = await Promise.all([hosted.create(launch()), hosted.create(launch())]);
			let timer: ReturnType<typeof setTimeout> | undefined;
			const deadline = new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => reject(new Error("transformed requests did not return their results")), 10000);
			});
			try {
				await Promise.race([children[0]!.prompt("slow single"), deadline]);
				await Promise.race([Promise.all(children.map((child) => child.prompt("slow parallel"))), deadline]);
				const result = await Promise.race([continueWebChild(ctx, children[0]!.sessionId!, "slow continuation"), deadline]);
				assert.equal(result.outcome, "completed");
				assert.match(result.text!, /WORKER_DONE/);
				for (const child of children) {
					const answers = child.messages.filter((message) => message.role === "assistant");
					assert.equal(answers.length, child === children[0] ? 2 : 1);
					assert.equal(readWebChildLedger(child.sessionId!)?.lastTurn?.outcome, "completed");
				}
			} finally {
				clearTimeout(timer);
				await Promise.all(children.map((child) => child.dispose()));
			}
		});
		for (const transformed of [false, true]) {
			for (const position of ["beginning", "middle", "end"]) {
				for (const count of [1, 2]) {
					await t.test(`${count} saved tokens at ${position}, transform=${transformed}: launch, continuation, abort and browser`, async () => {
						const child = await hosted.create(launch());
						const id = child.sessionId!;
						await child.prompt("seed token one");
						const first = claims.get(id)!;
						await child.prompt("seed token two");
						const second = claims.get(id)!;
						const savedTokens = [inputTokens.get("seed token one")!, inputTokens.get("seed token two")!];
						const quote = savedTokens.slice(0, count).map((token) => `<!-- pi-subagents-request:${token} -->`).join("\n");
						const quoted = (text: string) => position === "beginning" ? `${quote}\n${text}`
							: position === "middle" ? `${text}\n${quote}\nquoted session ends` : `${text}\n${quote}`;
						const tracked = <T>(operation: Promise<T>): Promise<T> => {
							let timer: ReturnType<typeof setTimeout>;
							return Promise.race([operation, new Promise<never>((_resolve, reject) => {
								timer = setTimeout(() => reject(new Error("quoted-token result was lost")), 1500);
							})]).finally(() => clearTimeout(timer));
						};
						transformInput = transformed;
						try {
							await tracked(child.prompt(quoted("quoted launch")));
							assert.equal(readWebChildLedger(id)?.lastTurn?.outcome, "completed");
							assert.notEqual(claims.get(id), first);
							assert.notEqual(claims.get(id), second);
							const result = await tracked(continueWebChild(ctx, id, quoted("quoted continuation")));
							assert.equal(result.outcome, "completed");
							assert.match(result.text!, /WORKER_DONE/);
							for (const continuation of [false, true]) {
								const hold = `quoted${transformed}${position}${count}${continuation}`;
								const controller = new AbortController();
								const pending = continuation
									? continueWebChild(ctx, id, quoted(`HOLD#${hold} CALL_READ`), controller.signal)
									: child.prompt(quoted(`HOLD#${hold} CALL_READ`));
								pending.catch(() => undefined);
								await waitFor(() => calls().some((call) => call.hold === hold));
								if (continuation) {
									controller.abort();
									await tracked(pending).then((result) => {
										assert.equal(result?.outcome, "aborted");
									}, (error) => { assert.match(String(error), /cancelled/); });
								} else {
									await child.abort();
									await tracked(pending);
								}
								await waitFor(() => dropped.has(inputText(quoted(`HOLD#${hold} CALL_READ`))));
								const modelCalls = calls().length;
								await new Promise((resolve) => setTimeout(resolve, 30));
								assert.equal(calls().length, modelCalls, "cancelled quoted input makes no further model calls");
								assert.equal(readWebChildLedger(id)?.lastTurn?.outcome, "aborted");
							}
							const lastTurn = readWebChildLedger(id)?.lastTurn;
							let release!: () => void;
							const text = "pending while browser quotes saved tokens";
							const gate = { phase: "transport", entered: false, wait: new Promise<void>((resolve) => { release = resolve; }), release: () => release() };
							gates.set(text, gate);
							const waiting = child.prompt(text);
							waiting.catch(() => undefined);
							await waitFor(() => gate.entered);
							try {
								const before = events.length;
								await sessions.get(id)!.prompt(quoted("browser quoted input"));
								assert.ok(!events.slice(before).some((event) => event.type === "pi_subagents_turn_claimed"), "a saved browser token claims no pending request");
								assert.deepEqual(readWebChildLedger(id)?.lastTurn, lastTurn);
							} finally {
								gate.release();
								await tracked(waiting);
								gates.delete(text);
							}
							const modelCalls = calls().length;
							await sessions.get(id)!.prompt("ordinary input after quoted cancellation");
							assert.ok(calls().length > modelCalls);
							for (const call of calls().filter((entry) => entry.lastUser)) assert.doesNotMatch(call.lastUser, /pi-subagents-request:/);
						} finally {
							transformInput = true;
							await sessions.get(id)?.abort();
							await child.dispose();
						}
					});
				}
			}
		}
		for (const transformed of ["none", "before", "after"]) {
			for (const ending of ["timeout", "cancel", "dispose", "pending"]) {
				await t.test(`browser quotes ${ending} token before delivery finishes, transform=${transformed}`, async () => {
					transformInput = transformed === "before";
					transformAfterCompanion = transformed === "after";
					const text = `quoted delayed ${ending} ${transformed}`;
					let release!: () => void;
					const gate = { phase: ending === "pending" ? "transport" : "before", entered: false,
						wait: new Promise<void>((resolve) => { release = resolve; }), release: () => release() };
					gates.set(text, gate);
					let id!: string;
					let waiting: Promise<unknown> | undefined;
					try {
						if (ending === "timeout") {
							const input = launch();
							const result = await runSync(root, makeAgentConfigs(["worker"]), "worker", text, {
								runId: text, waitToolEnabled: false, timeoutMs: 400,
								sessionFile: input.storage.sessionFile, childSessionFactory: hosted,
							});
							assert.equal(result.timedOut, true);
							id = [...sessions.keys()].at(-1)!;
						} else {
							const child = await hosted.create(launch());
							id = child.sessionId!;
							if (ending === "cancel") {
								await assert.rejects(continueWebChild(ctx, id, text, AbortSignal.timeout(150)), /cancelled/);
							} else {
								waiting = child.prompt(text);
								waiting.catch(() => undefined);
								await waitFor(() => gate.entered);
								if (ending === "dispose") {
									await child.dispose();
									await assert.rejects(waiting, /released observation/);
								}
							}
						}
						assert.ok(gate.entered);
						const token = ending === "pending" ? webChildChannel(id).pending[0]!.id : claims.get(id)!;
						const quote = `<!-- pi-subagents-request:${token} -->`;
						const lastTurn = readWebChildLedger(id)?.lastTurn;
						const quotedTokens = new Set([token]);
						if (ending !== "pending") {
							assert.ok(inputTokens.has(text), "the accepted input reached the later extension");
							quotedTokens.add(inputTokens.get(text)!);
						}
						for (const quotedToken of quotedTokens) {
							const before = events.length;
							const count = calls().length;
							await sessions.get(id)!.prompt(`browser quotes\n<!-- pi-subagents-request:${quotedToken} -->`);
							assert.ok(calls().length > count, "quoted browser input reaches the model");
							const answer = sessions.get(id)!.messages.at(-1);
							assert.equal(answer?.role, "assistant");
							if (answer?.role === "assistant") assert.equal(answer.stopReason, "stop");
							assert.ok(!events.slice(before).some((event) => event.type === "pi_subagents_turn_claimed"
								|| (event.requestIds as string[] | undefined)?.includes(token)), "browser events have no request ownership");
							assert.deepEqual(readWebChildLedger(id)?.lastTurn, lastTurn);
						}
						if (ending === "pending") {
							// A different accepted envelope may also quote the still-pending token.
							await continueWebChild(ctx, id, `accepted quotes\n${quote}`);
							assert.notEqual(claims.get(id), token);
							assert.equal(readWebChildLedger(id)?.lastTurn?.outcome, "completed");
							assert.equal(webChildChannel(id).pending[0]?.id, token);
						}
						const afterBrowser = calls().length;
						gate.release();
						await waitFor(() => dropped.has(text));
						if (ending === "pending") await waiting;
						else {
							assert.equal(calls().length, afterBrowser, "cancelled delayed input never reaches the model");
							assert.deepEqual(readWebChildLedger(id)?.lastTurn, lastTurn);
						}
						await sessions.get(id)!.prompt("ordinary input after a quoted delayed token");
						assert.ok(calls().length > afterBrowser);
					} finally {
						gate.release();
						if (id) await waitFor(() => dropped.has(text));
						gates.delete(text);
						transformInput = true;
						transformAfterCompanion = false;
					}
				});
			}
		}
		for (const source of ["launch", "continuation"]) {
			await t.test(`slash abort durably cancels early ${source} but not newer requests`, async () => {
				const child = await hosted.create(launch());
				const id = child.sessionId!;
				const text = `CALL_READ early slash abort ${source}`;
				let release!: () => void;
				const gate = { phase: "early", entered: false,
					wait: new Promise<void>((resolve) => { release = resolve; }),
					release: () => release() };
				gates.set(text, gate);
				const pending = source === "launch" ? child.prompt(text)
					: continueWebChild(ctx, id, text);
				pending.catch(() => undefined);
				const newerText = `new request during abort response ${source}`;
				let releaseNewer!: () => void;
				const newerGate = { phase: "early", entered: false,
					wait: new Promise<void>((resolve) => { releaseNewer = resolve; }),
					release: () => releaseNewer() };
				gates.set(newerText, newerGate);
				let newer: ReturnType<typeof continueWebChild> | undefined;
				let releaseResponse!: () => void;
				try {
					await waitFor(() => gate.entered);
					const requestId = webChildChannel(id).pending[0]!.id;
					abortSeen = false;
					abortResponseGate = new Promise<void>((resolve) => { releaseResponse = resolve; });
					const command = runWebSlashCommand({} as never, {}, `abort ${id}`, ctx);
					await waitFor(() => abortSeen);
					newer = continueWebChild(ctx, id, newerText);
					newer.catch(() => undefined);
					await waitFor(() => newerGate.entered);
					releaseResponse();
					assert.match(await command, /Aborted/);
					const before = calls().length;
					const notified = notifications.length;
					gate.release();
					const result = await pending;
					if (source === "continuation") assert.equal(result && result.outcome, "aborted");
					await waitFor(() => dropped.has(text));
					assert.equal(calls().length, before, "aborted delayed input never calls model or tools");
					assert.ok(notifications.length > notified, "late discard is visible");
					assert.equal(readWebChildLedger(id)?.lastTurn?.outcome, "aborted");
					assert.deepEqual(readWebChildLedger(id)?.lastTurn?.requestIds, [requestId]);
					newerGate.release();
					assert.equal((await newer).outcome, "completed");
					await child.prompt(`new request after abort ${source}`);
					assert.equal(readWebChildLedger(id)?.lastTurn?.outcome, "completed");
					const after = calls().length;
					await sessions.get(id)!.prompt(text);
					assert.ok(calls().length > after, "identical browser input still works");
				} finally {
					releaseResponse?.();
					abortResponseGate = undefined;
					gate.release();
					newerGate.release();
					await pending.catch(() => undefined);
					await newer?.catch(() => undefined);
					gates.delete(text);
					gates.delete(newerText);
				}
			});
		}
		for (const adapter of [false, true]) {
			for (const mode of ["steer", "followUp"] as const) {
				for (const running of [false, true]) {
					await t.test(`${adapter ? "adapter" : "slash"} ${mode} ${running ? "running" : "idle"} waits beyond claim window`, async () => {
						const child = await hosted.create(launch());
						const id = child.sessionId!;
						const hold = `claimwindow${adapter}${mode}${running}`;
						const turn = running ? child.prompt(`HOLD#${hold}`) : Promise.resolve();
						if (running) await waitFor(() => calls().some((call) => call.hold === hold));
						const text = `CALL_READ claim window ${hold}`;
						let release!: () => void;
						const gate = { phase: "early", entered: false,
							wait: new Promise<void>((resolve) => { release = resolve; }),
							release: () => release() };
						gates.set(text, gate);
						const original = globalThis.setTimeout;
						// Accelerate only the old claim window, not SDK or test deadlines.
						globalThis.setTimeout = ((fn, ms, ...args) =>
							original(fn, ms === 60_000 ? 20 : ms, ...args)) as typeof setTimeout;
						let outcome = "waiting";
						const sending = adapter ? child[mode](text)
							: runWebSlashCommand({} as never, {}, `${mode === "steer" ? "steer" : "follow-up"} ${id} ${text}`, ctx);
						void sending.then(() => { outcome = "accepted"; }, () => { outcome = "refused"; });
						try {
							if (!running && (adapter || mode === "steer")) {
								if (adapter) await assert.rejects(sending, /not running/);
								else assert.match(String(await sending), /not running/);
								assert.equal(gate.entered, false, "idle steer refusal never posts input");
							} else {
								await waitFor(() => gate.entered);
								await new Promise((resolve) => original(resolve, 70));
								assert.equal(outcome, "waiting", "slow input is not falsely refused");
								assert.ok(webChildChannel(id).pending.some((request) => request.text.includes(text)));
								gate.release();
								await sending;
								assert.equal(outcome, "accepted");
								assert.ok(claims.get(id), "success requires companion acceptance");
							}
						} finally {
							globalThis.setTimeout = original;
							gate.release();
							await sending.catch(() => undefined);
							fs.writeFileSync(`${audit}.release-${hold}`, "");
							await turn;
							await waitFor(() => webChildChannel(id).companion!.isIdle());
							gates.delete(text);
						}
					});
				}
			}
		}
		for (const source of ["launch", "continuation", "slash-idle", "slash-steer", "slash-followUp", "steer", "followUp"]) {
			await t.test(`${source} failed POST durably cancels delayed delivery`, async () => {
				const child = await hosted.create(launch());
				const id = child.sessionId!;
				const streaming = !["launch", "continuation", "slash-idle"].includes(source);
				const hold = `postfailure${source.replace(/[^a-zA-Z0-9]/g, "")}`;
				const turn = streaming ? child.prompt(`HOLD#${hold}`) : Promise.resolve();
				if (streaming) await waitFor(() => calls().some((call) => call.hold === hold));
				const text = `CALL_READ failed post ${source}`;
				let release!: () => void;
				const gate = { phase: "early", entered: false,
					wait: new Promise<void>((resolve) => { release = resolve; }),
					release: () => release() };
				gates.set(text, gate);
				promptFailure = true;
				const sending = source === "launch" ? child.prompt(text)
					: source === "continuation" ? continueWebChild(ctx, id, text)
					: source.startsWith("slash") ? runWebSlashCommand({} as never, {},
						`${source === "slash-steer" ? "steer" : "follow-up"} ${id} ${text}`, ctx)
						: child[source as "steer" | "followUp"](text);
				try {
					await assert.rejects(sending, /fixture prompt failed after delivery/);
					await waitFor(() => gate.entered);
					const count = calls().length;
					const notified = notifications.length;
					gate.release();
					await waitFor(() => notifications.length > notified);
					assert.equal(calls().length, count, "failed delivery cannot later reach model or tools");
					assert.equal(webChildChannel(id).pending.length, 0);
				} finally {
					promptFailure = false;
					gate.release();
					fs.writeFileSync(`${audit}.release-${hold}`, "");
					await turn;
					await waitFor(() => webChildChannel(id).companion!.isIdle());
					gates.delete(text);
				}
			});
		}
		for (const order of ["before-claim", "after-claim", "lost-response"] as const) {
			for (const source of ["launch", "continuation", "slash-idle", "slash-steer", "slash-followUp", "steer", "followUp"]) {
				await t.test(`${source} accepted input survives POST error ${order}`, async () => {
					const child = await hosted.create(launch());
					const id = child.sessionId!;
					const streaming = !["launch", "continuation", "slash-idle"].includes(source);
					const hold = `accepted${order.replace(/-/g, "")}${source.replace(/[^a-zA-Z0-9]/g, "")}`;
					const turn = streaming ? child.prompt(`HOLD#${hold}`) : Promise.resolve();
					if (streaming) await waitFor(() => calls().some((call) => call.hold === hold));
					const text = `CALL_READ accepted ${source} ${order}`;
					promptFailureOrder = order;
					let sending: Promise<unknown> | undefined;
					try {
						sending = source === "launch" ? child.prompt(text)
							: source === "continuation" ? continueWebChild(ctx, id, text)
							: source.startsWith("slash") ? runWebSlashCommand({} as never, {},
								`${source === "slash-steer" ? "steer" : "follow-up"} ${id} ${text}`, ctx)
								: child[source as "steer" | "followUp"](text);
						sending.catch(() => undefined);
						await waitFor(() => inputs.has(text));
						if (streaming) {
							await sending;
							assert.equal(readWebChildLedger(id)?.state, "running");
						}
						fs.writeFileSync(`${audit}.release-${hold}`, "");
						await turn;
						const result = await sending;
						if (source.startsWith("slash")) assert.match(String(result), /Queued|Started a new turn/);
						if (source === "continuation") assert.equal((result as { outcome: string }).outcome, "completed");
						await waitFor(() => calls().some((call) => call.lastUser?.includes(text)) && webChildChannel(id).companion!.isIdle());
						assert.ok(calls().some((call) => call.lastUser?.includes(text) && call.content?.some((part: { name?: string }) => part.name === "read")), "accepted input reaches the tool");
						await waitFor(() => readWebChildLedger(id)?.lastTurn?.outcome === "completed");
						assert.equal(readWebChildLedger(id)?.lastTurn?.outcome, "completed");
						assert.equal(webChildChannel(id).pending.length, 0);
						assert.deepEqual(deliveryOrder.get(id), order === "before-claim" ? ["error", "claim"] : ["claim", "error"]);
						promptFailureOrder = undefined;
						await child.prompt(`next after accepted ${source} ${order}`);
						assert.equal(readWebChildLedger(id)?.lastTurn?.outcome, "completed");
					} finally {
						promptFailureOrder = undefined;
						fs.writeFileSync(`${audit}.release-${hold}`, "");
						await turn.catch(() => undefined);
						await sending?.catch(() => undefined);
						await child.dispose();
					}
				});
			}
		}
		await t.test("slash abort response cannot mark a newer request aborted", async () => {
			const child = await hosted.create(launch());
			const id = child.sessionId!;
			const first = child.prompt("HOLD#slashold");
			await waitFor(() => calls().some((call) => call.hold === "slashold"));
			let release!: () => void;
			abortResponseGate = new Promise<void>((resolve) => { release = resolve; });
			const command = runWebSlashCommand({} as never, {}, `abort ${id}`, ctx);
			await first;
			assert.equal(readWebChildLedger(id)?.lastTurn?.outcome, "aborted");
			const next = child.prompt("HOLD#slashnew");
			try {
				await waitFor(() => calls().some((call) => call.hold === "slashnew"));
				release();
				assert.match(await command, /Aborted/);
				fs.writeFileSync(`${audit}.release-slashnew`, "");
				await next;
				assert.equal(readWebChildLedger(id)?.lastTurn?.outcome, "completed");
			} finally {
				release();
				abortResponseGate = undefined;
				fs.writeFileSync(`${audit}.release-slashnew`, "");
				await next;
			}
		});
		for (const phase of ["early", "later", "before", "transport"]) {
			for (const ending of ["timeout", "cancel", "dispose"]) {
				await t.test(`${phase} delayed input remains cancelled after ${ending}`, async () => {
					const text = `CALL_READ delayed ${phase} ${ending}`;
					let release!: () => void;
					const gate = { phase, entered: false, wait: new Promise<void>((resolve) => { release = resolve; }), release: () => release() };
					gates.set(text, gate);
					let id: string;
					if (ending === "timeout") {
						const input = launch();
						const result = await runSync(root, makeAgentConfigs(["worker"]), "worker", text, {
							runId: text, waitToolEnabled: false, timeoutMs: 400,
							sessionFile: input.storage.sessionFile, childSessionFactory: hosted,
						});
						assert.equal(result.timedOut, true);
						id = [...sessions.keys()].at(-1)!;
					} else {
						const child = await hosted.create(launch());
						id = child.sessionId!;
						if (ending === "cancel") {
							await assert.rejects(continueWebChild(ctx, id, text, AbortSignal.timeout(150)), /cancelled/);
						} else {
							const pending = child.prompt(text);
							pending.catch(() => undefined);
							await waitFor(() => gate.entered);
							await child.dispose();
							await assert.rejects(pending, /released observation/);
						}
					}
					assert.ok(gate.entered);
					try {
						if (phase === "early" || phase === "transport") {
							const prior = calls().length;
							await sessions.get(id)!.prompt(text);
							assert.ok(calls().length > prior, "identical browser input works while cancelled delivery is pending");
						}
						const notified = notifications.length;
						const count = calls().length;
						gate.release();
						await waitFor(() => dropped.has(text));
						assert.equal(calls().length, count, "cancelled input never reaches a model or tools");
						if (phase === "early" || phase === "transport") assert.ok(notifications.length > notified, "discard is visible in child chat");
						const requestId = claims.get(id);
						const before = events.length;
						await sessions.get(id)!.prompt(text);
						assert.ok(calls().length > count, "identical browser text is not swallowed");
						assert.ok(!events.slice(before).some((event) => event.type === "pi_subagents_turn_settled" && (event.requestIds as string[]).includes(requestId!)));
					} finally {
						gate.release();
						await waitFor(() => dropped.has(text));
						gates.delete(text);
					}
				});
			}
		}
		await t.test("browser input during a pending abort response owns its turn", async () => {
			const child = await hosted.create(launch());
			const text = "CALL_READ claimed abort race";
			let release!: () => void;
			const gate = { phase: "before", entered: false, wait: new Promise<void>((resolve) => { release = resolve; }), release: () => release() };
			gates.set(text, gate);
			const pending = child.prompt(text);
			pending.catch(() => undefined);
			await waitFor(() => gate.entered);
			let finishAbort!: () => void;
			abortGate = new Promise<void>((resolve) => { finishAbort = resolve; });
			abortSeen = false;
			const aborting = runWebSlashCommand({} as never, {}, `abort ${child.sessionId}`, ctx);
			await waitFor(() => abortSeen);
			try {
				const count = calls().length;
				await sessions.get(child.sessionId!)!.prompt("browser during abort");
				assert.ok(calls().length > count);
				assert.equal(child.messages.length, 0, "browser events never belong to the claimed request");
			} finally {
				finishAbort();
				await aborting;
				abortGate = undefined;
				gate.release();
				await pending;
				gates.delete(text);
			}
			assert.equal(readWebChildLedger(child.sessionId!)?.lastTurn?.outcome, "aborted");
		});
		await t.test("transformed running input is aborted and the next browser input works", async () => {
			const child = await hosted.create(launch());
			const pending = child.prompt("HOLD#prefixcancel CALL_READ");
			await waitFor(() => calls().some((call) => call.hold === "prefixcancel"));
			await child.abort();
			await pending;
			await waitFor(() => dropped.has("HOLD#prefixcancel CALL_READ"));
			const count = calls().length;
			await new Promise((resolve) => setTimeout(resolve, 100));
			assert.equal(calls().length, count, "no model call follows cancellation");
			assert.equal(readWebChildLedger(child.sessionId!)?.lastTurn?.outcome, "aborted");
			await sessions.get(child.sessionId!)!.prompt("ordinary browser input");
			assert.ok(calls().length > count);
			for (const call of calls().filter((entry) => entry.lastUser)) {
				assert.doesNotMatch(call.lastUser, /pi-subagents-request:/, "transport identity is removed from model context");
			}
		});
		for (const fail of [true, false]) {
			await t.test(`slash abort ${fail ? "failure preserves completed" : "success reports aborted"}`, async () => {
				const child = await hosted.create(launch());
				const hold = `slashabort${fail}`;
				const pending = child.prompt(`HOLD#${hold}`);
				await waitFor(() => calls().some((call) => call.hold === hold));
				abortFailure = fail;
				try {
					const command = runWebSlashCommand({} as never, {}, `abort ${child.sessionId}`, ctx);
					if (fail) {
						await assert.rejects(command, /fixture abort failed/);
						assert.equal(readWebChildLedger(child.sessionId!)?.state, "running");
						assert.notEqual(readWebChildLedger(child.sessionId!)?.lastTurn?.outcome, "aborted");
					} else assert.match(await command, /Aborted/);
				} finally {
					abortFailure = false;
					fs.writeFileSync(`${audit}.release-${hold}`, "");
				}
				await pending;
				await waitFor(() => dropped.has(`HOLD#${hold}`));
				assert.equal(readWebChildLedger(child.sessionId!)?.lastTurn?.outcome, fail ? "completed" : "aborted");
			});
		}
		for (const mode of ["steer", "followUp"] as const) {
			for (const block of ["stop", "ledger", "none"]) {
				await t.test(`${mode} waits for native input acceptance after ${block}`, async () => {
					const child = await hosted.create(launch());
					const hold = `queued${mode}${block}`;
					const running = child.prompt(`HOLD#${hold}`);
					running.catch(() => undefined);
					await waitFor(() => calls().some((call) => call.hold === hold));
					const text = `control ${hold}`;
					let release!: () => void;
					const gate = { phase: "early", entered: false, wait: new Promise<void>((resolve) => { release = resolve; }), release: () => release() };
					gates.set(text, gate);
					const sending = child[mode](text);
					sending.catch(() => undefined);
					await waitFor(() => gate.entered);
					const fsync = fsDefault.fsyncSync;
					try {
						if (block === "stop") webChildChannel(child.sessionId!).companion!.terminate("stopped from browser");
						if (block === "ledger") {
							fsDefault.fsyncSync = () => { throw new Error("fixture ledger fsync refused"); };
							syncBuiltinESMExports();
						}
						gate.release();
						if (block === "none") await sending;
						else await assert.rejects(sending, block === "stop" ? /stopped from browser/ : /fixture ledger fsync refused/);
					} finally {
						fsDefault.fsyncSync = fsync;
						syncBuiltinESMExports();
						gate.release();
						gates.delete(text);
						fs.writeFileSync(`${audit}.release-${hold}`, "");
						await running.catch(() => undefined);
						await waitFor(() => dropped.has(`HOLD#${hold}`));
					}
				});
			}
		}
		await t.test("timeout hard finish warns about unconfirmed abort and persists late failure", async () => {
			const input = launch();
			let finishAbort!: () => void;
			abortGate = new Promise<void>((resolve) => { finishAbort = resolve; });
			abortFailure = true;
			let id: string | undefined;
			try {
				const result = await runSync(root, makeAgentConfigs(["worker"]), "worker", "HOLD#lateabort", {
					runId: "late-abort", waitToolEnabled: false, timeoutMs: 500,
					sessionFile: input.storage.sessionFile, childSessionFactory: hosted,
				});
				id = [...sessions.keys()].at(-1)!;
				assert.equal(result.timedOut, true);
				assert.match(result.error!, /cancellation is not confirmed/);
				assert.match(result.finalOutput!, /child may still be running/);
				assert.equal(readWebChildLedger(id)?.state, "running");
				finishAbort();
				await waitFor(() => /fixture abort failed/.test(readWebChildLedger(id!)?.error ?? ""));
				const status = await runWebSlashCommand({} as never, {}, `status ${id}`, ctx);
				assert.match(status, /cancellation failed.*fixture abort failed/);
			} finally {
				finishAbort();
				abortGate = undefined;
				abortFailure = false;
				fs.writeFileSync(`${audit}.release-lateabort`, "");
				await waitFor(() => dropped.has("HOLD#lateabort"));
			}
			await waitFor(() => readWebChildLedger(id!)?.lastTurn?.outcome === "completed");
			assert.equal(readWebChildLedger(id!)?.lastTurn?.outcome, "completed");
		});
		await t.test("failed HTTP abort is an error, not an aborted claim", async () => {
			const child = await hosted.create(launch());
			const pending = child.prompt("HOLD#failedabort");
			pending.catch(() => undefined);
			await waitFor(() => calls().some((call) => call.hold === "failedabort"));
			abortFailure = true;
			try {
				await assert.rejects(child.abort(), /failed/);
				assert.equal(readWebChildLedger(child.sessionId!)?.state, "running");
				await assert.rejects(pending, /cancellation failed/);
				assert.notEqual(readWebChildLedger(child.sessionId!)?.lastTurn?.outcome, "aborted");
			} finally {
				abortFailure = false;
				fs.writeFileSync(`${audit}.release-failedabort`, "");
			}
			await waitFor(() => dropped.has("HOLD#failedabort"));
			await waitFor(() => readWebChildLedger(child.sessionId!)?.lastTurn?.outcome === "completed");
		});
		await t.test("continuation reports HTTP abort failure and preserves the real outcome", async () => {
			const child = await hosted.create(launch());
			const controller = new AbortController();
			const pending = continueWebChild(ctx, child.sessionId!, "HOLD#continuationabort", controller.signal);
			pending.catch(() => undefined);
			await waitFor(() => calls().some((call) => call.hold === "continuationabort"));
			abortFailure = true;
			try {
				controller.abort();
				await assert.rejects(pending, /cancellation failed/);
				assert.notEqual(readWebChildLedger(child.sessionId!)?.lastTurn?.outcome, "aborted");
			} finally {
				abortFailure = false;
				fs.writeFileSync(`${audit}.release-continuationabort`, "");
			}
			await waitFor(() => dropped.has("HOLD#continuationabort"));
			await waitFor(() => readWebChildLedger(child.sessionId!)?.lastTurn?.outcome === "completed");
		});
		await t.test("runSync timeout reports a failed cancellation, not an aborted ledger", async () => {
			const input = launch();
			abortFailure = true;
			try {
				const result = await runSync(root, makeAgentConfigs(["worker"]), "worker", "HOLD#timeoutabort", {
					runId: "failed-timeout-abort", waitToolEnabled: false, timeoutMs: 500,
					sessionFile: input.storage.sessionFile, childSessionFactory: hosted,
				});
				assert.equal(result.timedOut, true);
				assert.match(result.error!, /cancellation failed/);
				const id = [...sessions.keys()].at(-1)!;
				assert.notEqual(readWebChildLedger(id)?.lastTurn?.outcome, "aborted");
			} finally {
				abortFailure = false;
				fs.writeFileSync(`${audit}.release-timeoutabort`, "");
			}
			await waitFor(() => dropped.has("HOLD#timeoutabort"));
		});
		for (const source of ["discard", "handled", "undelivered"]) {
			for (const end of ["timeout", "cancel", "dispose"]) {
				await t.test(`${source} input releases its claim after ${end}`, async () => {
					const text = `${source} ${end}`;
					let id: string;
					if (end === "timeout") {
						const input = launch();
						const result = await runSync(root, makeAgentConfigs(["worker"]), "worker", text, {
							runId: text, waitToolEnabled: false, timeoutMs: 700,
							sessionFile: input.storage.sessionFile, childSessionFactory: hosted,
						});
						assert.equal(result.timedOut, true);
						assert.match(result.error!, /timed out/);
						id = [...sessions.keys()].at(-1)!;
					} else {
						const child = await hosted.create(launch());
						id = child.sessionId!;
						if (end === "cancel") {
							await assert.rejects(continueWebChild(ctx, id, text, AbortSignal.timeout(400)), /cancelled/);
						} else {
							const pending = child.prompt(text);
							pending.catch(() => undefined);
							await waitFor(() => inputs.has(text));
							if (source !== "undelivered") await waitFor(() => dropped.has(text));
							await child.dispose();
							await assert.rejects(pending, /released observation/);
						}
					}
					assert.ok(inputs.has(text), "the request reached the scripted input path");
					const requestId = claims.get(id);
					assert.equal(typeof requestId, source === "discard" ? "string" : "undefined");
					const lastTurn = readWebChildLedger(id)?.lastTurn;
					if (requestId) {
						assert.deepEqual(lastTurn?.requestIds, [requestId]);
						assert.equal(lastTurn?.outcome, end === "dispose" ? "failed" : "aborted");
					}
					const before = events.length;
					const modelCalls = calls().length;
					await sessions.get(id)!.prompt(`browser after ${text}`);
					assert.ok(calls().length > modelCalls, "the next browser input reaches the model");
					const last = sessions.get(id)!.messages.at(-1);
					assert.equal(last?.role, "assistant");
					if (last?.role === "assistant") assert.equal(last.stopReason, "stop");
					assert.ok(!events.slice(before).some((event) => event.type === "pi_subagents_turn_settled" && (event.requestIds as string[]).includes(requestId!)), "the browser outcome does not belong to the abandoned request");
					assert.deepEqual(readWebChildLedger(id)?.lastTurn, lastTurn);
				});
			}
		}
		await t.test("an asynchronous child finishes the request it accepted after the parent let go of it", async () => {
			const started = await hosted.startAsync({ ...launch(), tools: ["read"] }, { task: "HOLD#detached asynchronous task", report: {} });
			const id = started.sessionId;
			assert.ok(!hosted.children.has(id), "the factory holds no child of an asynchronous run");
			await waitFor(() => holdSeen("detached"));
			assert.equal(nativeSessions.get(id)!.isStreaming, true);
			await waitFor(() => sockets.get(id)?.size === 1);
			abortSeen = false;
			await new Promise((resolve) => setTimeout(resolve, 400));
			assert.equal(abortSeen, false, "letting go aborts nothing");
			assert.equal(nativeSessions.get(id)!.isStreaming, true);
			fs.writeFileSync(`${audit}.release-detached`, "");
			await waitFor(() => readWebChildLedger(id)?.lastTurn?.outcome === "completed");
			assert.equal(readWebChildLedger(id)?.mode, "async");
		});
		await t.test("a foreground child with an output file and acceptance is finished by its parent alone", async () => {
			const output = path.join(root, "sync-output.md");
			const counter = path.join(root, "sync-gate.txt");
			const writes: unknown[] = [];
			const original = fsDefault.writeFileSync;
			fsDefault.writeFileSync = ((target: unknown, ...args: unknown[]) => {
				if (String(target) === output) writes.push(target);
				return Reflect.apply(original, fsDefault, [target, ...args]);
			}) as typeof original;
			syncBuiltinESMExports();
			try {
				const result = await runSync(root, makeAgentConfigs(["worker"]), "worker", "Task: foreground output ACCEPTREPORT", {
					runId: "sync-output", waitToolEnabled: false, sessionFile: launch().storage.sessionFile, childSessionFactory: hosted,
					outputPath: output, acceptance: { level: "verified", verify: [{ id: "gate", command: `echo run >> ${counter}` }], evidence: ["manual-notes"] },
				});
				assert.equal(result.exitCode, 0, result.error);
				assert.equal(fs.readFileSync(output, "utf8").includes("foreground output ACCEPTREPORT"), true);
				assert.equal(writes.length, 1, "the output file is written once, by the parent");
				assert.equal(fs.readFileSync(counter, "utf8").trim().split("\n").length, 1, "acceptance ran once, in the parent");
				const entries = fs.readFileSync(result.sessionFile!, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { customType?: string });
				assert.equal(entries.filter((entry) => entry.customType === "pi-web.subsession.report").length, 0, "a foreground child writes no report");
			} finally {
				fsDefault.writeFileSync = original;
				syncBuiltinESMExports();
			}
		});
	} finally {
		await hosted.dispose();
		await nativeFactory.dispose();
		AgentSession.prototype.bindExtensions = bindExtensions;
		await new Promise<void>((resolve) => server.close(() => resolve()));
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key]; else process.env[key] = value;
		}
		resetPiWebDaemonDetection();
		fs.rmSync(root, { recursive: true, force: true });
	}
});
