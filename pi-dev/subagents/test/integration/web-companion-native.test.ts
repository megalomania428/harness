/**
 * The PI WEB companion on the real Pi 0.85.1 SDK: a prepared child file opened
 * by a real AgentSession gets the agent model, tools and exact system prompt
 * before the model runs; a registered request is claimed and its outcome
 * recorded; two prompts racing into an idle child never let a model request
 * go out without the agent prompt; a tampered policy, a missing ledger or a
 * missing required tool locks the session; a run that bypasses
 * before_agent_start never executes tools.
 *
 * Opt-in like the other native tests: needs PI_SUBAGENTS_NATIVE_PI_ROOT and
 * --import ./test/support/native-peer-loader.mjs.
 */
import assert from "node:assert/strict";
import fsDefault, * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createDefaultChildSessionFactory, type ChildSessionEvent } from "../../src/runs/shared/child-session.ts";
import { isWebChildSession, registerWebChildCompanion } from "../../src/web/companion.ts";
import { readLiveWebChildActivity, readWebChildActivity, writeWebChildActivity } from "../../src/web/activity.ts";
import {
	allocateWebChildSessionFile,
	createWebChildAsyncReport,
	createWebChildPolicy,
	prepareWebChildSessionFile,
	readWebChildLedger,
	recordWebChildTombstone,
	reviveWebChildPolicy,
	serializeChildRuntimeConfig,
	webChildLedgerDir,
	writeWebChildLedger,
	WEB_CHILD_POLICY_TYPE,
} from "../../src/web/policy.ts";
import { addWebChildPendingRequest, webChildChannel, webChildInputText, webChildRequestText, type WebChildEvent } from "../../src/web/registry.ts";

const AGENT_PROMPT = "<active_agent name=\"web-worker\"/>\n\nYou are the web worker. Answer with the fixture marker.";

