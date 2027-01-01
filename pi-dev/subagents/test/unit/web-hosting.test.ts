import assert from "node:assert/strict";
import * as fs from "node:fs";
import fsDefault from "node:fs";
import * as http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it, mock } from "node:test";
import { isWebChildSession, parseWebChildModel } from "../../src/web/companion.ts";
import {
	PI_WEB_PROMPT_IDLE_ONLY_CAPABILITY,
	PI_WEB_SESSION_FILE_CAPABILITY,
	PI_WEB_SESSION_HISTORY_CAPABILITY,
	PI_WEB_SUBSESSION_CLAIM_CAPABILITY,
	PI_WEB_SUBSESSION_LABEL_CAPABILITY,
	PI_WEB_SUBSESSION_QUIET_CAPABILITY,
	PI_WEB_SESSION_TARGET_CAPABILITY,
	createPiWebDaemonForTest,
	detectPiWebDaemon,
	isPiWebSessiondEntrypoint,
	piWebDataDir,
	piWebEndpoint,
	readProcessStartTime,
	resetPiWebDaemonDetection,
} from "../../src/web/daemon.ts";
import { openWebSession, webLaunchRefusal } from "../../src/web/host-integration.ts";
import {
	allocateWebChildSessionFile,
	createWebChildPolicy,
	deserializeChildRuntimeConfig,
	findWebChildPolicyEntry,
	listWebChildLedgers,
	loadWebChildLedger,
	matchWebChildLedgers,
	parseWebChildSessionFile,
	prepareWebChildSessionFile,
	readWebChildLedger,
	applyWebChildLaunchIdentity,
	reviveWebChildPolicy,
	serializeChildRuntimeConfig,
	updateWebChildLedger,
	webChildContractDigest,
	webChildLedgerDir,
	verifyWebChildPolicy,
	writeWebChildLedger,
	WEB_CHILD_POLICY_TYPE,
	type WebChildLedgerProblem,
	type WebChildLedger,
} from "../../src/web/policy.ts";
import { publishWebCompanionState } from "../../src/web/registry.ts";
import { webChildResumeRefusal, webChildrenListText } from "../../src/web/slash.ts";
import { childSupervisorMetadata, type ChildRuntimeConfig } from "../../src/runs/shared/child-runtime-config.ts";
import { renderWebChildSystemPrompt, splitPiWebHostSections, webChildPromptOptions } from "../../src/web/prompt.ts";
import { buildSystemPrompt } from "../../src/web/system-prompt.ts";

