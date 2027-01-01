/**
 * What the PI WEB companion does with a request whose turn ends and a
 * compaction follows, on the real Pi 0.85.1 SDK: a request is carried through
 * the compaction into the turn that continues it, and is closed with the
 * outcome of its own turn whenever no compaction continues it. An
 * asynchronous child writes its output file and its report in every turn of
 * the request, so the last turn decides what the parent reads.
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
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createDefaultChildSessionFactory } from "../../src/runs/shared/child-session.ts";
import { resolveEffectiveAcceptance } from "../../src/runs/shared/acceptance.ts";
import { MISSING_STRUCTURED_OUTPUT_CALL_ERROR } from "../../src/runs/shared/structured-output.ts";
import { resolveSingleOutputClaimPath } from "../../src/runs/shared/single-output.ts";
import { registerWebChildCompanion } from "../../src/web/companion.ts";
import { addCallerOwnedRun, createCallerOwnedWebCompletions, readCallerOwnedResults } from "../../src/web/caller-completions.ts";
import {
	allocateWebChildSessionFile,
	createWebChildAsyncReport,
	createWebChildPolicy,
	prepareWebChildSessionFile,
	readWebChildLedger,
	serializeChildRuntimeConfig,
	webChildLedgerDir,
	writeWebChildLedger,
} from "../../src/web/policy.ts";
import { addWebChildPendingRequest, webChildChannel, webChildRequestText, type WebChildEvent } from "../../src/web/registry.ts";

const AGENT_PROMPT = "<active_agent name=\"web-worker\"/>\n\nYou are the web worker. Answer with the fixture marker.";
type Hook = { name: string; factory: (pi: ExtensionAPI) => void };

it("carries a request through a compaction into its continuation turn and closes it otherwise", {
	skip: !process.env.PI_SUBAGENTS_NATIVE_PI_ROOT && "Requires PI_SUBAGENTS_NATIVE_PI_ROOT and native-peer-loader.mjs",
	timeout: 120000,
}, async (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-compaction-native-"));
	const agentDir = path.join(root, "agent");
	const sessionDir = path.join(root, "sessions");
	const audit = path.join(root, "audit.jsonl");
	const savedEnv = { ...process.env };
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_OFFLINE = "1";
	process.env.PI_SUBAGENTS_WEB_AUDIT = audit;
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "web-fixture", defaultModel: "parent", compaction: { enabled: true, keepRecentTokens: 1 }, retry: { enabled: false } }));
	fs.writeFileSync(path.join(root, "fixture.txt"), "fixture content");
	const provider = fileURLToPath(new URL("../fixtures/web-hosting-provider.ts", import.meta.url));
	const compactor = fileURLToPath(new URL("../fixtures/web-compact-continuation.ts", import.meta.url));
	const factory = createDefaultChildSessionFactory();
	const auditLines = () => fs.existsSync(audit) ? fs.readFileSync(audit, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { model: string; lastUser?: string; systemPrompt: string; tools?: string[] }) : [];
	const runtime = { runId: "native-compaction", agent: "web-worker", childIndex: 0, depth: 1, fanoutChild: false, fast: false, waitTool: { enabled: false, defaultTimeoutMs: 1000 } };
	const acceptance = (command: string) => resolveEffectiveAcceptance({ explicit: { level: "verified", verify: [{ id: "gate", command }], evidence: ["manual-notes"] }, agentName: "web-worker", task: "task" });
	const structuredRuntime = { ...runtime, structuredOutput: { schema: { type: "object" }, acceptanceReport: "optional", capture: () => {} } };
	const prepare = (asyncReport?: Parameters<typeof createWebChildAsyncReport>[0], options: { tools?: string[]; structured?: boolean } = {}) => {
		const policy = createWebChildPolicy({
			runId: "native-compaction", agent: "web-worker", childIndex: 0, cwd: root, parentSessionFile: path.join(sessionDir, "parent.jsonl"),
			model: "web-fixture/worker", tools: ["read", "compact_fixture", ...(options.tools ?? [])], systemPromptMode: "append", agentPrompt: AGENT_PROMPT,
			noSkills: true, noContextFiles: true, runtime: serializeChildRuntimeConfig((options.structured ? structuredRuntime : runtime) as never),
			...(asyncReport ? { asyncReport: createWebChildAsyncReport(asyncReport) } : {}),
		});
		const allocation = allocateWebChildSessionFile(sessionDir);
		writeWebChildLedger({
			schemaVersion: 1, sessionId: allocation.sessionId, sessionFile: allocation.sessionFile, cwd: root, parentSessionFile: policy.parentSessionFile,
			runId: policy.runId, agent: policy.agent, digest: policy.digest, ...(asyncReport ? { mode: "async" as const } : {}), state: "prepared", updatedAt: new Date().toISOString(),
		});
		prepareWebChildSessionFile({ allocation, parentSessionFile: policy.parentSessionFile, cwd: root, name: "web-worker", policy });
		return allocation;
	};
	const open = (sessionFile: string, hooks: { early?: Hook[]; late?: Hook[] } = {}) => factory.create({
		cwd: root, storage: { kind: "file", sessionFile }, extensionPaths: [provider, compactor], ambientExtensions: false,
		hooks: [...(hooks.early ?? []), { name: "pi-subagents:web-companion", factory: registerWebChildCompanion }, ...(hooks.late ?? [])],
		noSkills: true, noContextFiles: true, runtime: runtime as never,
	});
	const watch = (sessionId: string) => {
		const events: WebChildEvent[] = [];
		const outcomes = new Map<string, string>();
		webChildChannel(sessionId).listeners.add((event) => {
			events.push(event);
			if (event.type === "pi_subagents_turn_settled") for (const id of event.requestIds as string[]) outcomes.set(id, String(event.outcome));
		});
		return { events, outcomes };
	};
	const until = async (what: string, check: () => unknown, timeoutMs = 15000) => {
		const deadline = Date.now() + timeoutMs;
		while (!check()) {
			if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
	};
	const run = async (child: Awaited<ReturnType<typeof open>>, sessionId: string, id: string, text: string) => {
		const seen = watch(sessionId);
		addWebChildPendingRequest(sessionId, { id, text: webChildRequestText(id, text) });
		await child.prompt(webChildRequestText(id, text));
		return seen;
	};
	const settledAt = (events: WebChildEvent[]) => events.flatMap((event, index) => event.type === "agent_settled" ? [index] : []);
	const closedAt = (events: WebChildEvent[], id: string) => events.findIndex((event) => event.type === "pi_subagents_turn_settled" && (event.requestIds as string[]).includes(id));
	try {
		await t.test("a request whose turn started a compaction is closed with the outcome of its continuation turn", async () => {
			const allocation = prepare();
			const child = await open(allocation.sessionFile);
			try {
				const { events, outcomes } = await run(child, allocation.sessionId, "carried", "COMPACT#t READAFTER carry the request");
				await until("the request to close", () => outcomes.has("carried"));
				const settled = settledAt(events);
				assert.equal(settled.length, 2, "the continuation is a turn of its own");
				assert.ok(events.some((event) => event.type === "compaction_end"));
				assert.equal(events.filter((event) => event.type === "pi_subagents_turn_settled").length, 1, "the request closes once");
				assert.ok(closedAt(events, "carried") > settled[1]!, "after the continuation turn, not after the first");
				assert.ok((events[settled[1]!]!.requestIds as string[]).includes("carried"), "the continuation turn belongs to the request");
				assert.equal(outcomes.get("carried"), "completed");
				// The compaction itself asks the model for a summary, without tools and under its own prompt.
				const prompts = auditLines().filter((line) => (line.tools?.length ?? 0) > 0 && (line.lastUser?.includes("COMPACT#t") || line.lastUser?.includes("Compaction continuation")));
				const continuation = prompts.filter((line) => line.lastUser?.includes("Compaction continuation"));
				assert.ok(prompts.length - continuation.length >= 2, "the request's turn asks the model before and after its tool call");
				assert.ok(continuation.length >= 2, "the continuation turn asks the model before and after its tool call");
				assert.ok(prompts[0]!.systemPrompt.includes(AGENT_PROMPT));
				for (const line of prompts) assert.equal(line.systemPrompt, prompts[0]!.systemPrompt, "every request of both turns carries one agent system prompt");
				assert.match(prompts.at(-1)!.lastUser ?? "", /the context was compacted/);
			} finally { await child.dispose(); }
		});
		await t.test("a request carries on even when the compaction starts late", async () => {
			const allocation = prepare();
			const child = await open(allocation.sessionFile, { early: [{ name: "slow-compaction", factory: (pi) => {
				pi.on("session_before_compact", async () => { await new Promise((resolve) => setTimeout(resolve, 1500)); });
			} }] });
			try {
				const { events, outcomes } = await run(child, allocation.sessionId, "late", "COMPACT#l carry the request");
				await until("the request to close", () => outcomes.has("late"), 30000);
				const settled = settledAt(events);
				assert.equal(settled.length, 2);
				assert.ok(closedAt(events, "late") > settled[1]!);
			} finally { await child.dispose(); }
		});
		await t.test("a request is closed with its own turn when no compaction starts", async () => {
			const allocation = prepare();
			const child = await open(allocation.sessionFile);
			try {
				const { events, outcomes } = await run(child, allocation.sessionId, "skipped", "COMPACT#s no compaction SKIPCOMPACT");
				await until("the request to close", () => outcomes.has("skipped"));
				assert.equal(settledAt(events).length, 1);
				assert.ok(!events.some((event) => event.type === "compaction_start"));
				assert.ok(closedAt(events, "skipped") > settledAt(events)[0]!);
			} finally { await child.dispose(); }
		});
		await t.test("a request is not left waiting for a continuation that never comes", async () => {
			const allocation = prepare();
			const child = await open(allocation.sessionFile);
			try {
				const { events, outcomes } = await run(child, allocation.sessionId, "endless", "COMPACT#n compaction without a continuation NOCONTINUE");
				await until("the request to close", () => outcomes.has("endless"));
				assert.equal(settledAt(events).length, 1);
				assert.ok(events.some((event) => event.type === "compaction_end"));
				assert.equal(outcomes.get("endless"), "completed");
				assert.ok(closedAt(events, "endless") > events.findIndex((event) => event.type === "compaction_end"));
			} finally { await child.dispose(); }
		});
		await t.test("a turn another extension triggers without any compaction does not carry the request", async () => {
			const allocation = prepare();
			const trigger = { armed: true };
			const child = await open(allocation.sessionFile, { late: [{ name: "other-trigger", factory: (pi) => {
				pi.on("agent_settled", () => {
					if (!trigger.armed) return;
					trigger.armed = false;
					pi.sendMessage({ customType: "other", content: "Another extension turn", display: false }, { triggerTurn: true });
				});
			} }] });
			try {
				const { events, outcomes } = await run(child, allocation.sessionId, "own", "Task: a plain request");
				await until("both turns to end", () => settledAt(events).length === 2 && outcomes.has("own"));
				const settled = settledAt(events);
				assert.ok(closedAt(events, "own") < settled[1]!, "the request closed before the other turn ended");
				assert.ok(!(events[settled[1]!]!.requestIds as string[]).includes("own"), "the other turn is not the request's");
				assert.equal(outcomes.get("own"), "completed");
			} finally { await child.dispose(); }
		});
		await t.test("a request carries through the compaction Pi starts inside its own run", async () => {
			const allocation = prepare();
			const state = { compacted: false };
			const child = await open(allocation.sessionFile, { late: [{ name: "auto-continue", factory: (pi) => {
				pi.on("session_compact", () => { state.compacted = true; });
				pi.on("agent_settled", () => {
					if (!state.compacted) return;
					state.compacted = false;
					pi.sendMessage({ customType: "auto-continue", content: "Compaction continuation: Pi compacted on its own", display: false }, { triggerTurn: true, deliverAs: "followUp" });
				});
			} }] });
			try {
				const { events, outcomes } = await run(child, allocation.sessionId, "automatic", "Task: BIGUSAGE fill the context");
				await until("the request to close", () => outcomes.has("automatic"), 30000);
				const settled = settledAt(events);
				assert.equal(settled.length, 2);
				assert.ok(closedAt(events, "automatic") > settled[1]!);
				assert.ok((events[settled[1]!]!.requestIds as string[]).includes("automatic"));
			} finally { await child.dispose(); }
		});
		await t.test("an asynchronous child writes its output file and report in the last turn of the request", async () => {
			const output = path.join(root, "async-output.md");
			const marker = path.join(root, "gate-runs.txt");
			const allocation = prepare({ outputPath: output, acceptance: acceptance(`echo run >> ${marker}`) });
			const child = await open(allocation.sessionFile);
			try {
				const { events, outcomes } = await run(child, allocation.sessionId, "reported", "COMPACT#r ACCEPTREPORT report the request");
				await until("the request to close", () => outcomes.has("reported"));
				assert.match(fs.readFileSync(output, "utf8"), /WORKER_DONE for Compaction continuation/, "the output file holds the answer of the last turn");
				const entries = fs.readFileSync(allocation.sessionFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { customType?: string; data?: { text?: string } });
				const reports = entries.flatMap((entry, index) => entry.customType === "pi-web.subsession.report" ? [{ index, text: entry.data?.text ?? "" }] : []);
				const continuation = entries.findIndex((entry) => entry.customType === "compact-fixture");
				assert.equal(reports.length, 2, "every turn of the request wrote a report");
				assert.ok(reports[0]!.index < continuation && reports[1]!.index > continuation, "the last report follows the continuation");
				assert.match(reports[1]!.text, /^pi-subagents run native-compaction: web-worker completed\nDuration: [0-9.]+s, tool calls: [1-9]\d*\nOutput: .*async-output\.md\nAcceptance: passed$/);
				assert.equal(readWebChildLedger(allocation.sessionId)?.lastTurn?.outcome, "completed");
			} finally { await child.dispose(); }
		});
		await t.test("an output file the child wrote itself stays its output, and a failed acceptance is reported", async () => {
			const output = path.join(root, "own-output.md");
			const allocation = prepare({ outputPath: output, acceptance: acceptance("exit 3") });
			const child = await open(allocation.sessionFile, { late: [{ name: "child-writes", factory: (pi) => {
				pi.on("session_compact", () => { fs.writeFileSync(output, "written by the child"); });
			} }] });
			try {
				const { outcomes } = await run(child, allocation.sessionId, "own-file", "COMPACT#w ACCEPTREPORT the child writes its output");
				await until("the request to close", () => outcomes.has("own-file"));
				assert.equal(fs.readFileSync(output, "utf8"), "written by the child");
				const entries = fs.readFileSync(allocation.sessionFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { customType?: string; data?: { text?: string } });
				const last = entries.filter((entry) => entry.customType === "pi-web.subsession.report").at(-1)!;
				assert.match(last.data?.text ?? "", /Acceptance: failed – /);
			} finally { await child.dispose(); }
		});
		await t.test("values of the launch that cannot be stored are reported as not checked", async () => {
			const allocation = prepare({ acceptance: Object.assign(acceptance("true"), { verify: [{ id: "gate", command: "true", env: { N: 1n as never } }] }) });
			const child = await open(allocation.sessionFile);
			try {
				const { outcomes } = await run(child, allocation.sessionId, "unstored", "Task: a plain request");
				await until("the request to close", () => outcomes.has("unstored"));
				const entries = fs.readFileSync(allocation.sessionFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { customType?: string; data?: { text?: string } });
				const last = entries.filter((entry) => entry.customType === "pi-web.subsession.report").at(-1)!;
				assert.match(last.data?.text ?? "", /Acceptance: not checked \(acceptance could not be stored for a PI WEB run\)$/);
			} finally { await child.dispose(); }
		});
		await t.test("a later request is judged by the answer of its own turn, not by an earlier turn's acceptance report", async () => {
			const output = path.join(root, "later-output.md");
			const allocation = prepare({ outputPath: output, acceptance: acceptance("true") });
			const child = await open(allocation.sessionFile);
			try {
				const first = await run(child, allocation.sessionId, "later-first", "ACCEPTREPORT first answer");
				await until("the first request to close", () => first.outcomes.has("later-first"));
				assert.match(fs.readFileSync(output, "utf8"), /first answer/);
				const second = await run(child, allocation.sessionId, "later-second", "plain second answer");
				await until("the second request to close", () => second.outcomes.has("later-second"));
				const text = fs.readFileSync(output, "utf8");
				assert.match(text, /plain second answer/, "the output file holds the answer of the last turn");
				assert.doesNotMatch(text, /first answer/);
				const reports = fs.readFileSync(allocation.sessionFile, "utf8").trim().split("\n")
					.map((line) => JSON.parse(line) as { customType?: string; data?: { text?: string } })
					.filter((entry) => entry.customType === "pi-web.subsession.report").map((entry) => entry.data?.text ?? "");
				assert.match(reports.at(-1) ?? "", /Acceptance: failed – /, "the acceptance sees the last answer, which carries no report");
			} finally { await child.dispose(); }
		});
		const reportTexts = (sessionFile: string) => fs.readFileSync(sessionFile, "utf8").trim().split("\n")
			.map((line) => JSON.parse(line) as { customType?: string; data?: { text?: string } })
			.filter((entry) => entry.customType === "pi-web.subsession.report").map((entry) => entry.data?.text ?? "");
		await t.test("the continuation turn after a compaction is judged by its own answer, not by the acceptance report of the turn before", async () => {
			const output = path.join(root, "continued-output.md");
			const allocation = prepare({ outputPath: output, acceptance: acceptance("true") });
			const child = await open(allocation.sessionFile);
			try {
				const { outcomes } = await run(child, allocation.sessionId, "continued", "COMPACT#k ACCEPTREPORT PLAINAFTER the first turn reports, the continuation does not");
				await until("the request to close", () => outcomes.has("continued"));
				const reports = reportTexts(allocation.sessionFile);
				assert.equal(reports.length, 2, "every turn of the request wrote a report");
				assert.match(reports[0]!, /Acceptance: passed$/, "the first turn answered with a report");
				const text = fs.readFileSync(output, "utf8");
				assert.match(text, /WORKER_DONE for Compaction continuation/, "the output file holds the answer of the continuation turn");
				assert.doesNotMatch(text, /COMPACT#k/);
				assert.match(reports[1]!, /Acceptance: failed – /, "the acceptance sees the continuation answer, which carries no report");
			} finally { await child.dispose(); }
		});
		await t.test("a later request does not take the output file an earlier request's child wrote as its own", async () => {
			const output = path.join(root, "written-output.md");
			const allocation = prepare({ outputPath: output, acceptance: acceptance("true") }, { tools: ["write"] });
			const child = await open(allocation.sessionFile);
			try {
				const first = await run(child, allocation.sessionId, "written-first", `WRITE#${output} the child writes its output file`);
				await until("the first request to close", () => first.outcomes.has("written-first"));
				assert.match(fs.readFileSync(output, "utf8"), /^written by the child/, "the file the child wrote stays its output");
				assert.match(reportTexts(allocation.sessionFile).at(-1) ?? "", /Acceptance: passed$/, "the report of the file counts in the request that wrote it");
				const second = await run(child, allocation.sessionId, "written-second", "a plain answer without a report");
				await until("the second request to close", () => second.outcomes.has("written-second"));
				assert.match(reportTexts(allocation.sessionFile).at(-1) ?? "", /Acceptance: failed – /, "the earlier file and its report are not this request's");
			} finally { await child.dispose(); }
		});
		await t.test("a later request does not take the structured output of an earlier request", async () => {
			const allocation = prepare({ acceptance: acceptance("true") }, { tools: ["structured_output"], structured: true });
			const child = await open(allocation.sessionFile);
			try {
				const first = await run(child, allocation.sessionId, "structured-first", "STRUCTURED answer with a value");
				await until("the first request to close", () => first.outcomes.has("structured-first"));
				const reported = reportTexts(allocation.sessionFile).at(-1) ?? "";
				assert.match(reported, /\nStructured output: \{"answer":42\}\nAcceptance: passed$/);
				await new Promise((resolve) => setTimeout(resolve, 20));
				const second = await run(child, allocation.sessionId, "structured-second", "a plain answer without a value");
				await until("the second request to close", () => second.outcomes.has("structured-second"));
				const last = reportTexts(allocation.sessionFile).at(-1) ?? "";
				assert.doesNotMatch(last, /Structured output:/);
				assert.match(last, /Acceptance: failed – /, "the acceptance report of the earlier request is not this request's");
				assert.deepEqual(readWebChildLedger(allocation.sessionId)?.structuredOutput?.value, { answer: 42 }, "the ledger keeps the last structured output for the result command");
			} finally { await child.dispose(); }
		});
		await t.test("a run timeout that lands after the report of the run was written restates the report as the ledger records it", async () => {
			const allocation = prepare({ timeoutMs: 1500, deadlineAt: Date.now() + 1500, launchRequestId: "after-report" });
			const child = await open(allocation.sessionFile, { late: [{ name: "slow-agent-end", factory: (pi) => {
				pi.on("agent_end", async () => { await new Promise((resolve) => setTimeout(resolve, 3000)); });
			} }] });
			try {
				const { outcomes } = await run(child, allocation.sessionId, "after-report", "Task: a plain request");
				await until("the request to close", () => outcomes.has("after-report"), 20000);
				assert.equal(outcomes.get("after-report"), "failed");
				assert.equal(readWebChildLedger(allocation.sessionId)?.lastTurn?.outcome, "failed");
				const reports = reportTexts(allocation.sessionFile);
				assert.match(reports[0]!, /^pi-subagents run native-compaction: web-worker completed\n/, "the run reported before the deadline");
				assert.match(reports.at(-1)!, /^pi-subagents run native-compaction: web-worker failed – Subagent timed out after 1500ms\.\n/);
				assert.match(reports.at(-1)!, /Acceptance: skipped – the turn failed$/);
			} finally { await child.dispose(); }
		});
		await t.test("a run timeout that lands while the acceptance is checked is reported as the ledger records it", async () => {
			const allocation = prepare({ timeoutMs: 1000, deadlineAt: Date.now() + 1000, launchRequestId: "late-timeout", acceptance: acceptance("sleep 2") });
			const child = await open(allocation.sessionFile);
			try {
				const { outcomes } = await run(child, allocation.sessionId, "late-timeout", "ACCEPTREPORT answer before the deadline");
				await until("the request to close", () => outcomes.has("late-timeout"), 20000);
				assert.equal(outcomes.get("late-timeout"), "failed");
				assert.equal(readWebChildLedger(allocation.sessionId)?.lastTurn?.outcome, "failed");
				const report = fs.readFileSync(allocation.sessionFile, "utf8").trim().split("\n")
					.map((line) => JSON.parse(line) as { customType?: string; data?: { text?: string } })
					.filter((entry) => entry.customType === "pi-web.subsession.report").at(-1)?.data?.text ?? "";
				assert.match(report, /^pi-subagents run native-compaction: web-worker failed – Subagent timed out after 1000ms\.\n/);
				assert.match(report, /Acceptance: skipped – the turn failed$/);
			} finally { await child.dispose(); }
		});
		const timeoutMessage = (ms: number) => `Subagent timed out after ${ms}ms.`;
		const reportsOf = (sessionFile: string) => fs.readFileSync(sessionFile, "utf8").trim().split("\n")
			.map((line) => JSON.parse(line) as { customType?: string; data?: { text?: string } })
			.filter((entry) => entry.customType === "pi-web.subsession.report").map((entry) => entry.data?.text ?? "");
		const held = (id: string) => auditLines().some((line) => (line as { event?: string; hold?: string }).event === "hold" && (line as { hold?: string }).hold === id);
		await t.test("an asynchronous child is aborted when the run timeout of its request ends", async () => {
			const allocation = prepare({ timeoutMs: 1200, deadlineAt: Date.now() + 1200, launchRequestId: "timed" });
			const child = await open(allocation.sessionFile);
			try {
				const started = Date.now();
				const { outcomes } = await run(child, allocation.sessionId, "timed", "HOLD#to1 hold the request");
				await until("the request to close", () => outcomes.has("timed"));
				assert.ok(Date.now() - started >= 1000, "the turn was held until the timeout");
				assert.equal(outcomes.get("timed"), "failed");
				assert.equal(readWebChildLedger(allocation.sessionId)?.lastTurn?.outcome, "failed");
				assert.equal(readWebChildLedger(allocation.sessionId)?.lastTurn?.error, timeoutMessage(1200));
				assert.match(reportsOf(allocation.sessionFile).at(-1) ?? "", new RegExp(`^pi-subagents run native-compaction: web-worker failed – Subagent timed out after 1200ms\\.\n`));
			} finally { await child.dispose(); }
		});
		await t.test("a request that closed before the timeout leaves the next turn of the child alone", async () => {
			const allocation = prepare({ timeoutMs: 1500, deadlineAt: Date.now() + 1500, launchRequestId: "quick" });
			const child = await open(allocation.sessionFile);
			try {
				const deadline = Date.now() + 1500;
				const first = await run(child, allocation.sessionId, "quick", "Task: a quick request");
				await until("the quick request to close", () => first.outcomes.has("quick"));
				assert.equal(first.outcomes.get("quick"), "completed");
				const second = watch(allocation.sessionId);
				addWebChildPendingRequest(allocation.sessionId, { id: "later", text: webChildRequestText("later", "HOLD#to2 a later turn") });
				const turn = child.prompt(webChildRequestText("later", "HOLD#to2 a later turn"));
				await until("the later turn to be held", () => held("to2"));
				await new Promise((resolve) => setTimeout(resolve, Math.max(0, deadline - Date.now()) + 500));
				assert.ok(!second.outcomes.has("later"), "the later turn outlives the timeout of the first request");
				fs.writeFileSync(`${audit}.release-to2`, "");
				await turn;
				await until("the later request to close", () => second.outcomes.has("later"));
				assert.equal(second.outcomes.get("later"), "completed");
			} finally { await child.dispose(); }
		});
		await t.test("the timeout of a request carried through a compaction also ends its continuation turn", async () => {
			const allocation = prepare({ timeoutMs: 4000, deadlineAt: Date.now() + 4000, launchRequestId: "carried-timeout" });
			const child = await open(allocation.sessionFile);
			try {
				const { events, outcomes } = await run(child, allocation.sessionId, "carried-timeout", "COMPACT#h HOLDAFTER#to3 carry and hold");
				await until("the continuation turn to be held", () => held("to3"));
				assert.ok(!outcomes.has("carried-timeout"), "the request waits for its continuation");
				await until("the request to close", () => outcomes.has("carried-timeout"), 10000);
				assert.equal(outcomes.get("carried-timeout"), "failed");
				assert.equal(readWebChildLedger(allocation.sessionId)?.lastTurn?.error, timeoutMessage(4000));
				assert.equal(settledAt(events).length, 2);
				assert.match(reportsOf(allocation.sessionFile).at(-1) ?? "", /web-worker failed – Subagent timed out after 4000ms\./);
			} finally { await child.dispose(); }
		});
		await t.test("the timeout closes a request that waits for a compaction to decide", async () => {
			const allocation = prepare({ timeoutMs: 900, deadlineAt: Date.now() + 900, launchRequestId: "waiting" });
			const child = await open(allocation.sessionFile, { early: [{ name: "slow-compaction", factory: (pi) => {
				pi.on("session_before_compact", async () => { await new Promise((resolve) => setTimeout(resolve, 2500)); });
			} }] });
			try {
				const auditBefore = auditLines().length;
				const { events, outcomes } = await run(child, allocation.sessionId, "waiting", "COMPACT#d READAFTER wait for the compaction");
				await until("the request to close", () => outcomes.has("waiting"), 10000);
				assert.equal(outcomes.get("waiting"), "failed");
				assert.equal(readWebChildLedger(allocation.sessionId)?.lastTurn?.error, timeoutMessage(900));
				assert.match(reportsOf(allocation.sessionFile).at(-1) ?? "", /web-worker failed – Subagent timed out after 900ms\./);
				const reportsAtTimeout = reportsOf(allocation.sessionFile).length;
				await until("the compaction and its turn to end", () => settledAt(events).length === 2, 30000);
				await new Promise((resolve) => setTimeout(resolve, 300));
				assert.ok(events.some((event) => event.type === "compaction_end"), "the compaction ended and tried to continue the request");
				assert.deepEqual(auditLines().slice(auditBefore).filter((line) => line.lastUser?.includes("Compaction continuation")), [], "the continuation turn asked the model nothing");
				assert.ok(!events.slice(settledAt(events)[0]! + 1).some((event) => event.type === "tool_execution_start"), "the continuation turn ran no tool");
				assert.deepEqual(reportsOf(allocation.sessionFile).length, reportsAtTimeout, "the timeout report stays the last report");
				assert.match(reportsOf(allocation.sessionFile).at(-1) ?? "", /Subagent timed out after 900ms\./);
				assert.equal(readWebChildLedger(allocation.sessionId)?.lastTurn?.outcome, "failed");
				assert.equal(readWebChildLedger(allocation.sessionId)?.lastTurn?.error, timeoutMessage(900));
				// A later request still starts a turn of its own under the agent prompt.
				const later = await run(child, allocation.sessionId, "after-timeout", "Task: a request after the timeout");
				await until("the later request to close", () => later.outcomes.has("after-timeout"));
				assert.equal(later.outcomes.get("after-timeout"), "completed");
			} finally { await child.dispose(); }
		});
		await t.test("a request other than the launch request is not bound by its deadline, whatever the ledger holds", async () => {
			const allocation = prepare({ timeoutMs: 1000, deadlineAt: Date.now() + 1000, launchRequestId: "launch-request" });
			assert.equal(readWebChildLedger(allocation.sessionId)?.lastTurn, undefined, "the ledger holds no outcome, as after a restart that lost the launch request");
			const child = await open(allocation.sessionFile);
			try {
				const deadline = Date.now() + 1000;
				addWebChildPendingRequest(allocation.sessionId, { id: "steer-after-restart", text: webChildRequestText("steer-after-restart", "HOLD#to5 the first request after the restart") });
				const seen = watch(allocation.sessionId);
				const turn = child.prompt(webChildRequestText("steer-after-restart", "HOLD#to5 the first request after the restart"));
				await until("the turn to be held", () => held("to5"));
				await new Promise((resolve) => setTimeout(resolve, Math.max(0, deadline - Date.now()) + 500));
				assert.ok(!seen.outcomes.has("steer-after-restart"), "the turn outlives the deadline of the launch");
				fs.writeFileSync(`${audit}.release-to5`, "");
				await turn;
				await until("the request to close", () => seen.outcomes.has("steer-after-restart"));
				assert.equal(seen.outcomes.get("steer-after-restart"), "completed");
				const launch = await run(child, allocation.sessionId, "launch-request", "HOLD#to6 the launch request itself");
				await until("the launch request to close", () => launch.outcomes.has("launch-request"));
				assert.equal(launch.outcomes.get("launch-request"), "failed");
				assert.equal(readWebChildLedger(allocation.sessionId)?.lastTurn?.error, timeoutMessage(1000));
			} finally { await child.dispose(); }
		});
		await t.test("a report that cannot be written does not leave an unhandled rejection and the timed out request closes", async () => {
			const allocation = prepare({ timeoutMs: 900, deadlineAt: Date.now() + 900, launchRequestId: "no-report" });
			const child = await open(allocation.sessionFile, { early: [{ name: "slow-compaction", factory: (pi) => {
				pi.on("session_before_compact", async () => { await new Promise((resolve) => setTimeout(resolve, 2500)); });
			} }], late: [{ name: "full-disk", factory: (pi) => {
				pi.on("session_start", (_event, ctx) => {
					const manager = ctx.sessionManager as unknown as { appendCustomEntry: (type: string, data?: unknown) => string };
					const append = manager.appendCustomEntry.bind(manager);
					manager.appendCustomEntry = (type, data) => {
						if (type === "pi-web.subsession.report") throw new Error("ENOSPC: no space left on device");
						return append(type, data);
					};
				});
			} }] });
			const unhandled: unknown[] = [];
			const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
			const logged: string[] = [];
			const consoleError = console.error;
			console.error = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
			process.on("unhandledRejection", onUnhandled);
			try {
				const { events, outcomes } = await run(child, allocation.sessionId, "no-report", "COMPACT#d wait for the compaction");
				await until("the request to close", () => outcomes.has("no-report"), 10000);
				await new Promise((resolve) => setTimeout(resolve, 300));
				assert.equal(outcomes.get("no-report"), "failed");
				assert.equal(readWebChildLedger(allocation.sessionId)?.lastTurn?.error, timeoutMessage(900));
				assert.deepEqual(reportsOf(allocation.sessionFile), [], "no report could be written");
				assert.deepEqual(unhandled, []);
				assert.ok(logged.some((line) => line.includes("[pi-subagents]") && line.includes("ENOSPC")), "the failure is logged");
				await until("the compaction and its turn to end", () => settledAt(events).length === 2, 30000);
			} finally {
				process.off("unhandledRejection", onUnhandled);
				console.error = consoleError;
				await child.dispose();
			}
		});
		await t.test("a timeout that ended before the child opened fails the request in its first turn", async () => {
			const allocation = prepare({ timeoutMs: 1000, deadlineAt: Date.now() - 5000, launchRequestId: "expired" });
			const child = await open(allocation.sessionFile);
			try {
				const { outcomes } = await run(child, allocation.sessionId, "expired", "HOLD#to4 start too late");
				await until("the request to close", () => outcomes.has("expired"));
				assert.equal(outcomes.get("expired"), "failed");
				assert.equal(readWebChildLedger(allocation.sessionId)?.lastTurn?.error, timeoutMessage(1000));
			} finally { await child.dispose(); }
		});
		const heldTools = new Map<string, () => void>();
		/** Tools that hold their call until the test releases it; one kind ends on abort, the other ignores it. */
		const holdTools = (names: string[], ignoresAbort = false): Hook => ({ name: "hold-tools", factory: (pi) => {
			for (const name of names) {
				pi.registerTool({
					name, label: name, description: "Hold until released",
					parameters: Type.Object({ key: Type.String(), terminate: Type.Boolean() }),
					async execute(_id, params, signal) {
						await new Promise<void>((resolve) => {
							heldTools.set(params.key, resolve);
							if (!ignoresAbort) {
								if (signal?.aborted) resolve();
								else signal?.addEventListener("abort", () => resolve(), { once: true });
							}
						});
						return { content: [{ type: "text", text: "tool finished" }], details: {}, terminate: false };
					},
				});
			}
		} });
		const closeError = (events: WebChildEvent[], id: string) => events.find((event) => event.type === "pi_subagents_turn_settled" && (event.requestIds as string[]).includes(id))?.error;
		await t.test("the result of the request that carries the task is frozen when it closes and later requests never change it", async () => {
			const allocation = prepare({ launchRequestId: "launch" });
			const child = await open(allocation.sessionFile);
			try {
				const first = await run(child, allocation.sessionId, "launch", "Task: the task");
				await until("the launch request to close", () => first.outcomes.has("launch"));
				const frozen = readWebChildLedger(allocation.sessionId)?.launchResult;
				assert.equal(frozen?.requestId, "launch");
				assert.equal(frozen?.outcome, "completed");
				assert.match(String(frozen?.finalOutput), /WORKER_DONE for .*the task/);
				const second = await run(child, allocation.sessionId, "follow-up", "Task: a follow-up");
				await until("the follow-up to close", () => second.outcomes.has("follow-up"));
				assert.deepEqual(readWebChildLedger(allocation.sessionId)?.launchResult, frozen, "the follow-up leaves the result of the launch alone");
				assert.equal(readWebChildLedger(allocation.sessionId)?.lastTurn?.requestIds[0], "follow-up", "while lastTurn is that of the latest request");
			} finally { await child.dispose(); }
		});
		await t.test("the result carries structured output of its request, fails a request without the call and keeps the acceptance report out of a mode that has none", async () => {
			const allocation = prepare({ launchRequestId: "structured" }, { tools: ["structured_output"], structured: true });
			const child = await open(allocation.sessionFile);
			try {
				const { outcomes } = await run(child, allocation.sessionId, "structured", "STRUCTURED Task: answer with the tool");
				await until("the request to close", () => outcomes.has("structured"));
				const result = readWebChildLedger(allocation.sessionId)?.launchResult;
				assert.equal(result?.outcome, "completed");
				assert.deepEqual(result?.structuredOutput?.value, { answer: 42 });
				assert.equal(result?.structuredOutputError, undefined);
			} finally { await child.dispose(); }
			const missing = prepare({ launchRequestId: "no-call" }, { tools: ["structured_output"], structured: true });
			const bare = await open(missing.sessionFile);
			try {
				const { events, outcomes } = await run(bare, missing.sessionId, "no-call", "Task: answer without the tool");
				await until("the request to close", () => outcomes.has("no-call"));
				assert.equal(outcomes.get("no-call"), "failed");
				assert.equal(closeError(events, "no-call"), MISSING_STRUCTURED_OUTPUT_CALL_ERROR);
				const result = readWebChildLedger(missing.sessionId)?.launchResult;
				assert.equal(result?.outcome, "failed");
				assert.equal(result?.structuredOutputError, MISSING_STRUCTURED_OUTPUT_CALL_ERROR);
				const reported = reportTexts(missing.sessionFile).at(-1) ?? "";
				assert.ok(reported.includes(`web-worker failed – ${MISSING_STRUCTURED_OUTPUT_CALL_ERROR}\n`), "the report names the outcome and the reason of the result");
				assert.match(reported, /\nAcceptance: skipped – the turn failed$/);
				assert.equal(readWebChildLedger(missing.sessionId)?.lastTurn?.outcome, "failed");
			} finally { await bare.dispose(); }
		});
		await t.test("a run timeout that lands after the report of a missing structured output was written restates the report with the reason of the result", async () => {
			const allocation = prepare({ launchRequestId: "no-call-late", timeoutMs: 1500, deadlineAt: Date.now() + 1500 }, { tools: ["structured_output"], structured: true });
			const child = await open(allocation.sessionFile, { late: [{ name: "slow-agent-end", factory: (pi) => {
				pi.on("agent_end", async () => { await new Promise((resolve) => setTimeout(resolve, 3000)); });
			} }] });
			try {
				const { outcomes } = await run(child, allocation.sessionId, "no-call-late", "Task: answer without the tool");
				await until("the request to close", () => outcomes.has("no-call-late"), 20000);
				assert.equal(outcomes.get("no-call-late"), "failed");
				const ledger = readWebChildLedger(allocation.sessionId);
				assert.equal(ledger?.launchResult?.error, timeoutMessage(1500));
				assert.equal(ledger?.lastTurn?.error, timeoutMessage(1500));
				const reports = reportTexts(allocation.sessionFile);
				assert.ok(reports[0]!.includes(`web-worker failed – ${MISSING_STRUCTURED_OUTPUT_CALL_ERROR}\n`), "the run reported the missing call before the deadline");
				assert.ok(reports.at(-1)!.startsWith(`pi-subagents run native-compaction: web-worker failed – ${timeoutMessage(1500)}\n`), "the last report names the reason of the result");
				assert.match(reports.at(-1)!, /Acceptance: skipped – the turn failed$/);
			} finally { await child.dispose(); }
		});
		await t.test("the output path claim of a step reaches the companion and a changed path fails the request, an acceptance without a report included", async () => {
			const outputPath = path.join(root, "claimed-output.md");
			const allocation = prepare({ launchRequestId: "claimed", outputPath, outputClaimPath: path.join(root, "another-path.md") });
			const child = await open(allocation.sessionFile);
			try {
				const { events, outcomes } = await run(child, allocation.sessionId, "claimed", "Task: write the output");
				await until("the request to close", () => outcomes.has("claimed"));
				assert.equal(outcomes.get("claimed"), "failed");
				assert.equal(closeError(events, "claimed"), "Output path changed after it was claimed.");
				assert.equal(readWebChildLedger(allocation.sessionId)?.launchResult?.outputFatal, true);
				assert.equal(fs.existsSync(outputPath), false, "nothing is written to a path that is no longer the claimed one");
				const reported = reportTexts(allocation.sessionFile).at(-1) ?? "";
				assert.match(reported, /web-worker failed – Output path changed after it was claimed\.\n/, "the report names the outcome and the reason of the result");
				assert.match(reported, /\nAcceptance: skipped – the turn failed$/);
			} finally { await child.dispose(); }
			const honest = prepare({ launchRequestId: "kept", outputPath, outputClaimPath: resolveSingleOutputClaimPath(outputPath) });
			const keeper = await open(honest.sessionFile);
			try {
				const { outcomes } = await run(keeper, honest.sessionId, "kept", "Task: write the output");
				await until("the request to close", () => outcomes.has("kept"));
				assert.equal(outcomes.get("kept"), "completed");
				assert.equal(readWebChildLedger(honest.sessionId)?.launchResult?.savedOutputPath, outputPath);
				assert.match(fs.readFileSync(outputPath, "utf8"), /WORKER_DONE/);
			} finally { await keeper.dispose(); }
			for (const optionalReport of [false, true]) {
				const contract = prepare({ launchRequestId: "optional", acceptance: resolveEffectiveAcceptance({ explicit: { level: "verified", verify: [{ id: "gate", command: "true" }] }, agentName: "web-worker", task: "task", ...(optionalReport ? { agentContract: { version: 1 } } : {}) }), acceptanceReportOptional: optionalReport });
				const reporting = await open(contract.sessionFile);
				try {
					const { outcomes } = await run(reporting, contract.sessionId, "optional", "Task: no report");
					await until("the request to close", () => outcomes.has("optional"));
					const judged = readWebChildLedger(contract.sessionId)?.launchResult?.acceptance as { status?: string } | undefined;
					assert.ok(judged, "the acceptance was judged by the companion");
					assert.equal(judged?.status === "rejected", !optionalReport, optionalReport ? "an agent contract does not require the report" : "the report is required otherwise");
				} finally { await reporting.dispose(); }
			}
		});
		await t.test("an empty answer is saved for the launch request as runSync saves it, and a later empty answer never replaces the file; the claim of its path holds for both", async () => {
			const launched = path.join(root, "empty-launch-output.md");
			const launch = prepare({ launchRequestId: "empty-launch", outputPath: launched });
			const launchChild = await open(launch.sessionFile);
			try {
				const { outcomes } = await run(launchChild, launch.sessionId, "empty-launch", "EMPTYANSWER Task: answer with nothing");
				await until("the launch request to close", () => outcomes.has("empty-launch"));
				assert.equal(outcomes.get("empty-launch"), "completed");
				assert.ok(fs.existsSync(launched), "the empty answer of the launch is written to its output file");
				assert.equal(fs.readFileSync(launched, "utf8"), "");
				const saved = readWebChildLedger(launch.sessionId)?.launchResult;
				assert.equal(saved?.savedOutputPath, launched);
				assert.equal(saved?.finalOutput, "");
				assert.equal(saved?.outputSaveError, undefined);
			} finally { await launchChild.dispose(); }
			const claimDir = path.join(root, "empty-claim-dir");
			fs.mkdirSync(claimDir);
			const kept = path.join(claimDir, "kept-output.md");
			const keeper = prepare({ launchRequestId: "kept-launch", outputPath: kept, outputClaimPath: resolveSingleOutputClaimPath(kept) });
			const keptChild = await open(keeper.sessionFile);
			try {
				const first = await run(keptChild, keeper.sessionId, "kept-launch", "Task: write the answer");
				await until("the launch request to close", () => first.outcomes.has("kept-launch"));
				const written = fs.readFileSync(kept, "utf8");
				assert.match(written, /WORKER_DONE for Task: write the answer/);
				const later = await run(keptChild, keeper.sessionId, "kept-follow-up", "EMPTYANSWER plain follow-up");
				await until("the follow-up to close", () => later.outcomes.has("kept-follow-up"));
				assert.equal(fs.readFileSync(kept, "utf8"), written, "an empty answer of a later request keeps the file");
				const moved = path.join(root, "empty-claim-moved");
				fs.renameSync(claimDir, moved);
				fs.mkdirSync(path.join(root, "empty-claim-elsewhere"));
				fs.symlinkSync(path.join(root, "empty-claim-elsewhere"), claimDir);
				const retargeted = await run(keptChild, keeper.sessionId, "retargeted-follow-up", "EMPTYANSWER follow-up after the path moved");
				await until("the retargeted follow-up to close", () => retargeted.outcomes.has("retargeted-follow-up"));
				assert.match(reportTexts(keeper.sessionFile).at(-1) ?? "", /Output: .*kept-output\.md \(not saved: Output path changed after it was claimed\.\)/);
				assert.equal(fs.existsSync(path.join(root, "empty-claim-elsewhere", "kept-output.md")), false, "nothing is written to a path that is no longer the claimed one");
				assert.equal(fs.readFileSync(path.join(moved, "kept-output.md"), "utf8"), written);
			} finally { await keptChild.dispose(); }
			const unclaimed = path.join(root, "empty-unclaimed-output.md");
			const claimless = prepare({ launchRequestId: "empty-unclaimed", outputPath: unclaimed, outputClaimPath: path.join(root, "another-empty-path.md") });
			const claimlessChild = await open(claimless.sessionFile);
			try {
				const { events, outcomes } = await run(claimlessChild, claimless.sessionId, "empty-unclaimed", "EMPTYANSWER Task: answer with nothing");
				await until("the request to close", () => outcomes.has("empty-unclaimed"));
				assert.equal(outcomes.get("empty-unclaimed"), "failed");
				assert.equal(closeError(events, "empty-unclaimed"), "Output path changed after it was claimed.");
				assert.match(reportTexts(claimless.sessionFile).at(-1) ?? "", /web-worker failed – Output path changed after it was claimed\.\n/);
				assert.equal(fs.existsSync(unclaimed), false, "nothing is written to a path that is no longer the claimed one");
			} finally { await claimlessChild.dispose(); }
		});
		for (const failing of [["json"], ["json", "caller-results"], ["caller-runs"], ["written results"], ["json", "caller-runs", "caller-results"], ["damaged"]]) {
			await t.test(`the outcome of a caller-owned run outlives a failing ${failing.join(" and ")} at the end of its turn`, async () => {
				const allocation = prepare({ launchRequestId: "caller" });
				addCallerOwnedRun(allocation.sessionId, "native-compaction");
				const file = (suffix: string) => path.join(webChildLedgerDir(), `${allocation.sessionId}.${suffix}`);
				const read = fsDefault.readFileSync;
				const rename = fsDefault.renameSync;
				const fail = () => { throw Object.assign(new Error("EIO"), { code: "EIO" }); };
				const restore = () => { fsDefault.readFileSync = read; fsDefault.renameSync = rename; syncBuiltinESMExports(); };
				// Registered after the companion: the records fail between the end of the run and the close of its request.
				const child = await open(allocation.sessionFile, { late: [{ name: "failing-records", factory: (pi) => {
					pi.on("agent_settled", () => {
						if (failing.includes("damaged")) fs.writeFileSync(file("json"), "{");
						fsDefault.readFileSync = ((target: unknown, ...args: unknown[]) => failing.some((suffix) => target === file(suffix))
							? fail() : Reflect.apply(read, fsDefault, [target, ...args])) as typeof read;
						fsDefault.renameSync = ((from: fs.PathLike, to: fs.PathLike) => failing.includes("written results") && to === file("caller-results")
							? fail() : rename(from, to)) as typeof rename;
						syncBuiltinESMExports();
					});
				} }] });
				const emitted: Array<{ runId?: string; success?: boolean; state?: string; summary?: string }> = [];
				const completions = createCallerOwnedWebCompletions({
					parentSessionFile: path.join(sessionDir, "parent.jsonl"), parentSessionId: "parent", delivered: [], appendEntry: () => {},
					events: { emit: (_event, data) => { emitted.push(data as (typeof emitted)[number]); } },
				});
				try {
					const { outcomes } = await run(child, allocation.sessionId, "caller", "Task: a caller-owned request");
					await until("the request to close", () => outcomes.has("caller"));
					completions.watch(allocation.sessionId, "native-compaction");
					await child.dispose();
					// Longer than the retry of the result: it fails again and stays kept.
					await new Promise((resolve) => setTimeout(resolve, 1200));
					completions.tick();
					if (!failing.includes("damaged")) assert.deepEqual(emitted, [], "nothing is said while the records fail");
					restore();
					await until("the completion", () => { completions.tick(); return emitted.length > 0; });
					completions.tick();
					assert.deepEqual(emitted.map((entry) => [entry.runId, entry.success, entry.state]), [["native-compaction", true, "complete"]]);
					assert.match(emitted[0]!.summary ?? "", /WORKER_DONE for Task: a caller-owned request/);
					assert.match(readCallerOwnedResults(allocation.sessionId).results["native-compaction"]?.finalOutput ?? "", /WORKER_DONE/);
				} finally {
					restore();
					completions.dispose();
					await child.dispose();
				}
			});
		}
		await t.test("toolTimeoutMs aborts a turn of the launch request and of a later request with the tool's own reason, and exempts contact_supervisor", async () => {
			const allocation = prepare({ launchRequestId: "tool-launch", toolTimeoutMs: 300 }, { tools: ["abort_fixture", "contact_supervisor"] });
			const child = await open(allocation.sessionFile, { early: [holdTools(["abort_fixture", "contact_supervisor"])] });
			try {
				const first = await run(child, allocation.sessionId, "tool-launch", "HELD_TOOL#t1 Task: hold a tool");
				await until("the launch request to close", () => first.outcomes.has("tool-launch"));
				assert.equal(first.outcomes.get("tool-launch"), "failed");
				assert.equal(closeError(first.events, "tool-launch"), "Tool 'abort_fixture' exceeded its timeout of 300ms.");
				assert.equal(readWebChildLedger(allocation.sessionId)?.launchResult?.error, "Tool 'abort_fixture' exceeded its timeout of 300ms.");
				const second = await run(child, allocation.sessionId, "tool-later", "HELD_TOOL#t2 Task: hold a tool in a later request");
				await until("the later request to close", () => second.outcomes.has("tool-later"));
				assert.equal(closeError(second.events, "tool-later"), "Tool 'abort_fixture' exceeded its timeout of 300ms.", "a request of a later turn is limited as well");
				const exempt = watch(allocation.sessionId);
				addWebChildPendingRequest(allocation.sessionId, { id: "exempt", text: webChildRequestText("exempt", "HELD_TOOL#t3 HELD_AS#contact_supervisor Task: wait for a person") });
				const waiting = child.prompt(webChildRequestText("exempt", "HELD_TOOL#t3 HELD_AS#contact_supervisor Task: wait for a person"));
				await new Promise((resolve) => setTimeout(resolve, 1200));
				assert.equal(exempt.outcomes.has("exempt"), false, "a tool that waits for a person is not limited");
				heldTools.get("t3")?.();
				await waiting;
				await until("the exempt request to close", () => exempt.outcomes.has("exempt"));
				assert.equal(exempt.outcomes.get("exempt"), "completed");
			} finally { await child.dispose(); }
		});
		await t.test("a tool limit is not armed beyond what is left of the run timeout of the launch request", async () => {
			const allocation = prepare({ launchRequestId: "bounded", timeoutMs: 700, deadlineAt: Date.now() + 700, toolTimeoutMs: 5000 }, { tools: ["abort_fixture"] });
			const child = await open(allocation.sessionFile, { early: [holdTools(["abort_fixture"])] });
			try {
				const { events, outcomes } = await run(child, allocation.sessionId, "bounded", "HELD_TOOL#b1 Task: hold a tool");
				await until("the request to close", () => outcomes.has("bounded"));
				assert.equal(closeError(events, "bounded"), timeoutMessage(700), "the run timeout ends it, not a tool limit that is longer");
			} finally { await child.dispose(); }
		});
		await t.test("a turn aborted for a timeout that ignores the abort is closed after 4 s and its late settlement closes nothing again", async () => {
			const allocation = prepare({ launchRequestId: "stuck", toolTimeoutMs: 300 }, { tools: ["abort_fixture"] });
			const child = await open(allocation.sessionFile, { early: [holdTools(["abort_fixture"], true)] });
			try {
				const started = Date.now();
				const { events, outcomes } = watch(allocation.sessionId);
				addWebChildPendingRequest(allocation.sessionId, { id: "stuck", text: webChildRequestText("stuck", "HELD_TOOL#s1 Task: hold a tool that ignores the abort") });
				const running = child.prompt(webChildRequestText("stuck", "HELD_TOOL#s1 Task: hold a tool that ignores the abort"));
				running.catch(() => undefined);
				await until("the request to close", () => outcomes.has("stuck"), 20000);
				assert.ok(Date.now() - started >= 4000, "the grace period of the abort was observed");
				assert.equal(closeError(events, "stuck"), "Tool 'abort_fixture' exceeded its timeout of 300ms.");
				assert.match(reportTexts(allocation.sessionFile).at(-1) ?? "", /web-worker failed – Tool 'abort_fixture' exceeded its timeout of 300ms\.\n/);
				assert.equal(readWebChildLedger(allocation.sessionId)?.launchResult?.outcome, "failed");
				heldTools.get("s1")?.();
				await running;
				await new Promise((resolve) => setTimeout(resolve, 500));
				assert.equal(events.filter((event) => event.type === "pi_subagents_turn_settled").length, 1, "the late settlement closes nothing a second time");
			} finally { heldTools.get("s1")?.(); await child.dispose(); }
		});
		const handoffs = (events: WebChildEvent[]) => events.filter((event) => event.type === "message_start" && (event as { message?: { role?: string } }).message?.role === "user" && JSON.stringify((event as { message?: unknown }).message).includes("Deadline checkpoint from the runner"));
		await t.test("the child is asked for a handoff before the deadline of its launch request, and not when less than a second is left by then", async () => {
			const allocation = prepare({ launchRequestId: "checkpoint", timeoutMs: 4000, deadlineAt: Date.now() + 4000, checkpointBeforeDeadlineMs: 2500 }, { tools: ["abort_fixture"] });
			const child = await open(allocation.sessionFile, { early: [holdTools(["abort_fixture"])] });
			try {
				const seen = watch(allocation.sessionId);
				addWebChildPendingRequest(allocation.sessionId, { id: "checkpoint", text: webChildRequestText("checkpoint", "HELD_TOOL#c1 Task: hold a tool") });
				const running = child.prompt(webChildRequestText("checkpoint", "HELD_TOOL#c1 Task: hold a tool"));
				await until("the tool to start", () => seen.events.some((event) => event.type === "tool_execution_start"));
				await new Promise((resolve) => setTimeout(resolve, 1800));
				heldTools.get("c1")?.();
				await running;
				await until("the request to close", () => seen.outcomes.has("checkpoint"));
				const delivered = handoffs(seen.events);
				assert.equal(delivered.length, 1, JSON.stringify(delivered));
				assert.match(JSON.stringify(delivered[0]), /this run is killed in about [23] seconds\. Finish the current tool call only, then stop and reply with a handoff: changed files, build\/test state, remaining work, and commit\/PR state\. Do not start new work\./);
				assert.equal(seen.outcomes.get("checkpoint"), "completed", "the steer shares the outcome of the turn and claims nothing");
			} finally { heldTools.get("c1")?.(); await child.dispose(); }
			const soon = prepare({ launchRequestId: "late-checkpoint", timeoutMs: 3000, deadlineAt: Date.now() + 3000, checkpointBeforeDeadlineMs: 2500 }, { tools: ["abort_fixture"] });
			const later = await open(soon.sessionFile, { early: [holdTools(["abort_fixture"])] });
			try {
				const seen = watch(soon.sessionId);
				addWebChildPendingRequest(soon.sessionId, { id: "late-checkpoint", text: webChildRequestText("late-checkpoint", "HELD_TOOL#c2 Task: hold a tool") });
				const running = later.prompt(webChildRequestText("late-checkpoint", "HELD_TOOL#c2 Task: hold a tool"));
				await new Promise((resolve) => setTimeout(resolve, 1500));
				heldTools.get("c2")?.();
				await running;
				await until("the request to close", () => seen.outcomes.has("late-checkpoint"));
				assert.deepEqual(handoffs(seen.events), [], "500 ms of lead is not enough for a checkpoint");
			} finally { heldTools.get("c2")?.(); await later.dispose(); }
		});
	} finally {
		await factory.dispose();
		for (const key of ["PI_CODING_AGENT_DIR", "PI_OFFLINE", "PI_SUBAGENTS_WEB_AUDIT"]) {
			if (savedEnv[key] === undefined) delete process.env[key]; else process.env[key] = savedEnv[key];
		}
		fs.rmSync(root, { recursive: true, force: true });
	}
});