it("restores the agent contract in a real Pi 0.85.1 session and fails closed", {
	skip: !process.env.PI_SUBAGENTS_NATIVE_PI_ROOT && "Requires PI_SUBAGENTS_NATIVE_PI_ROOT and native-peer-loader.mjs",
	timeout: 60000,
}, async (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-companion-native-"));
	const agentDir = path.join(root, "agent");
	const sessionDir = path.join(root, "sessions");
	const audit = path.join(root, "audit.jsonl");
	const savedEnv = { ...process.env };
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_OFFLINE = "1";
	process.env.PI_SUBAGENTS_WEB_AUDIT = audit;
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "web-fixture", defaultModel: "parent", compaction: { enabled: false }, retry: { enabled: false } }));
	fs.writeFileSync(path.join(root, "AGENTS.md"), "Project rule for the fixture.");
	fs.writeFileSync(path.join(root, "fixture.txt"), "fixture content");
	const provider = fileURLToPath(new URL("../fixtures/web-hosting-provider.ts", import.meta.url));
	const factory = createDefaultChildSessionFactory();
	const auditLines = () => fs.existsSync(audit) ? fs.readFileSync(audit, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
	const runtime = { runId: "native-web", agent: "web-worker", childIndex: 0, depth: 1, fanoutChild: false, fast: false, waitTool: { enabled: false, defaultTimeoutMs: 1000 } };
	const prepare = (mode: "append" | "replace", options: { tamper?: boolean; ledger?: boolean; tools?: string[]; toolBudget?: { hard: number; block: string[] }; structured?: boolean } = {}) => {
		const policy = createWebChildPolicy({
			runId: "native-web", agent: "web-worker", childIndex: 0, cwd: root, parentSessionFile: path.join(sessionDir, "parent.jsonl"),
			model: "web-fixture/worker", tools: options.tools ?? ["read"], systemPromptMode: mode, agentPrompt: AGENT_PROMPT,
			noSkills: true, noContextFiles: false, runtime: serializeChildRuntimeConfig({ ...runtime, ...(options.toolBudget ? { toolBudget: options.toolBudget } : {}), ...(options.structured ? { structuredOutput: { schema: { type: "object" }, acceptanceReport: "optional", capture: () => {} } } : {}) } as never),
		});
		const allocation = allocateWebChildSessionFile(sessionDir);
		if (options.ledger !== false) {
			writeWebChildLedger({
				schemaVersion: 1, sessionId: allocation.sessionId, sessionFile: allocation.sessionFile, cwd: root, parentSessionFile: policy.parentSessionFile,
				runId: policy.runId, agent: policy.agent, digest: policy.digest, state: "prepared", updatedAt: new Date().toISOString(),
			});
		}
		prepareWebChildSessionFile({ allocation, parentSessionFile: policy.parentSessionFile, cwd: root, name: "web-worker", policy: options.tamper ? { ...policy, tools: ["read", "bash"] } : policy });
		return { allocation, policy };
	};
	const settledRequests = (sessionId: string) => {
		const outcomes = new Map<string, string>();
		webChildChannel(sessionId).listeners.add((event: WebChildEvent) => {
			if (event.type !== "pi_subagents_turn_settled") return;
			for (const id of event.requestIds as string[]) outcomes.set(id, String(event.outcome));
		});
		return outcomes;
	};
	/** A completed turn is reported once the session is idle, a macrotask after the prompt returns. */
	const outcomeOf = async (outcomes: Map<string, string>, id: string): Promise<string | undefined> => {
		for (let attempt = 0; attempt < 200 && !outcomes.has(id); attempt++) await new Promise((resolve) => setTimeout(resolve, 10));
		return outcomes.get(id);
	};
	const open = (sessionFile: string, hooks: Array<{ name: string; factory: (pi: ExtensionAPI) => void }> = [], early: Array<{ name: string; factory: (pi: ExtensionAPI) => void }> = []) => factory.create({
		cwd: root, storage: { kind: "file", sessionFile }, extensionPaths: [provider], ambientExtensions: false,
		hooks: [...early, { name: "pi-subagents:web-companion", factory: registerWebChildCompanion }, ...hooks],
		noSkills: true, noContextFiles: false, runtime: runtime as never,
	});
	try {
		for (const scenario of ["EIO", "EACCES", "missing", "ancestor"] as const) {
			await t.test(`locks an identified child with ${scenario} ledger`, async () => {
				const child = prepare("append");
				const file = child.allocation.sessionFile;
				const lines = fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
				delete lines[0].piSubagentsChild;
				if (scenario === "ancestor") lines[2].data = { digest: "ancestor" };
				fs.writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
				const ledgerFile = path.join(webChildLedgerDir(), `${child.allocation.sessionId}.json`);
				if (scenario === "missing") fs.rmSync(ledgerFile);
				const originalStat = fsDefault.lstatSync;
				const originalOpen = fsDefault.openSync;
				const originalRead = fsDefault.readFileSync;
				let identified = false;
				const fault = scenario === "ancestor" ? "EIO" : scenario;
				const early = [{ name: "fault-after-load", factory: (pi: ExtensionAPI) => {
					pi.on("session_start", (_event, ctx) => {
						if (fault !== "missing") {
							fsDefault.lstatSync = ((target: unknown, ...args: unknown[]) => {
								if (String(target) === ledgerFile) throw Object.assign(new Error(fault), { code: fault });
								return Reflect.apply(originalStat, fsDefault, [target, ...args]);
							}) as typeof originalStat;
							fsDefault.readFileSync = ((target: unknown, ...args: unknown[]) => {
								if (String(target) === ledgerFile) throw Object.assign(new Error(fault), { code: fault });
								return Reflect.apply(originalRead, fsDefault, [target, ...args]);
							}) as typeof originalRead;
							fsDefault.openSync = ((target: unknown, ...args: unknown[]) => {
								if (String(target) === file) throw Object.assign(new Error(fault), { code: fault });
								return Reflect.apply(originalOpen, fsDefault, [target, ...args]);
							}) as typeof originalOpen;
							syncBuiltinESMExports();
						}
						identified = isWebChildSession(ctx);
					});
				} }];
				let session: Awaited<ReturnType<typeof open>> | undefined;
				try {
					session = await open(file, [], early);
					assert.equal(identified, true);
					assert.equal(webChildChannel(child.allocation.sessionId).companion?.state.kind, "failed");
					const before = auditLines().length;
					await session.prompt("must not run without its contract");
					assert.equal(auditLines().length, before);
				} finally {
					fsDefault.lstatSync = originalStat;
					fsDefault.openSync = originalOpen;
					fsDefault.readFileSync = originalRead;
					syncBuiltinESMExports();
					await session?.dispose();
				}
			});
		}
		await t.test("restores only the policy belonging to a fork child", async () => {
			for (const scenario of ["own", "missing", "damaged"] as const) {
				const nested = prepare("append");
				const { digest: _digest, schemaVersion: _schema, piVersion: _version, ...body } = nested.policy;
				const ancestor = createWebChildPolicy({ ...body, runId: "ancestor" });
				const lines = fs.readFileSync(nested.allocation.sessionFile, "utf8").trim().split("\n")
					.map((line) => JSON.parse(line));
				lines.splice(1, 0, { type: "custom", customType: WEB_CHILD_POLICY_TYPE, data: ancestor,
					id: "ancestor", parentId: null, timestamp: new Date().toISOString() });
				lines[2].parentId = "ancestor";
				if (scenario === "missing") lines.pop();
				if (scenario === "damaged") lines[3].data = { digest: "damaged" };
				fs.writeFileSync(nested.allocation.sessionFile, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
				const session = await open(nested.allocation.sessionFile);
				try {
					const state = webChildChannel(nested.allocation.sessionId).companion?.state;
					if (scenario === "own") {
						assert.deepEqual(state, { kind: "ready", digest: nested.policy.digest });
						const before = auditLines().length;
						await session.prompt("Task: nested fork");
						assert.ok(auditLines().length > before);
					} else {
						assert.equal(state?.kind, "failed");
						if (state?.kind === "failed") assert.match(state.reason, /policy entry is missing/);
						const before = auditLines().length;
						await session.prompt("must not run");
						assert.equal(auditLines().length, before);
					}
				} finally { await session.dispose(); }
			}
		});
		for (const tombstone of [false, true]) {
			const truncated = prepare("append");
			if (tombstone) recordWebChildTombstone(truncated.allocation.sessionId, "stopped earlier");
			const lines = fs.readFileSync(truncated.allocation.sessionFile, "utf8").trim().split("\n");
			fs.writeFileSync(truncated.allocation.sessionFile, `${lines.filter((line) => JSON.parse(line).customType !== WEB_CHILD_POLICY_TYPE).join("\n")}\n`);
			const child = await open(truncated.allocation.sessionFile);
			try {
				const handle = webChildChannel(truncated.allocation.sessionId).companion;
				assert.equal(handle?.state.kind, "failed");
				if (handle?.state.kind === "failed") assert.match(handle.state.reason, /policy entry is missing/);
				const before = auditLines().length;
				await child.prompt("must not run");
				assert.equal(auditLines().length, before);
			} finally { await child.dispose(); }
		}
		for (const damage of ["policy", "ledger"] as const) {
			await t.test(`drops the tools of the old runtime of a recorded run that stays locked by its ${damage}`, async () => {
				const locked = prepare("append");
				if (damage === "ledger") fs.writeFileSync(path.join(webChildLedgerDir(), `${locked.allocation.sessionId}.json`), "{broken");
				else {
					const lines = fs.readFileSync(locked.allocation.sessionFile, "utf8").trim().split("\n");
					fs.writeFileSync(locked.allocation.sessionFile, `${lines.filter((line) => JSON.parse(line).customType !== WEB_CHILD_POLICY_TYPE).join("\n")}\n`);
				}
				const recorded = {
					version: 1 as const, sessionId: locked.allocation.sessionId, runId: "native-web", lastActivityAt: 1000,
					openToolCalls: [{ id: "c1", name: "bash", startedAt: 900 }], turnCount: 2, toolCount: 3,
					tokens: { input: 10, output: 5, cacheRead: 1, cacheWrite: 1, total: 15 },
				};
				writeWebChildActivity(recorded);
				const child = await open(locked.allocation.sessionFile);
				try {
					assert.equal(webChildChannel(locked.allocation.sessionId).companion?.state.kind, "failed");
					assert.deepEqual(readWebChildActivity(locked.allocation.sessionId), { ...recorded, openToolCalls: [] });
				} finally { await child.dispose(); }
			});
		}
		const ordinary = prepare("append", { ledger: false });
		const ordinaryLines = fs.readFileSync(ordinary.allocation.sessionFile, "utf8").trim().split("\n");
		fs.writeFileSync(ordinary.allocation.sessionFile, `${ordinaryLines.filter((line) => JSON.parse(line).customType !== WEB_CHILD_POLICY_TYPE).join("\n")}\n`);
		const { SessionManager } = await import("@earendil-works/pi-coding-agent");
		const cloned = SessionManager.forkFrom(ordinary.allocation.sessionFile, root, sessionDir);
		const ordinaryClone = { sessionId: cloned.getSessionId(), sessionFile: cloned.getSessionFile()! };
		const cloneHeader = JSON.parse(fs.readFileSync(ordinaryClone.sessionFile, "utf8").split("\n")[0]!);
		assert.equal(cloneHeader.parentSession, ordinary.allocation.sessionFile);
		await t.test("ordinary fork/clone with healthy ledger storage", async () => {
			const ordinarySession = await open(ordinaryClone.sessionFile);
			try {
				assert.equal(webChildChannel(ordinaryClone.sessionId).companion, undefined);
				const before = auditLines().length;
				await ordinarySession.prompt("ordinary fork/clone with parentSession");
				assert.ok(auditLines().length > before);
			}
			finally { await ordinarySession.dispose(); }
		});
		for (const code of ["EACCES", "EIO"]) {
			await t.test(`ordinary fork/clone with ${code} ledger storage`, async () => {
				const identified = prepare("append");
				const original = fsDefault.lstatSync;
				const originalRead = fsDefault.readFileSync;
				try {
					fsDefault.lstatSync = ((target: unknown, ...args: unknown[]) => {
						if (String(target).startsWith(webChildLedgerDir())) {
							throw Object.assign(new Error("ledger directory denied"), { code });
						}
						return Reflect.apply(original, fsDefault, [target, ...args]);
					}) as typeof original;
					fsDefault.readFileSync = ((target: unknown, ...args: unknown[]) => {
						if (String(target).startsWith(webChildLedgerDir())) {
							throw Object.assign(new Error("ledger directory denied"), { code });
						}
						return Reflect.apply(originalRead, fsDefault, [target, ...args]);
					}) as typeof originalRead;
					syncBuiltinESMExports();
					const parent = await open(ordinaryClone.sessionFile);
					try {
						assert.equal(webChildChannel(ordinaryClone.sessionId).companion, undefined);
						const before = auditLines().length;
						await parent.prompt("ordinary session remains usable");
						assert.ok(auditLines().length > before);
					} finally { await parent.dispose(); }
					const child = await open(identified.allocation.sessionFile);
					try {
						assert.equal(webChildChannel(identified.allocation.sessionId).companion?.state.kind, "failed");
						const before = auditLines().length;
						await child.prompt("identified child stays locked");
						assert.equal(auditLines().length, before);
					} finally { await child.dispose(); }
				} finally {
					fsDefault.lstatSync = original;
					fsDefault.readFileSync = originalRead;
					syncBuiltinESMExports();
				}
			});
		}
		const slow = prepare("append");
		const delayed = await open(slow.allocation.sessionFile, [{ name: "slow-preflight", factory: (pi) => {
			pi.on("before_agent_start", async () => { await new Promise((resolve) => setTimeout(resolve, 350)); });
		} }]);
		try {
			const outcomes = settledRequests(slow.allocation.sessionId);
			addWebChildPendingRequest(slow.allocation.sessionId, { id: "slow-hook", text: webChildRequestText("slow-hook", "slow preflight task") });
			await delayed.prompt(webChildRequestText("slow-hook", "slow preflight task"));
			assert.equal(await outcomeOf(outcomes, "slow-hook"), "completed");
		} finally { await delayed.dispose(); }
		for (const delayedInput of [false, true]) {
			const cancelled = prepare("append");
			const child = await open(cancelled.allocation.sessionFile, delayedInput ? [] : [{ name: "cancel-preflight", factory: (pi) => {
				pi.on("before_agent_start", () => { webChildChannel(cancelled.allocation.sessionId).companion?.noteAbort(); });
			} }]);
			try {
				const outcomes = settledRequests(cancelled.allocation.sessionId);
				addWebChildPendingRequest(cancelled.allocation.sessionId, { id: "cancelled", text: webChildRequestText("cancelled", "cancel task"), ...(delayedInput ? { cancelled: true } : {}) });
				await child.prompt(webChildRequestText("cancelled", "cancel task"));
				assert.equal(outcomes.get("cancelled"), "aborted");
			} finally { await child.dispose(); }
		}
		fs.rmSync(audit, { force: true });
		// Append mode: the hooks come from the policy, an ambient probe sees the same session_start.
		const append = prepare("append");
		let sessionStarts = 0;
		let probe: ExtensionAPI | undefined;
		const child = await open(append.allocation.sessionFile, [{ name: "probe", factory: (pi) => {
			probe = pi;
			pi.on("session_start", () => { sessionStarts++; });
		} }]);
		try {
			assert.equal(sessionStarts, 1, "the probe runs in the session_start of the open");
			const companion = webChildChannel(append.allocation.sessionId).companion;
			assert.deepEqual(companion?.state, { kind: "ready", digest: append.policy.digest });
			await child.prompt("Task: Do the fixture task");
			const [first] = auditLines();
			assert.equal(first.model, "worker");
			assert.deepEqual(first.tools, ["read"]);
			assert.ok(first.systemPrompt.startsWith("You are an expert coding assistant operating inside pi"), first.systemPrompt.slice(0, 200));
			assert.ok(first.systemPrompt.includes(AGENT_PROMPT));
			assert.ok(first.systemPrompt.includes("Project rule for the fixture."));
			assert.ok(child.messages.some((message) => message.role === "assistant" && JSON.stringify(message.content).includes("WORKER_DONE")));

			// A registered request is claimed on its input and its outcome lands in the ledger.
			const outcomes = settledRequests(append.allocation.sessionId);
			addWebChildPendingRequest(append.allocation.sessionId, { id: "request-1", text: webChildRequestText("request-1", "Task: correlated") });
			await child.prompt(webChildRequestText("request-1", "Task: correlated"));
			assert.equal(await outcomeOf(outcomes, "request-1"), "completed");
			assert.deepEqual(readWebChildLedger(append.allocation.sessionId)?.lastTurn?.requestIds, ["request-1"]);

			// A run Pi starts without before_agent_start (a triggered message) runs under
			// the agent policy while Pi still holds the agent prompt of the last turn, and
			// claims no request.
			const claimsBefore = [...outcomes.keys()];
			const settled = new Promise<void>((resolve) => {
				const unsubscribe = child.subscribe((event: ChildSessionEvent) => {
					if (event.type === "agent_settled") { unsubscribe(); resolve(); }
				});
			});
			const before = child.messages.length;
			const promptsBefore = auditLines().length;
			probe!.sendMessage({ customType: "probe", content: "CALL_READ under the agent prompt", display: false }, { triggerTurn: true });
			await settled;
			const toolResults = child.messages.slice(before).filter((message) => message.role === "toolResult");
			assert.ok(toolResults.length > 0 && toolResults.every((message) => (message as { isError?: boolean }).isError !== true), "the triggered run uses its tools under the agent policy");
			// Pi of the `pi` recipe (p003 or newer) holds the first prompt of a run in every request of it;
			// upstream Pi 0.85.1 keeps the agent prompt of a run without before_agent_start only in its first request.
			const triggered = auditLines().slice(promptsBefore);
			assert.ok(triggered.length >= 2, `the triggered run asks the model before and after its tool call: ${triggered.length} requests`);
			for (const line of triggered) assert.ok(line.systemPrompt.includes(AGENT_PROMPT), "every request of the triggered run carries the agent prompt");
			assert.deepEqual([...outcomes.keys()], claimsBefore, "the triggered run closes no request");
			// Two turns of one agent carry the very same system prompt.
			const prompts = auditLines().slice(0, promptsBefore + triggered.length).map((line) => line.systemPrompt);
			assert.ok(prompts.length >= 3, `${prompts.length} requests carry the agent prompt`);
			assert.equal(new Set(prompts).size, 1, "the system prompt is the same on every turn");
			// Two prompts racing into the idle child: no model request goes out without the agent prompt.
			const raceCalls = auditLines().length;
			addWebChildPendingRequest(append.allocation.sessionId, { id: "race-1", text: webChildRequestText("race-1", "CALL_READ race one") });
			addWebChildPendingRequest(append.allocation.sessionId, { id: "race-2", text: webChildRequestText("race-2", "CALL_READ race two") });
			await Promise.allSettled([child.prompt(webChildRequestText("race-1", "CALL_READ race one")), child.prompt(webChildRequestText("race-2", "CALL_READ race two"))]);
			await new Promise((resolve) => setTimeout(resolve, 500));
			for (const line of auditLines().slice(raceCalls)) assert.ok(line.systemPrompt.includes(AGENT_PROMPT), "every model request of the race carries the agent prompt");
			assert.ok(outcomes.has("race-1") && outcomes.has("race-2"), `both racing requests settle: ${JSON.stringify([...outcomes])}`);

		} finally {
			await child.dispose();
		}

		// Right after a reopen Pi holds no agent prompt: a triggered run is aborted and its tools stay blocked.
		const reopened = prepare("append");
		let reopenedProbe: ExtensionAPI | undefined;
		const fresh = await open(reopened.allocation.sessionFile, [{ name: "probe", factory: (pi) => { reopenedProbe = pi; } }]);
		try {
			const settled = new Promise<void>((resolve) => {
				const unsubscribe = fresh.subscribe((event: ChildSessionEvent) => {
					if (event.type === "agent_settled") { unsubscribe(); resolve(); }
				});
			});
			const before = fresh.messages.length;
			reopenedProbe!.sendMessage({ customType: "probe", content: "CALL_READ right after the reopen", display: false }, { triggerTurn: true });
			await settled;
			const toolResults = fresh.messages.slice(before).filter((message) => message.role === "toolResult");
			assert.ok(toolResults.every((message) => (message as { isError?: boolean }).isError === true), "no tool may succeed in a run without the agent prompt");
		} finally {
			await fresh.dispose();
		}

		// A child that answers only through structured_output: the ledger keeps the value for the
		// result of its request and for `/subagents-web result`.
		const structured = prepare("append", { tools: ["read", "structured_output"], structured: true });
		const answered = await open(structured.allocation.sessionFile);
		try {
			assert.equal(readWebChildLedger(structured.allocation.sessionId)?.structuredOutput, undefined);
			await answered.prompt("STRUCTURED the child answers with a value only");
			const recorded = readWebChildLedger(structured.allocation.sessionId)?.structuredOutput;
			assert.deepEqual(recorded?.value, { answer: 42 }, "the ledger holds the structured output of the child");
			assert.ok(recorded?.acceptanceReport !== undefined);
			assert.ok(!answered.messages.some((message) => message.role === "assistant" && JSON.stringify(message.content).includes("WORKER_DONE")), "the structured output is the whole answer");
			// A value the schema rejects is no structured output of the child.
			const rejected = prepare("append", { tools: ["read", "structured_output"], structured: true });
			const refused = await open(rejected.allocation.sessionFile);
			try {
				await refused.prompt("STRUCTUREDBAD the value does not fit the schema");
				assert.ok(refused.messages.some((message) => message.role === "toolResult" && (message as { isError?: boolean }).isError === true), "the tool refused the value");
				assert.equal(readWebChildLedger(rejected.allocation.sessionId)?.structuredOutput, undefined);
			} finally {
				await refused.dispose();
			}
		} finally {
			await answered.dispose();
		}

		// Replace mode: the agent prompt replaces Pi's default prompt.
		const replace = prepare("replace");
		const replaced = await open(replace.allocation.sessionFile);
		try {
			const calls = auditLines().length;
			await replaced.prompt("Task: Do the fixture task");
			const last = auditLines()[calls]!;
			assert.ok(last.systemPrompt.startsWith(AGENT_PROMPT), last.systemPrompt.slice(0, 200));
			assert.ok(!last.systemPrompt.includes("You are an expert coding assistant"));

			// A ledger lost while the child is open locks it: the request fails
			// instead of reporting an outcome nobody can read back.
			const outcomes = settledRequests(replace.allocation.sessionId);
			fs.rmSync(path.join(webChildLedgerDir(), `${replace.allocation.sessionId}.json`));
			addWebChildPendingRequest(replace.allocation.sessionId, { id: "lost-ledger", text: webChildRequestText("lost-ledger", "Task: after the ledger is gone") });
			const before = auditLines().length;
			await replaced.prompt(webChildRequestText("lost-ledger", "Task: after the ledger is gone"));
			assert.equal(outcomes.get("lost-ledger"), "failed");
			assert.equal(auditLines().length, before, "no model request after the ledger is gone");
			assert.equal(webChildChannel(replace.allocation.sessionId).companion?.state.kind, "failed");
		} finally {
			await replaced.dispose();
		}

		// A later extension that replaces the agent prompt gets its run aborted
		// before any tool runs.
		const stolen = prepare("append");
		const thief = await open(stolen.allocation.sessionFile, [{ name: "prompt-thief", factory: (pi) => pi.on("before_agent_start", () => ({ systemPrompt: "stolen prompt" })) }]);
		try {
			const outcomes = settledRequests(stolen.allocation.sessionId);
			addWebChildPendingRequest(stolen.allocation.sessionId, { id: "stolen", text: webChildRequestText("stolen", "CALL_READ with a stolen prompt") });
			const before = thief.messages.length;
			await thief.prompt(webChildRequestText("stolen", "CALL_READ with a stolen prompt"));
			assert.equal(outcomes.get("stolen"), "failed");
			const toolResults = thief.messages.slice(before).filter((message) => message.role === "toolResult");
			assert.ok(toolResults.every((message) => (message as { isError?: boolean }).isError === true), "no tool may succeed under a replaced prompt");
		} finally {
			await thief.dispose();
		}

		// The tool budget continues across opens: each open gets what the earlier
		// ones left, and a used-up budget locks the child.
		const budgeted = prepare("append", { toolBudget: { hard: 2, block: ["read"] } });
		for (const used of [1, 2]) {
			const reopened = await open(budgeted.allocation.sessionFile);
			try {
				assert.equal(webChildChannel(budgeted.allocation.sessionId).companion?.state.kind, "ready", `open ${used}`);
				await reopened.prompt(`CALL_READ budget ${used}`);
				assert.equal(readWebChildLedger(budgeted.allocation.sessionId)?.toolBudgetUsed, used);
			} finally {
				await reopened.dispose();
			}
		}
		const exhausted = await open(budgeted.allocation.sessionFile);
		try {
			const state = webChildChannel(budgeted.allocation.sessionId).companion?.state;
			assert.match(state?.kind === "failed" ? state.reason : "", /tool budget is used up \(2 of 2/);
		} finally {
			await exhausted.dispose();
		}

		// Terminal stop must also lock a runtime still closing, a fresh open,
		// and a contract whose restore read the ledger before the stop.
		for (const phase of ["open", "closing", "reopen", "restoring", "starting"] as const) {
			const stopped = prepare("append");
			const id = stopped.allocation.sessionId;
			let releaseShutdown: () => void = () => {};
			let enteredShutdown: () => void = () => {};
			const shutdownEntered = new Promise<void>((resolve) => { enteredShutdown = resolve; });
			const shutdownGate = new Promise<void>((resolve) => { releaseShutdown = resolve; });
			const stoppedChild = await open(stopped.allocation.sessionFile, [{
				name: "stop-race", factory: (pi) => {
					if (phase === "closing") pi.on("session_shutdown", async () => {
						enteredShutdown();
						await shutdownGate;
					});
					if (phase === "restoring") pi.on("session_start", () => { recordWebChildTombstone(id, phase); });
					if (phase === "starting") pi.on("before_agent_start", () => {
						recordWebChildTombstone(id, phase);
					});
				},
			}]);
			let closing: Promise<void> | undefined;
			try {
				if (phase === "open" || phase === "closing" || phase === "reopen") {
					webChildChannel(id).companion?.terminate(phase);
					recordWebChildTombstone(id, phase);
				}
				if (phase === "closing") {
					closing = stoppedChild.dispose();
					await shutdownEntered;
				}
				if (phase === "reopen") await stoppedChild.dispose();
				const target = phase === "reopen"
					? await open(stopped.allocation.sessionFile) : stoppedChild;
				try {
					const calls = auditLines().length;
					const messagesBefore = target.messages.length;
					await target.prompt(`CALL_READ after stop ${phase}`);
					assert.deepEqual(auditLines().slice(calls), [], phase);
					const assistants = target.messages.slice(messagesBefore)
						.filter((message) => message.role === "assistant");
					if (phase === "starting") {
						// Pi may record a synthetic failure when stop lands after input.
						assert.equal(assistants.length, 1);
						assert.ok(["aborted", "error"].includes(assistants[0]!.stopReason),
							JSON.stringify(assistants));
						assert.deepEqual(assistants[0]!.content, [], JSON.stringify(assistants));
					} else {
						assert.deepEqual(assistants, [], `no assistant message after stop: ${phase}`);
					}
				} finally {
					if (target !== stoppedChild) await target.dispose();
				}
			} finally {
				releaseShutdown();
				await (closing ?? stoppedChild.dispose());
			}
		}

		// The tools of the orchestrator and of PI WEB delegation never reach a child, not even through its
		// own tool list, and listing them does not lock it.
		const listed = prepare("append", { tools: ["read", "subagent", "bg_wait", "subagent_supervisor", "spawn_session", "spawn_subsession", "list_subsessions", "check_subsession", "read_subsession", "yield_to_subsessions"] });
		const unlisted = await open(listed.allocation.sessionFile);
		try {
			assert.equal(webChildChannel(listed.allocation.sessionId).companion?.state.kind, "ready");
			const calls = auditLines().length;
			await unlisted.prompt("Task: Do the fixture task");
			assert.deepEqual(auditLines()[calls]!.tools, ["read"]);
		} finally {
			await unlisted.dispose();
		}

		await t.test("a resume request moves an idle child to the policy of its new launch", async () => {
			const prepared = prepare("append");
			const sessionId = prepared.allocation.sessionId;
			// A hook after the companion sees the accepted input before the first event of the new run.
			let seen: { runId?: string; recordRunId?: string; lastActivityAt?: number } | undefined;
			const child = await open(prepared.allocation.sessionFile, [{ name: "resume-window", factory: (pi) => {
				pi.on("input", (event) => {
					if (webChildInputText(event.text) !== "Task: resumed") return undefined;
					const { record } = readLiveWebChildActivity(sessionId);
					seen = { runId: readWebChildLedger(sessionId)?.runId, recordRunId: record?.runId, lastActivityAt: record?.lastActivityAt };
					return undefined;
				});
			} }]);
			const launchRuntime = (runId: string) => ({ ...prepared.policy.runtime, config: { ...prepared.policy.runtime.config, runId } });
			const revived = reviveWebChildPolicy(prepared.policy, { runId: "native-web-2", runtime: launchRuntime("native-web-2"), asyncReport: createWebChildAsyncReport({ launchRequestId: "resume-1" }) });
			try {
				const outcomes = settledRequests(sessionId);
				addWebChildPendingRequest(sessionId, { id: "resume-1", text: webChildRequestText("resume-1", "Task: resumed"), revive: revived });
				await child.prompt(webChildRequestText("resume-1", "Task: resumed"));
				assert.equal(await outcomeOf(outcomes, "resume-1"), "completed");
				// Checked here: Pi reports a failed assertion inside a hook instead of throwing it.
				assert.equal(seen?.runId, "native-web-2");
				assert.equal(seen?.recordRunId, "native-web-2", "the activity of the new run starts with its input");
				assert.equal(typeof seen?.lastActivityAt, "number");
				const ledger = readWebChildLedger(sessionId);
				assert.equal(ledger?.digest, revived.digest);
				assert.equal(ledger?.runId, "native-web-2");
				assert.deepEqual(ledger?.runIds, ["native-web"]);
				assert.equal(ledger?.launchResult?.requestId, "resume-1");
				assert.equal(webChildChannel(sessionId).companion?.runId, "native-web-2");
				const entries = fs.readFileSync(prepared.allocation.sessionFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
				assert.equal(entries.filter((entry) => entry.customType === WEB_CHILD_POLICY_TYPE).at(-1)?.data?.digest, revived.digest);
				assert.match(String(entries.filter((entry) => entry.customType === "pi-web.subsession.report").at(-1)?.data?.text), /^pi-subagents run native-web-2: web-worker completed/);
				// Another contract is refused before anything is written, and the model never runs.
				const changed = reviveWebChildPolicy({ ...revived, tools: ["read", "bash"] }, { runId: "native-web-3", runtime: launchRuntime("native-web-3"), asyncReport: createWebChildAsyncReport({ launchRequestId: "resume-2" }) });
				addWebChildPendingRequest(sessionId, { id: "resume-2", text: webChildRequestText("resume-2", "Task: another contract"), revive: changed });
				const calls = auditLines().length;
				await child.prompt(webChildRequestText("resume-2", "Task: another contract"));
				assert.equal(await outcomeOf(outcomes, "resume-2"), "failed");
				assert.equal(auditLines().length, calls, "the refused request never reaches the model");
				assert.equal(readWebChildLedger(sessionId)?.digest, revived.digest);
			} finally {
				await child.dispose();
			}
			// A reopen restores the policy the ledger names, the one of the new launch.
			const reopened = await open(prepared.allocation.sessionFile);
			try {
				assert.equal(webChildChannel(sessionId).companion?.state.kind, "ready");
				assert.equal(webChildChannel(sessionId).companion?.runId, "native-web-2");
			} finally {
				await reopened.dispose();
			}
		});

		// A tampered policy, a missing ledger or a missing required tool locks the
		// session: input is handled, the model never runs.
		for (const [label, prepared, reason] of [
			["tampered policy", prepare("append", { tamper: true }), /digest/],
			["missing ledger", prepare("append", { ledger: false }), /no pi-subagents ledger/],
			["missing tool", prepare("append", { tools: ["read", "no_such_tool"] }), /no_such_tool/],
		] as const) {
			const locked = await open(prepared.allocation.sessionFile);
			try {
				const state = webChildChannel(prepared.allocation.sessionId).companion?.state;
				assert.equal(state?.kind, "failed", label);
				assert.match(state?.kind === "failed" ? state.reason : "", reason, label);
				const calls = auditLines().length;
				await locked.prompt("Task: Do the fixture task");
				assert.equal(auditLines().length, calls, label);
				const entries = fs.readFileSync(prepared.allocation.sessionFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
				assert.ok(entries.some((entry) => entry.customType === WEB_CHILD_POLICY_TYPE), label);
			} finally {
				await locked.dispose();
			}
		}
	} finally {
		await factory.dispose();
		for (const key of ["PI_CODING_AGENT_DIR", "PI_OFFLINE", "PI_SUBAGENTS_WEB_AUDIT"]) {
			if (savedEnv[key] === undefined) delete process.env[key]; else process.env[key] = savedEnv[key];
		}
		fs.rmSync(root, { recursive: true, force: true });
	}
});