const tempDirs: string[] = [];
function tempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-web-"));
	tempDirs.push(dir);
	return dir;
}
after(() => {
	for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const SESSION_FACTS = "<pi_web_session_environment>\nFacts about the PI WEB session this agent runs in:\n- fact\n</pi_web_session_environment>";
const DOCKER_FACTS = "<pi_web_docker_environment>\nFacts about the environment this session runs in:\n- docker\n</pi_web_docker_environment>";

function policy(overrides: Partial<Parameters<typeof createWebChildPolicy>[0]> = {}) {
	return createWebChildPolicy({
		runId: "run-1",
		agent: "worker",
		childIndex: 0,
		cwd: "/work",
		parentSessionFile: "/sessions/parent.jsonl",
		model: "faux/worker:low",
		tools: ["read"],
		systemPromptMode: "append",
		agentPrompt: "<active_agent name=\"worker\"/>\n\nYou are the worker.",
		noSkills: true,
		noContextFiles: false,
		runtime: { config: { runId: "run-1", agent: "worker", depth: 1, fanoutChild: false, fast: false, waitTool: { enabled: false } }, bindings: [] },
		...overrides,
	});
}

describe("PI WEB host sections", () => {
	it("separates the operator append text from PI WEB's trailing sections", () => {
		assert.deepEqual(splitPiWebHostSections(`operator text\n\n${SESSION_FACTS}\n\n${DOCKER_FACTS}`), { operator: "operator text", host: [SESSION_FACTS, DOCKER_FACTS] });
		assert.deepEqual(splitPiWebHostSections(SESSION_FACTS), { host: [SESSION_FACTS] });
		assert.deepEqual(splitPiWebHostSections("operator only"), { operator: "operator only", host: [] });
		assert.deepEqual(splitPiWebHostSections(undefined), { host: [] });
	});

	it("does not treat a tag inside the operator text as a PI WEB section", () => {
		const glued = `operator <pi_web_session_environment>\nnot ours\n</pi_web_session_environment>`;
		assert.deepEqual(splitPiWebHostSections(glued), { operator: glued, host: [] });
	});

	it("keeps upstream replace and append semantics and PI WEB facts after the agent prompt", () => {
		const options = { customPrompt: "SYSTEM.md", appendSystemPrompt: `APPEND_SYSTEM.md\n\n${SESSION_FACTS}`, cwd: "/work", contextFiles: [{ path: "/work/AGENTS.md", content: "ctx" }], skills: [] };
		const append = webChildPromptOptions(policy(), options);
		assert.equal(append.customPrompt, "SYSTEM.md");
		assert.equal(append.appendSystemPrompt, `<active_agent name="worker"/>\n\nYou are the worker.\n\n${SESSION_FACTS}`);
		const replace = webChildPromptOptions(policy({ systemPromptMode: "replace", noContextFiles: true }), options);
		assert.equal(replace.customPrompt, "<active_agent name=\"worker\"/>\n\nYou are the worker.");
		assert.equal(replace.appendSystemPrompt, `APPEND_SYSTEM.md\n\n${SESSION_FACTS}`);
		assert.deepEqual(replace.contextFiles, []);
	});

	it("renders only when the pinned renderer reproduces Pi's base prompt", () => {
		const options = { customPrompt: "SYSTEM.md", appendSystemPrompt: SESSION_FACTS, cwd: "/work" };
		const base = buildSystemPrompt(options);
		const rendered = renderWebChildSystemPrompt(policy(), options, base);
		assert.ok(rendered.startsWith("SYSTEM.md\n\n<active_agent name=\"worker\"/>"));
		assert.ok(rendered.includes(SESSION_FACTS));
		assert.throws(() => renderWebChildSystemPrompt(policy(), options, `${base}\nchanged by another extension`), /pinned Pi system prompt renderer/);
	});
});

describe("PI WEB child policy and session file", () => {
	it("detects any change to the policy", () => {
		const value = policy();
		assert.ok("policy" in verifyWebChildPolicy(structuredClone(value)));
		assert.match((verifyWebChildPolicy({ ...value, tools: ["read", "bash"] }) as { error: string }).error, /digest/);
		assert.match((verifyWebChildPolicy({ ...value, schemaVersion: 2 }) as { error: string }).error, /schema/);
	});

	it("writes a never-executed child file Pi and PI WEB can open", () => {
		const dir = tempDir();
		const allocation = allocateWebChildSessionFile(dir);
		assert.deepEqual(parseWebChildSessionFile(allocation.sessionFile), allocation);
		const value = policy();
		prepareWebChildSessionFile({ allocation, parentSessionFile: "/sessions/parent.jsonl", cwd: "/work", name: "worker: task\nline", policy: value });
		const text = fs.readFileSync(allocation.sessionFile, "utf8");
		assert.ok(text.endsWith("\n"));
		const [header, info, custom] = text.trim().split("\n").map((line) => JSON.parse(line));
		assert.deepEqual(header, { type: "session", version: 3, id: allocation.sessionId, timestamp: allocation.timestamp, cwd: "/work", parentSession: "/sessions/parent.jsonl", piSubagentsChild: true });
		assert.equal(info.type, "session_info");
		assert.equal(info.parentId, null);
		assert.equal(info.name, "worker: task line");
		assert.equal(custom.parentId, info.id);
		assert.equal(custom.customType, WEB_CHILD_POLICY_TYPE);
		assert.deepEqual(findWebChildPolicyEntry([info, custom]), value);
		assert.deepEqual(fs.readdirSync(dir), [path.basename(allocation.sessionFile)]);
		assert.throws(() => prepareWebChildSessionFile({ allocation, parentSessionFile: "/p", cwd: "/work", name: "x", policy: value }), /already exists/);
	});

	it("puts the entries of a fork between the header and the child's own entries", () => {
		const dir = tempDir();
		const allocation = allocateWebChildSessionFile(dir);
		const inherited = [
			{ type: "message", id: "a1", parentId: null, timestamp: "2026-11-08T00:00:00.000Z", message: { role: "user", content: "Remember: 42", timestamp: 1 } },
			{ type: "label", id: "a2", parentId: "a1", timestamp: "2026-11-08T00:00:01.000Z", targetId: "a1", label: "start" },
		];
		prepareWebChildSessionFile({ allocation, parentSessionFile: "/sessions/parent.jsonl", cwd: "/work", name: "worker: task", policy: policy(), inherited });
		const [header, ...entries] = fs.readFileSync(allocation.sessionFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
		assert.equal(header.id, allocation.sessionId);
		assert.equal(header.piSubagentsChild, true);
		assert.deepEqual(entries.slice(0, 2), inherited);
		const [info, custom] = entries.slice(2);
		assert.equal(info.type, "session_info");
		assert.equal(info.parentId, "a2", "the child's branch runs through the copied history");
		assert.equal(custom.parentId, info.id);
		assert.equal(custom.customType, WEB_CHILD_POLICY_TYPE);
		assert.equal(new Set(entries.map((entry) => entry.id)).size, entries.length, "no id of the child repeats one of the history");
	});

	it("records the closures of the runtime config and restores only the known observers", () => {
		const captured: unknown[] = [];
		const config = {
			runId: "run-1", agent: "worker", depth: 1, fanoutChild: false, fast: false, waitTool: { enabled: true, defaultTimeoutMs: 5 },
			structuredOutput: { schema: { type: "object" }, capture: () => {} },
			watchdogStatus: () => {},
			toolDiagnostic: () => {},
			runtimeAcknowledgements: () => {},
			runtimeState: { live: new Map() },
		} as never;
		const serialized = serializeChildRuntimeConfig(config);
		assert.deepEqual(serialized.bindings.sort(), ["runtimeAcknowledgements", "structuredOutput.capture", "toolDiagnostic", "watchdogStatus"]);
		assert.equal("runtimeState" in serialized.config, false);
		const restored = deserializeChildRuntimeConfig(serialized, { structuredOutput: (value) => captured.push(value), watchdogStatus: (event) => captured.push(event) });
		restored.structuredOutput!.capture({ answer: 42 }, undefined);
		restored.watchdogStatus!({ kind: "status" } as never);
		assert.deepEqual(captured, [{ answer: 42 }, { kind: "status" }]);
		assert.equal(restored.toolDiagnostic, undefined);
		const unknown = serializeChildRuntimeConfig({ ...(config as object), permissions: { rules: new Map() } } as never);
		assert.ok(unknown.bindings.includes("permissions.rules"));
		assert.throws(() => deserializeChildRuntimeConfig(unknown, { structuredOutput: () => {}, watchdogStatus: () => {} }), /permissions\.rules/);
	});

	it("tells a missing ledger from an unreadable one", () => {
		const missing = "0193a2b4-0000-7000-8000-0000000000aa";
		assert.match((loadWebChildLedger(missing) as { error: string }).error, /no pi-subagents ledger/);
		fs.mkdirSync(webChildLedgerDir(), { recursive: true });
		fs.writeFileSync(path.join(webChildLedgerDir(), `${missing}.json`), "{ broken");
		assert.match((loadWebChildLedger(missing) as { error: string }).error, /not valid JSON/);
		fs.writeFileSync(path.join(webChildLedgerDir(), `${missing}.json`), JSON.stringify({ schemaVersion: 1, sessionId: "someone-else", digest: "d" }));
		assert.match((loadWebChildLedger(missing) as { error: string }).error, /does not describe this child/);
		const full = { schemaVersion: 1, sessionId: missing, sessionFile: "/s.jsonl", cwd: "/work", parentSessionFile: "/p.jsonl", runId: "r", agent: "worker", digest: "d", state: "stopped", updatedAt: "now", terminated: { at: "now", reason: "user" } };
		const damaged = [
			{ schemaVersion: 1, sessionId: missing, digest: "d" },
			{ ...full, terminated: undefined },
			{ ...full, state: "gone" },
			{ ...full, terminated: { at: "now" } },
			{ ...full, toolBudgetUsed: -1 },
		];
		for (const ledger of damaged) {
			fs.writeFileSync(path.join(webChildLedgerDir(), `${missing}.json`), JSON.stringify(ledger));
			assert.match((loadWebChildLedger(missing) as { error: string }).error, /incomplete or damaged/, JSON.stringify(ledger));
		}
		fs.writeFileSync(path.join(webChildLedgerDir(), `${missing}.json`), JSON.stringify(full));
		assert.equal(readWebChildLedger(missing)?.terminated?.reason, "user");
	});

	it("keeps a terminal stop in the ledger across later outcome updates", () => {
		const sessionId = "0193a2b4-0000-7000-8000-000000000001";
		writeWebChildLedger({ schemaVersion: 1, sessionId, sessionFile: "/s.jsonl", cwd: "/work", parentSessionFile: "/p.jsonl", runId: "r", agent: "worker", digest: "d", state: "running", updatedAt: new Date().toISOString() });
		updateWebChildLedger(sessionId, { state: "stopped", terminated: { at: "now", reason: "user" } });
		updateWebChildLedger(sessionId, { state: "settled" });
		const ledger = readWebChildLedger(sessionId);
		assert.equal(ledger?.state, "stopped");
		assert.deepEqual(ledger?.terminated, { at: "now", reason: "user" });
	});

	for (const operation of ["writeFileSync", "fsyncSync", "renameSync"] as const) {
		it(`cleans temporary ledgers on ${operation} failure`, () => {
			const sessionId = allocateWebChildSessionFile(tempDir()).sessionId;
			const ledger = {
				schemaVersion: 1 as const, sessionId, sessionFile: "/s.jsonl", cwd: "/work",
				parentSessionFile: "/p.jsonl", runId: "r", agent: "worker", digest: "d",
				state: "running" as const, updatedAt: "now",
			};
			writeWebChildLedger(ledger);
			for (const code of ["ENOSPC", "EIO", "EACCES"]) {
				const original = fsDefault[operation];
				const failure = Object.assign(new Error(`${operation}: ${code}`), { code });
				try {
					Object.assign(fsDefault, { [operation]: () => { throw failure; } });
					syncBuiltinESMExports();
					assert.throws(() => writeWebChildLedger(ledger), (error) => (error as Error).cause === failure);
					assert.deepEqual(fs.readdirSync(webChildLedgerDir()).filter((name) =>
						name.includes(sessionId) && name.endsWith(".tmp")), []);
				} finally {
					Object.assign(fsDefault, { [operation]: original });
					syncBuiltinESMExports();
				}
			}
		});
	}

	it("lists many unreadable ledgers for one ladder of waits and names each", () => {
		const previous = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = tempDir();
		const read = fsDefault.readFileSync;
		const logged = mock.method(console, "error", () => {});
		try {
			fs.mkdirSync(webChildLedgerDir(), { recursive: true });
			const ids = ["child-1", "child-2", "child-3", "child-4", "child-5"];
			for (const id of ids) fs.writeFileSync(path.join(webChildLedgerDir(), `${id}.json`), "{}");
			let reads = 0;
			fsDefault.readFileSync = (() => {
				reads += 1;
				throw Object.assign(new Error("EIO"), { code: "EIO" });
			}) as typeof read;
			syncBuiltinESMExports();
			const problems: WebChildLedgerProblem[] = [];
			assert.deepEqual(listWebChildLedgers(undefined, problems), []);
			assert.equal(reads, ids.length + 3, "three repeated reads in all, not three for each ledger");
			assert.deepEqual(problems.map((problem) => [problem.sessionId, problem.damaged]).sort(), ids.map((id) => [id, false]));
			assert.equal(logged.mock.callCount(), ids.length);
		} finally {
			fsDefault.readFileSync = read;
			syncBuiltinESMExports();
			logged.mock.restore();
			if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previous;
		}
	});

	it("keeps a recorded stop whose directory cannot be flushed and logs the directory", () => {
		const sessionId = "0193a2b4-0000-7000-8000-000000000002";
		const ledger = { schemaVersion: 1 as const, sessionId, sessionFile: "/s.jsonl", cwd: "/work", parentSessionFile: "/p.jsonl", runId: "r", agent: "worker", digest: "d", state: "running" as const, updatedAt: new Date().toISOString() };
		writeWebChildLedger(ledger);
		const original = fsDefault.fsyncSync;
		// The file is flushed first and the directories above it after the rename.
		const failDirectoryFlush = (code: string) => {
			let calls = 0;
			fsDefault.fsyncSync = (fd) => {
				calls += 1;
				if (calls > 1) throw Object.assign(new Error(`${code}: directory flush`), { code });
				original(fd);
			};
			syncBuiltinESMExports();
		};
		const logged = mock.method(console, "error", () => {});
		try {
			for (const code of ["EIO", "EACCES", "EINVAL"]) {
				logged.mock.resetCalls();
				failDirectoryFlush(code);
				// A failed directory flush follows rename; the tombstone is already visible.
				updateWebChildLedger(sessionId, { state: "stopped", terminated: { at: "now", reason: "user" } });
				assert.deepEqual(readWebChildLedger(sessionId)?.terminated, { at: "now", reason: "user" });
				assert.equal(readWebChildLedger(sessionId)?.state, "stopped");
				const line = `[pi-subagents] Could not flush the directory: ${webChildLedgerDir()} (${code})`;
				assert.ok(logged.mock.calls.some((call) => call.arguments[0] === line), code);
			}
		} finally {
			logged.mock.restore();
			fsDefault.fsyncSync = original;
			syncBuiltinESMExports();
		}
	});

	it("recognizes a child by any sign that can still be read and never by a failure alone", () => {
		const dir = tempDir();
		const failure = () => { throw Object.assign(new Error("EIO"), { code: "EIO" }); };
		const policyEntry = { type: "custom", customType: WEB_CHILD_POLICY_TYPE, data: { digest: "ancestor" } };
		const markedFile = path.join(dir, "marked.jsonl");
		fs.writeFileSync(markedFile, `${JSON.stringify({ type: "session", piSubagentsChild: true })}\n`);
		const plainFile = path.join(dir, "plain.jsonl");
		fs.writeFileSync(plainFile, `${JSON.stringify({ type: "session" })}\n`);
		const ledgered = allocateWebChildSessionFile(dir).sessionId;
		writeWebChildLedger({ schemaVersion: 1, sessionId: ledgered, sessionFile: "/s.jsonl", cwd: "/work", parentSessionFile: "/p.jsonl", runId: "r", agent: "worker", digest: "d", state: "running", updatedAt: new Date().toISOString() });
		const session = (manager: Record<string, () => unknown>) => ({ sessionManager: manager as never });
		const healthy = { getSessionId: () => allocateWebChildSessionFile(dir).sessionId, getSessionFile: () => plainFile, getEntries: () => [] };
		assert.equal(isWebChildSession(session(healthy)), false);
		assert.equal(isWebChildSession(session({ getSessionId: failure, getSessionFile: failure, getEntries: failure })), false);
		assert.equal(isWebChildSession(session({ ...healthy, getSessionFile: () => null })), false);
		assert.equal(isWebChildSession(session({ getSessionId: failure, getSessionFile: failure, getEntries: () => [policyEntry] })), true);
		assert.equal(isWebChildSession(session({ ...healthy, getEntries: failure, getSessionFile: () => markedFile })), true);
		assert.equal(isWebChildSession(session({ ...healthy, getEntries: failure, getSessionId: () => ledgered })), true);
		assert.equal(isWebChildSession(session({ ...healthy, getSessionFile: failure, getSessionId: () => ledgered })), true);
		assert.equal(isWebChildSession(session({ ...healthy, getSessionId: failure, getSessionFile: () => markedFile })), true);
	});

	it("names a resumed launch by the stored contract with its own run id, report and launch fields of the runtime", () => {
		const storedConfig = { runId: "run-1", agent: "worker", depth: 1, fanoutChild: false, fast: false, waitTool: { enabled: false }, supervisorChannelDir: "/tmp/sup/run-1-worker-0", childWatchdog: { runId: "run-1", agent: "worker" } };
		const storedAcceptance = { level: "checked", explicit: true, inferredReason: [], criteria: [], evidence: ["tests"], verify: [], stopRules: [] };
		const stored = policy({ asyncReport: { launchRequestId: "first", outputPath: "/work/out.md", acceptance: storedAcceptance, acceptanceReportOptional: true }, runtime: { config: storedConfig, bindings: ["watchdogStatus"] } });
		// The new launch was built from a changed agent file: only what names the launch is taken from it.
		const launchConfig = { runId: "run-2", agent: "worker", depth: 1, fanoutChild: false, fast: true, waitTool: { enabled: true }, supervisorChannelDir: "/tmp/sup/run-2-worker-0", childWatchdog: { runId: "run-2", agent: "worker", idleMs: 5 } };
		// The acceptance computed anew for the new task is not the one the stored agent prompt asks for.
		const launchReport = { launchRequestId: "second", acceptance: { level: "attested", explicit: false, inferredReason: ["default"], criteria: [], evidence: [], verify: [], stopRules: [] }, acceptanceReportOptional: false, unserializable: ["stagedIndexBaseline"] };
		const revived = reviveWebChildPolicy(stored, { runId: "run-2", runtime: { config: launchConfig, bindings: [] }, asyncReport: launchReport });
		assert.equal(revived.runId, "run-2");
		assert.deepEqual(revived.asyncReport, { launchRequestId: "second", acceptance: storedAcceptance, acceptanceReportOptional: true, unserializable: ["stagedIndexBaseline"] });
		assert.deepEqual(revived.runtime, { config: { ...storedConfig, runId: "run-2", supervisorChannelDir: "/tmp/sup/run-2-worker-0", childWatchdog: { runId: "run-2", agent: "worker" } }, bindings: ["watchdogStatus"] });
		const { runId: _runId, asyncReport: _report, digest: _digest, runtime: _runtime, ...contract } = revived;
		const { runId: _storedRunId, asyncReport: _storedReport, digest: _storedDigest, runtime: _storedRuntime, ...storedContract } = stored;
		assert.deepEqual(contract, storedContract);
		assert.ok("policy" in verifyWebChildPolicy(revived));
		assert.notEqual(revived.digest, stored.digest);
		assert.equal(webChildContractDigest(revived), webChildContractDigest(stored));
		// A child launched under the Pi of an earlier release resumes under the Pi of this one.
		const earlier = { ...stored, piVersion: "0.84.0" };
		assert.equal(webChildContractDigest(reviveWebChildPolicy(earlier, { runId: "run-2", runtime: { config: launchConfig, bindings: [] }, asyncReport: {} })), webChildContractDigest(earlier));
		assert.notEqual(webChildContractDigest(policy({ tools: ["read", "bash"] })), webChildContractDigest(stored));
	});

	it("moves the config the hooks of an open child read to the launch of its resumed policy, the watchdog object in place", () => {
		const storedConfig = { runId: "run-1", agent: "worker", childIndex: 0, depth: 1, fanoutChild: false, fast: false, waitTool: { enabled: false }, orchestratorSessionId: "parent", supervisorChannelDir: "/tmp/sup/run-1-worker-0", childWatchdog: { runId: "run-1", agent: "worker" } };
		const stored = policy({ runtime: { config: storedConfig, bindings: [] } });
		const revived = reviveWebChildPolicy(stored, { runId: "run-2", runtime: { config: { ...storedConfig, runId: "run-2", supervisorChannelDir: "/tmp/sup/run-2-worker-0" }, bindings: [] }, asyncReport: {} });
		const hooksConfig: Record<string, unknown> = structuredClone(storedConfig);
		const watchdog = hooksConfig.childWatchdog;
		// The hooks read through an object whose prototype is this config, as createChildHooks builds it.
		const runtime = Object.create(hooksConfig) as ChildRuntimeConfig;
		applyWebChildLaunchIdentity(hooksConfig, revived);
		assert.equal(hooksConfig.childWatchdog, watchdog, "the watchdog keeps the object it holds");
		assert.deepEqual(watchdog, { runId: "run-2", agent: "worker" });
		assert.deepEqual(childSupervisorMetadata(runtime), { channelDir: "/tmp/sup/run-2-worker-0", runId: "run-2", agent: "worker", childIndex: 0, orchestratorSessionId: "parent" });
	});

	it("finds a child by its session id, any of its run ids or a unique session id prefix", () => {
		const ledger = (sessionId: string, runId: string, runIds?: string[]): WebChildLedger => ({ schemaVersion: 1, sessionId, sessionFile: `/work/${sessionId}.jsonl`, cwd: "/work", parentSessionFile: "/work/parent.jsonl", runId, agent: "worker", digest: "d", state: "settled", updatedAt: "2026-12-21T00:00:00.000Z", ...(runIds ? { runIds } : {}) });
		const ledgers = [ledger("aaaa-1", "run-3", ["run-1", "run-2"]), ledger("aaab-2", "run-9")];
		const ids = (reference: string) => matchWebChildLedgers(ledgers, reference).map((item) => item.sessionId);
		assert.deepEqual(ids("run-1"), ["aaaa-1"], "an earlier run id");
		assert.deepEqual(ids("run-3"), ["aaaa-1"], "the latest run id");
		assert.deepEqual(ids("aaab-2"), ["aaab-2"]);
		assert.deepEqual(ids("aaab"), ["aaab-2"]);
		assert.deepEqual(ids("aaa"), ["aaaa-1", "aaab-2"], "an ambiguous prefix names both");
		assert.deepEqual(ids("  "), []);
	});

	it("lists the PI WEB children of a parent, latest updated first, with why one cannot be resumed", () => {
		const dir = tempDir();
		const parent = path.join(dir, "parent.jsonl");
		const ctx = { sessionManager: { getSessionFile: () => parent } } as never;
		const child = (sessionId: string, at: string, extra: Partial<WebChildLedger> = {}): WebChildLedger => {
			const sessionFile = path.join(dir, `${sessionId}.jsonl`);
			fs.writeFileSync(sessionFile, "{}\n");
			const ledger: WebChildLedger = { schemaVersion: 1, sessionId, sessionFile, cwd: dir, parentSessionFile: parent, runId: `run-${sessionId}`, agent: "worker", digest: "d", state: "settled", updatedAt: at, ...extra };
			writeWebChildLedger(ledger);
			return ledger;
		};
		const idle = child("list-idle", "2026-12-21T00:00:01.000Z");
		const stopped = child("list-stopped", "2026-12-21T00:00:02.000Z", { state: "stopped", terminated: { at: "2026-12-21T00:00:02.000Z", reason: "by test" } });
		const gone = child("list-gone", "2026-12-21T00:00:03.000Z");
		fs.rmSync(gone.sessionFile);
		const busy = child("list-busy", "2026-12-21T00:00:04.000Z");
		publishWebCompanionState(busy.sessionId, { generation: 1, state: { kind: "ready", digest: "d" }, isIdle: () => false, hasPendingMessages: () => false, terminate: () => {}, currentRequestIds: () => [], noteAbort: () => {}, releaseRequest: () => {} });
		try {
			const lines = webChildrenListText(ctx).split("\n");
			assert.match(lines[0]!, /^PI WEB children \(up to 10; latest updated first/);
			assert.deepEqual(lines.filter((line) => line.startsWith("- ")).map((line) => line.split(" | ")[0]), ["- list-busy", "- list-gone", "- list-stopped", "- list-idle"]);
			assert.ok(lines.includes("  resumability: not resumable (running – use steer)"));
			assert.ok(lines.includes(`  resumability: not resumable (session file is missing: ${gone.sessionFile})`));
			assert.ok(lines.includes("  resumability: not resumable (stopped (by test))"));
			assert.ok(lines.includes("  resume: subagent({ action: \"resume\", id: \"list-idle\", message: \"...\" })"));
			assert.equal(lines.filter((line) => line.startsWith("  resume: ")).length, 1, "only the idle child is offered for resume");
			assert.match(webChildResumeRefusal(busy) ?? "", /list-busy is running a turn; action='resume' only revives an idle child\. Send live input with subagent\(\{ action: "steer"/);
			assert.equal(webChildResumeRefusal(stopped), "Child list-stopped cannot be resumed: stopped (by test).");
			assert.equal(webChildResumeRefusal(idle), undefined);
			// Ten newer children that cannot be resumed: the last place of the list goes to the resumable one.
			for (let index = 0; index < 10; index++) child(`list-new-${index}`, `2026-12-21T00:01:${String(index).padStart(2, "0")}.000Z`, { state: "stopped", terminated: { at: "2026-12-21T00:01:00.000Z", reason: "by test" } });
			const limited = webChildrenListText(ctx).split("\n").filter((line) => line.startsWith("- ")).map((line) => line.split(" | ")[0]);
			assert.equal(limited.length, 10);
			assert.deepEqual(limited.slice(0, 9), ["- list-new-9", "- list-new-8", "- list-new-7", "- list-new-6", "- list-new-5", "- list-new-4", "- list-new-3", "- list-new-2", "- list-new-1"]);
			assert.equal(limited[9], "- list-idle");
		} finally {
			publishWebCompanionState(busy.sessionId, undefined);
		}
		assert.equal(webChildrenListText({ sessionManager: { getSessionFile: () => path.join(dir, "other.jsonl") } } as never), "No PI WEB children in the active parent session.");
	});

	it("parses agent model references with and without a thinking suffix", () => {
		assert.deepEqual(parseWebChildModel("faux/worker:low"), { provider: "faux", id: "worker", thinking: "low" });
		assert.deepEqual(parseWebChildModel("openrouter/vendor/model:free"), { provider: "openrouter", id: "vendor/model:free" });
		assert.throws(() => parseWebChildModel("worker"), /provider\/id/);
	});
});

describe("PI WEB daemon detection", () => {
	it("finds only the daemon whose owner marker names this process", () => {
		const dataDir = tempDir();
		const env = { PI_WEB_SESSION: "1", PI_WEB_DATA_DIR: dataDir };
		const marker = path.join(dataDir, "sessiond-owner.json");
		const endpoint = path.join(dataDir, "sessiond.sock");
		assert.equal(piWebDataDir(env), dataDir);
		assert.deepEqual(piWebEndpoint(env), { endpoint: { kind: "socket", socketPath: endpoint }, description: endpoint });
		resetPiWebDaemonDetection();
		fs.writeFileSync(marker, JSON.stringify({ pid: process.pid + 1, startedAt: "x", endpoint }));
		assert.equal(detectPiWebDaemon(env), undefined);
		const startTime = readProcessStartTime(process.pid);
		fs.writeFileSync(marker, JSON.stringify({ pid: process.pid, startedAt: "x", ...(startTime ? { processStartTime: startTime } : {}), endpoint }));
		resetPiWebDaemonDetection();
		assert.equal(detectPiWebDaemon(env)?.dataDir, dataDir);
		resetPiWebDaemonDetection();
		assert.equal(detectPiWebDaemon({ ...env, PI_WEB_SESSION: undefined }), undefined);
		fs.writeFileSync(marker, JSON.stringify({ pid: process.pid, startedAt: "x", processStartTime: "not-this-process", endpoint }));
		resetPiWebDaemonDetection();
		assert.equal(detectPiWebDaemon(env), undefined);
		resetPiWebDaemonDetection();
	});

	it("refuses to fall back to in-process children inside a pi-web daemon whose marker is broken", () => {
		const dir = tempDir();
		const pkg = path.join(dir, "node_modules", "@raven428", "pi-web");
		fs.mkdirSync(path.join(pkg, "dist", "server"), { recursive: true });
		fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@raven428/pi-web" }));
		fs.writeFileSync(path.join(pkg, "dist", "server", "sessiond.js"), "");
		fs.mkdirSync(path.join(dir, "node_modules", ".bin"));
		const bin = path.join(dir, "node_modules", ".bin", "pi-web-sessiond");
		fs.symlinkSync(path.join(pkg, "dist", "server", "sessiond.js"), bin);
		fs.writeFileSync(path.join(dir, "other.js"), "");
		assert.equal(isPiWebSessiondEntrypoint(bin), true);
		assert.equal(isPiWebSessiondEntrypoint(path.join(dir, "other.js")), false);
		const env = { PI_WEB_SESSION: "1", PI_WEB_DATA_DIR: path.join(dir, "data") };
		resetPiWebDaemonDetection();
		assert.throws(() => detectPiWebDaemon(env, bin), /owner marker .* is missing, unreadable or names another process/);
		fs.mkdirSync(env.PI_WEB_DATA_DIR);
		fs.writeFileSync(path.join(env.PI_WEB_DATA_DIR, "sessiond-owner.json"), "{ broken");
		assert.throws(() => detectPiWebDaemon(env, bin), /owner marker/);
		assert.equal(detectPiWebDaemon(env, path.join(dir, "other.js")), undefined, "a process spawned from a PI WEB session keeps the upstream behavior");
		resetPiWebDaemonDetection();
	});

	it("refuses a TCP port an extension cannot address", () => {
		assert.throws(() => piWebEndpoint({ PI_WEB_SESSIOND_PORT: "0" }), /not addressable/);
		assert.deepEqual(piWebEndpoint({ PI_WEB_SESSIOND_PORT: "8505" }).endpoint, { kind: "tcp", host: "127.0.0.1", port: 8505 });
	});

	it("logs that it cannot open a session when the daemon environment is broken", () => {
		const dir = tempDir();
		const previous = { session: process.env.PI_WEB_SESSION, dataDir: process.env.PI_WEB_DATA_DIR, socket: process.env.PI_WEB_SESSIOND_SOCKET, port: process.env.PI_WEB_SESSIOND_PORT };
		process.env.PI_WEB_SESSION = "1";
		process.env.PI_WEB_DATA_DIR = dir;
		process.env.PI_WEB_SESSIOND_SOCKET = path.join(dir, "d.sock");
		delete process.env.PI_WEB_SESSIOND_PORT;
		// The owner marker names this process but another endpoint, so detecting the daemon fails.
		fs.writeFileSync(path.join(dir, "sessiond-owner.json"), JSON.stringify({ pid: process.pid, processStartTime: readProcessStartTime(process.pid), endpoint: path.join(dir, "other.sock") }));
		resetPiWebDaemonDetection();
		const logged = mock.method(console, "error", () => {});
		try {
			const sessionFile = path.join(dir, "peer.jsonl");
			fs.writeFileSync(sessionFile, "");
			assert.equal(openWebSession({ sessionId: "peer", cwd: "/work", sessionFile, dataDir: dir }, "for a peer question"), false);
			assert.equal(logged.mock.callCount(), 1);
			assert.match(String(logged.mock.calls[0]!.arguments[0]), /could not open session peer for a peer question/);
			assert.match(String(logged.mock.calls[0]!.arguments[1]), /does not match this process environment/);
		} finally {
			logged.mock.restore();
			for (const [key, value] of Object.entries({ PI_WEB_SESSION: previous.session, PI_WEB_DATA_DIR: previous.dataDir, PI_WEB_SESSIOND_SOCKET: previous.socket, PI_WEB_SESSIOND_PORT: previous.port })) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			resetPiWebDaemonDetection();
		}
	});

	it("accepts a daemon by the capability it announces and by the Pi version the adapter implements", async () => {
		const dir = tempDir();
		const socketPath = path.join(dir, "d.sock");
		const all = [PI_WEB_SESSION_FILE_CAPABILITY, PI_WEB_SUBSESSION_CLAIM_CAPABILITY, PI_WEB_SESSION_HISTORY_CAPABILITY, PI_WEB_PROMPT_IDLE_ONLY_CAPABILITY, PI_WEB_SUBSESSION_LABEL_CAPABILITY, PI_WEB_SUBSESSION_QUIET_CAPABILITY, PI_WEB_SESSION_TARGET_CAPABILITY];
		let health = { runtimeVersion: "1.202609.0-p023", piVersion: "0.85.1" };
		let capabilities = [...all, "x"];
		const server = http.createServer((request, response) => {
			response.setHeader("content-type", "application/json");
			if (request.url === "/health") response.end(JSON.stringify({ ok: true, version: health }));
			else response.end(JSON.stringify({ capabilities }));
		});
		await new Promise<void>((resolve) => server.listen(socketPath, resolve));
		try {
			assert.deepEqual(await createPiWebDaemonForTest(dir, { kind: "socket", socketPath }).runtime(), { ...health, capabilities });
			health = { runtimeVersion: "1.202609.0-p023.dev.100.1", piVersion: "0.85.1" };
			assert.equal((await createPiWebDaemonForTest(dir, { kind: "socket", socketPath }).runtime()).runtimeVersion, "1.202609.0-p023.dev.100.1");
			capabilities = ["x"];
			health = { runtimeVersion: "1.202609.0-p019", piVersion: "0.85.1" };
			await assert.rejects(createPiWebDaemonForTest(dir, { kind: "socket", socketPath }).runtime(), /1\.202609\.0-p019 does not accept ready session files \(sessions\.create\.from-file\).*@raven428\/pi-web 1\.202609\.0-p025 or later/);
			capabilities = [PI_WEB_SESSION_FILE_CAPABILITY];
			health = { runtimeVersion: "1.202609.0-p020", piVersion: "0.85.1" };
			await assert.rejects(createPiWebDaemonForTest(dir, { kind: "socket", socketPath }).runtime(), /1\.202609\.0-p020 cannot record a claimed work period of a child \(subsessions\.claim\).*@raven428\/pi-web 1\.202609\.0-p025 or later/);
			capabilities = [PI_WEB_SESSION_FILE_CAPABILITY, PI_WEB_SUBSESSION_CLAIM_CAPABILITY];
			health = { runtimeVersion: "1.202609.0-p021", piVersion: "0.85.1" };
			await assert.rejects(createPiWebDaemonForTest(dir, { kind: "socket", socketPath }).runtime(), /1\.202609\.0-p021 does not keep the history of a ready session file apart from the child's own \(sessions\.create\.from-file\.history\).*@raven428\/pi-web 1\.202609\.0-p025 or later/);
			capabilities = [PI_WEB_SESSION_FILE_CAPABILITY, PI_WEB_SUBSESSION_CLAIM_CAPABILITY, PI_WEB_SESSION_HISTORY_CAPABILITY];
			health = { runtimeVersion: "1.202609.0-p022", piVersion: "0.85.1" };
			await assert.rejects(createPiWebDaemonForTest(dir, { kind: "socket", socketPath }).runtime(), /1\.202609\.0-p022 cannot start a run of an idle session only \(sessions\.prompt\.idle-only\).*@raven428\/pi-web 1\.202609\.0-p025 or later/);
			capabilities = [PI_WEB_SESSION_FILE_CAPABILITY, PI_WEB_SUBSESSION_CLAIM_CAPABILITY, PI_WEB_SESSION_HISTORY_CAPABILITY, PI_WEB_PROMPT_IDLE_ONLY_CAPABILITY];
			await assert.rejects(createPiWebDaemonForTest(dir, { kind: "socket", socketPath }).runtime(), /1\.202609\.0-p022 cannot rename a tracked child \(subsessions\.label\).*@raven428\/pi-web 1\.202609\.0-p025 or later/);
			capabilities = [PI_WEB_SESSION_FILE_CAPABILITY, PI_WEB_SUBSESSION_CLAIM_CAPABILITY, PI_WEB_SESSION_HISTORY_CAPABILITY, PI_WEB_PROMPT_IDLE_ONLY_CAPABILITY, PI_WEB_SUBSESSION_LABEL_CAPABILITY];
			await assert.rejects(createPiWebDaemonForTest(dir, { kind: "socket", socketPath }).runtime(), /1\.202609\.0-p022 cannot keep a tracked child from waking its parent \(subsessions\.quiet\).*@raven428\/pi-web 1\.202609\.0-p025 or later/);
			capabilities = [PI_WEB_SESSION_FILE_CAPABILITY, PI_WEB_SUBSESSION_CLAIM_CAPABILITY, PI_WEB_SESSION_HISTORY_CAPABILITY, PI_WEB_PROMPT_IDLE_ONLY_CAPABILITY, PI_WEB_SUBSESSION_LABEL_CAPABILITY, PI_WEB_SUBSESSION_QUIET_CAPABILITY];
			health = { runtimeVersion: "1.202609.0-p024", piVersion: "0.85.1" };
			await assert.rejects(createPiWebDaemonForTest(dir, { kind: "socket", socketPath }).runtime(), /1\.202609\.0-p024 cannot name the session directory of a cwd \(sessions\.target\).*@raven428\/pi-web 1\.202609\.0-p025 or later/);
			capabilities = all;
			health = { runtimeVersion: "2.0.0", piVersion: "0.86.0" };
			await assert.rejects(createPiWebDaemonForTest(dir, { kind: "socket", socketPath }).runtime(), /requires Pi 0\.85\.1/);
		} finally {
			await new Promise((resolve) => server.close(resolve));
		}
	});

	it("inside PI WEB lets single launches run asynchronously and refuses only asynchronous workflow steps and the unsupported shapes", () => {
		const dir = tempDir();
		const previous = { session: process.env.PI_WEB_SESSION, dataDir: process.env.PI_WEB_DATA_DIR, socket: process.env.PI_WEB_SESSIOND_SOCKET, port: process.env.PI_WEB_SESSIOND_PORT };
		const endpoint = path.join(dir, "d.sock");
		process.env.PI_WEB_SESSION = "1";
		process.env.PI_WEB_DATA_DIR = dir;
		process.env.PI_WEB_SESSIOND_SOCKET = endpoint;
		delete process.env.PI_WEB_SESSIOND_PORT;
		fs.writeFileSync(path.join(dir, "sessiond-owner.json"), JSON.stringify({ pid: process.pid, processStartTime: readProcessStartTime(process.pid), endpoint }));
		resetPiWebDaemonDetection();
		try {
			const ctx = { cwd: "/work", sessionManager: { getEntries: () => [], getSessionId: () => "parent", getSessionFile: () => undefined } } as never;
			const shape = { async: false, chain: false, tasks: false, worktree: false, cwd: "/work" };
			assert.equal(webLaunchRefusal(ctx, { ...shape, async: true }), undefined, "a single asynchronous launch is hosted");
			assert.equal(webLaunchRefusal(ctx, { ...shape, action: "resume" }), undefined, "a resume is hosted");
			assert.equal(webLaunchRefusal(ctx, { ...shape, async: true, workflowStep: false }), undefined);
			assert.equal(webLaunchRefusal(ctx, { ...shape, async: false, workflowStep: true }), undefined);
			assert.match(webLaunchRefusal(ctx, { ...shape, async: true, workflowStep: true }) ?? "", /not supported here: async workflow steps \(pass async:false\)/);
			assert.match(webLaunchRefusal(ctx, { ...shape, async: true, chain: true, cwd: "/elsewhere" }) ?? "", /^PI WEB hosting runs children as sessions of the PI WEB daemon in the parent's cwd; not supported here: chain, a cwd other than the parent's \(\/work\)\.$/);
		} finally {
			for (const [key, value] of Object.entries({ PI_WEB_SESSION: previous.session, PI_WEB_DATA_DIR: previous.dataDir, PI_WEB_SESSIOND_SOCKET: previous.socket, PI_WEB_SESSIOND_PORT: previous.port })) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			resetPiWebDaemonDetection();
		}
	});

	it("leaves launches alone outside PI WEB and refuses nested launches from a hosted child", () => {
		resetPiWebDaemonDetection();
		const sessionManager = { getEntries: () => [] } as never;
		assert.equal(webLaunchRefusal({ cwd: "/work", sessionManager }, { async: true, chain: true, tasks: true, worktree: true, cwd: "/elsewhere" }), undefined);
		const file = path.join(tempDir(), "child.jsonl");
		fs.writeFileSync(file, `${JSON.stringify({ piSubagentsChild: true })}\n`);
		const child = { getSessionId: () => "child", getSessionFile: () => file, getEntries: () => [] } as never;
		assert.match(webLaunchRefusal({ cwd: "/work", sessionManager: child }, { async: false, chain: false, tasks: false, worktree: false, cwd: "/work" }) ?? "", /Nested/);
	});
});
