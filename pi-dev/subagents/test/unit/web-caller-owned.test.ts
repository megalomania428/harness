import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
	CALLER_COMPLETION_ENTRY_TYPE,
	addCallerOwnedRun,
	callerCompletionPayload,
	callerOwnedRunTakenBy,
	createCallerOwnedWebCompletions,
	deliveredCallerCompletions,
	endCallerOwnedLaunch,
	forgetCallerOwnedRun,
	readCallerOwnedResults,
	readCallerOwnedRuns,
	readCallerOwnedRunsRecord,
	recordCallerOwnedResult,
	recordCallerOwnedTaken,
	type CallerOwnedResultsRecord,
	type CallerOwnedRunsRecord,
} from "../../src/web/caller-completions.ts";
import { webChildLedgerDir, WebChildLedgerError, writeWebChildLedger, type WebChildLedger, type WebChildRequestResult } from "../../src/web/policy.ts";
import { SUBAGENT_ASYNC_COMPLETE_EVENT } from "../../src/shared/types.ts";

function ledger(overrides: Partial<WebChildLedger> = {}): WebChildLedger {
	return {
		schemaVersion: 1,
		sessionId: "child-1",
		sessionFile: "/sessions/child-1.jsonl",
		cwd: "/repo",
		parentSessionFile: "/sessions/parent.jsonl",
		runId: "run-1",
		agent: "worker",
		digest: "digest",
		mode: "async",
		state: "running",
		updatedAt: new Date(0).toISOString(),
		...overrides,
	};
}

function manualTimers() {
	const intervals = new Map<number, () => void>();
	let next = 1;
	return {
		api: {
			setInterval: ((handler: () => void) => { const id = next++; intervals.set(id, handler); return id; }) as unknown as typeof setInterval,
			clearInterval: ((id: number) => { intervals.delete(id); }) as unknown as typeof clearInterval,
		},
		active: () => intervals.size,
	};
}

const done = (finalOutput: string): WebChildRequestResult => ({ requestId: "r", outcome: "completed", finalOutput });
const launched = (...runs: string[]): CallerOwnedRunsRecord => ({ runs, sending: {}, refused: [] });
const took = (results: Record<string, WebChildRequestResult>, ...taken: string[]): CallerOwnedResultsRecord => ({ taken: [...new Set([...taken, ...Object.keys(results)])], results });

describe("caller-owned PI WEB completions", () => {
	it("builds the completion of a run from its recorded result once the run ended", () => {
		assert.equal(callerCompletionPayload(ledger(), {}, "run-1", "parent-1"), undefined, "a running run has no completion yet");
		const acceptance = { status: "rejected", runtimeChecks: [{ status: "failed", message: "tests fail" }], verifyRuns: [] };
		const rejected = callerCompletionPayload(ledger({ state: "settled" }), { "run-1": { ...done("Done"), acceptance } }, "run-1", "parent-1");
		assert.deepEqual([rejected?.success, rejected?.state, rejected?.exitCode, rejected?.summary], [false, "failed", 1, "Acceptance rejected: tests fail"], "an output its acceptance rejected is a failed run");
		const completed = callerCompletionPayload(ledger({ state: "settled" }), { "run-1": done("Done") }, "run-1", "parent-1");
		assert.deepEqual({ ...completed, results: undefined }, {
			id: "run-1", runId: "run-1", source: "async", mode: "single", agent: "worker", sessionId: "parent-1", callerOwned: true, webHosted: true, triggerTurn: false,
			childSessionId: "child-1", sessionFile: "/sessions/child-1.jsonl", success: true, state: "complete", exitCode: 0, summary: "Done", results: undefined,
		});
		const aborted = callerCompletionPayload(ledger(), { "run-1": { requestId: "r", outcome: "aborted", error: "Stopped" } }, "run-1", "parent-1");
		assert.deepEqual([aborted?.success, aborted?.state, aborted?.interrupted], [false, "paused", true]);
		const stopped = callerCompletionPayload(ledger({ state: "stopped", terminated: { at: "t", reason: "operator" } }), {}, "run-1", "parent-1");
		assert.deepEqual([stopped?.success, stopped?.state, stopped?.stopped], [false, "stopped", true]);
		assert.equal(callerCompletionPayload(ledger({ runId: "run-0" }), {}, "run-1", "parent-1"), undefined, "a run the child has not accepted yet waits");
		assert.equal(callerCompletionPayload(ledger({ runId: "run-2", runIds: ["run-1"] }), {}, "run-1", "parent-1")?.state, "unknown", "a run gone on without a recorded result");
		const unrecorded = callerCompletionPayload(ledger({ state: "settled", launchResult: done("Done") }), {}, "run-1", "parent-1");
		assert.deepEqual([unrecorded?.state, unrecorded?.summary], ["unknown", "Run run-1 ended, but its outcome could not be recorded."], "a run whose result could not be recorded");
		const later = ledger({ runId: "run-2", runIds: ["run-1"], launchResult: done("Second") });
		assert.equal(callerCompletionPayload(later, { "run-1": done("First") }, "run-1", "parent-1")?.summary, "First", "a later run keeps the result of an earlier one");
		assert.equal(callerCompletionPayload(later, { "run-1": done("First") }, "run-2", "parent-1"), undefined, "the ledger's own result is never taken for a run");
	});

	it("delivers the result of each run of a child resumed before the earlier result was delivered", () => {
		let child = ledger();
		let results = took({}, "run-1");
		let runs = launched("run-1");
		const emitted: Array<{ runId?: string; state?: string; summary?: string }> = [];
		const timers = manualTimers();
		const completions = createCallerOwnedWebCompletions({
			parentSessionFile: "/sessions/parent.jsonl",
			parentSessionId: "parent-1",
			events: { emit: (_event, data) => { emitted.push(data as { runId?: string; state?: string; summary?: string }); } },
			appendEntry: () => {},
			delivered: [],
			readLedger: () => child,
			readResults: () => results,
			readRuns: () => runs,
			isAlive: () => true,
			listLedgers: () => [child],
			timers: timers.api,
		}, { restore: true });
		// run-1 ended, then run-2 was resumed and its task is still being sent.
		results = took({ "run-1": done("First") });
		runs = { runs: ["run-1", "run-2"], sending: { "run-2": { pid: 1 } }, refused: [] };
		completions.watch("child-1", "run-2");
		assert.equal(completions.owns("run-2"), true, "a run is the calling code's before its task is sent");
		completions.tick();
		assert.deepEqual(emitted.map((entry) => [entry.runId, entry.state, entry.summary]), [["run-1", "complete", "First"]]);
		// The child took run-2 and finished it with another outcome.
		results = took({ "run-1": done("First") }, "run-2");
		child = { ...child, runId: "run-2", runIds: ["run-1"] };
		completions.tick();
		assert.equal(emitted.length, 1, "run-2 still works");
		results = took({ "run-1": done("First"), "run-2": { requestId: "r2", outcome: "failed", error: "Broke" } });
		completions.tick();
		assert.deepEqual(emitted.map((entry) => [entry.runId, entry.state]), [["run-1", "complete"], ["run-2", "failed"]]);
		assert.equal(completions.owns("run-3"), false);
		completions.dispose();
	});

	it("emits nothing for a run its child never took and lets it go once the child never will", () => {
		const emitted: unknown[] = [];
		let alive = true;
		let child = ledger({ runId: "run-1", state: "prepared" });
		let results = took({});
		let runs: CallerOwnedRunsRecord = { runs: ["run-1"], sending: { "run-1": { pid: 4242 } }, refused: [] };
		const timers = manualTimers();
		const host = {
			parentSessionFile: "/sessions/parent.jsonl",
			parentSessionId: "parent-1",
			events: { emit: (_event: string, data: unknown) => { emitted.push(data); } },
			appendEntry: () => {},
			delivered: [],
			readLedger: () => child,
			readResults: () => results,
			readRuns: () => runs,
			isAlive: () => alive,
			listLedgers: () => [child],
			timers: timers.api,
		};
		const watcher = (): ReturnType<typeof createCallerOwnedWebCompletions> => createCallerOwnedWebCompletions(host, { restore: true });
		// A fresh child names its run in the ledger before it took the task, and the parent marks a launch that failed so.
		let completions = watcher();
		assert.equal(completions.owns("run-1"), true, "the run is the calling code's while its task is sent, also after a reload");
		completions.tick();
		child = { ...child, state: "failed" };
		completions.tick();
		assert.deepEqual([emitted.length, timers.active()], [0, 1], "a launch still sending its task waits");
		runs = { runs: ["run-1"], sending: {}, refused: ["run-1"] };
		completions.tick();
		assert.deepEqual([emitted.length, timers.active(), completions.owns("run-1")], [0, 0, true], "a refused launch is let go without an event and stays the code's");
		completions.dispose();
		// A run taken back before its task was never sent.
		runs = { runs: [], sending: {}, refused: [] };
		completions = watcher();
		completions.watch("child-1", "run-1");
		completions.tick();
		assert.deepEqual([emitted.length, timers.active()], [0, 0]);
		completions.dispose();
		// A child stopped while the launch waited takes nothing.
		runs = { runs: ["run-1"], sending: { "run-1": { pid: 4242 } }, refused: [] };
		child = ledger({ runId: "run-1", state: "stopped", terminated: { at: "t", reason: "operator" } });
		completions = watcher();
		completions.tick();
		assert.deepEqual([emitted.length, timers.active()], [0, 0], "a run the child never took is not reported as stopped");
		completions.dispose();
		// The process that sent the task is gone, and the task with it.
		child = ledger({ runId: "run-1", state: "prepared" });
		alive = false;
		completions = watcher();
		completions.tick();
		assert.deepEqual([emitted.length, timers.active()], [0, 0]);
		completions.dispose();
		// The child took the run although its launch ended as refused: what the child records wins.
		results = took({}, "run-1");
		runs = { runs: ["run-1"], sending: {}, refused: ["run-1"] };
		child = ledger({ runId: "run-1", state: "stopped", terminated: { at: "t", reason: "operator" } });
		completions = watcher();
		completions.tick();
		assert.deepEqual(emitted.map((entry) => (entry as { state?: string }).state), ["stopped"]);
		completions.dispose();
	});

	it("records the end of a refused launch again until it is written, then lets the run go", () => {
		let runs: CallerOwnedRunsRecord = { runs: ["run-1"], sending: { "run-1": { pid: 4242 } }, refused: [] };
		let failing = true;
		const timers = manualTimers();
		const completions = createCallerOwnedWebCompletions({
			parentSessionFile: "/sessions/parent.jsonl",
			parentSessionId: "parent-1",
			events: { emit: () => { assert.fail("a refused launch has no completion"); } },
			appendEntry: () => {},
			delivered: [],
			readLedger: () => ledger({ runId: "run-1", state: "prepared" }),
			readResults: () => took({}),
			readRuns: () => runs,
			isAlive: () => true,
			endLaunch: (_sessionId, runId, refused) => {
				if (failing) throw new Error("ENOSPC");
				runs = { runs: runs.runs, sending: {}, refused: refused ? [runId] : [] };
			},
			listLedgers: () => [],
			timers: timers.api,
		});
		completions.watch("child-1", "run-1");
		completions.endLaunch("child-1", "run-1", true);
		completions.tick();
		assert.equal(timers.active(), 1, "the run waits while its end is not recorded");
		failing = false;
		completions.tick();
		assert.deepEqual([runs.refused, timers.active()], [["run-1"], 0]);
		completions.dispose();
	});

	it("emits each completion once, records it in the parent and picks up what a closed parent missed", () => {
		const ledgers = new Map<string, WebChildLedger>([
			["child-1", ledger()],
			["child-2", ledger({ sessionId: "child-2", runId: "run-2" })],
			["child-3", ledger({ sessionId: "child-3", runId: "run-3" })],
			["child-4", ledger({ sessionId: "child-4", runId: "run-4" })],
		]);
		const results = new Map<string, CallerOwnedResultsRecord>([
			["child-1", took({}, "run-1")],
			["child-2", took({ "run-2": { requestId: "r", outcome: "failed", error: "Broke" } })],
			["child-3", took({ "run-3": done("") })],
			["child-4", took({ "run-4": done("") })],
		]);
		const runs = new Map<string, CallerOwnedRunsRecord>([["child-1", launched("run-1")], ["child-2", launched("run-2")], ["child-3", launched("run-3")]]);
		const emitted: Array<{ event: string; data: { runId?: string; state?: string } }> = [];
		const entries: Array<{ customType: string; data: unknown }> = [];
		const order: string[] = [];
		const timers = manualTimers();
		const completions = createCallerOwnedWebCompletions({
			parentSessionFile: "/sessions/parent.jsonl",
			parentSessionId: "parent-1",
			events: { emit: (event, data) => { order.push("emit"); emitted.push({ event, data: data as { runId?: string; state?: string } }); } },
			appendEntry: (customType, data) => { order.push("record"); entries.push({ customType, data }); },
			delivered: deliveredCallerCompletions([{ type: "custom", customType: CALLER_COMPLETION_ENTRY_TYPE, data: { version: 1, runId: "run-3", sessionId: "child-3" } }]),
			readLedger: (sessionId) => ledgers.get(sessionId),
			readResults: (sessionId) => results.get(sessionId) ?? took({}),
			readRuns: (sessionId) => runs.get(sessionId) ?? launched(),
			listLedgers: () => [...ledgers.values()],
			timers: timers.api,
		}, { restore: true });
		completions.tick();
		assert.deepEqual(emitted.map((entry) => [entry.event, entry.data.runId, entry.data.state]), [[SUBAGENT_ASYNC_COMPLETE_EVENT, "run-2", "failed"]], "run-3 was delivered before, run-4 is not caller-owned");
		assert.deepEqual(entries, [{ customType: CALLER_COMPLETION_ENTRY_TYPE, data: { version: 1, runId: "run-2", sessionId: "child-2" } }]);
		assert.deepEqual(order, ["emit", "record"], "a parent that dies in between emits the completion again rather than never");
		assert.equal(timers.active(), 1, "run-1 is still watched");
		results.set("child-1", took({ "run-1": done("Done") }));
		completions.tick();
		completions.tick();
		assert.deepEqual(emitted.map((entry) => entry.data.runId), ["run-2", "run-1"]);
		assert.equal(timers.active(), 0, "nothing left to watch");
		completions.watch("child-1", "run-1");
		assert.equal(timers.active(), 0, "a delivered run is not watched again");
		assert.equal(completions.owns("run-3"), true, "a delivered run is still known as caller-owned");
		assert.equal(completions.owns("run-4"), false);
		completions.dispose();
	});

	it("reads the caller-owned runs a reopened parent could not list or read again on each check until it can", () => {
		let listFails = true;
		let readFails = true;
		const emitted: string[] = [];
		const timers = manualTimers();
		const completions = createCallerOwnedWebCompletions({
			parentSessionFile: "/sessions/parent.jsonl",
			parentSessionId: "parent-1",
			events: { emit: (_event, data) => { emitted.push(String((data as { runId?: string }).runId)); } },
			appendEntry: () => {},
			delivered: [],
			readLedger: () => ledger({ state: "settled" }),
			readResults: () => took({ "run-1": done("Done") }),
			readRuns: () => { if (readFails) throw new Error("EIO"); return launched("run-1"); },
			listLedgers: () => { if (listFails) throw new Error("EIO"); return [ledger()]; },
			timers: timers.api,
		}, { restore: true });
		assert.deepEqual([completions.owns("run-1"), timers.active()], [false, 1], "the children could not be listed: the restore goes on");
		listFails = false;
		completions.tick();
		assert.deepEqual([completions.owns("run-1"), emitted, timers.active()], [false, [], 1], "the child is listed, its runs are not read yet");
		readFails = false;
		completions.tick();
		assert.deepEqual([completions.owns("run-1"), emitted, timers.active()], [true, ["run-1"], 0], "the run is the code's again and its completion is emitted");
		completions.dispose();
	});

	it("lists the children of a reopened parent again while their directory or a ledger cannot be read, and restores those it could read at once", () => {
		const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-caller-owned-restore-"));
		const previous = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		try {
			// A file where the directory of the ledgers is: listing it fails as a passing read error would.
			fs.mkdirSync(path.dirname(webChildLedgerDir()), { recursive: true });
			fs.writeFileSync(webChildLedgerDir(), "");
			const runOf = (sessionId: string) => sessionId === "child-1" ? "run-1" : "run-3";
			const emitted: string[] = [];
			const timers = manualTimers();
			const completions = createCallerOwnedWebCompletions({
				parentSessionFile: "/sessions/parent.jsonl",
				parentSessionId: "parent-1",
				events: { emit: (_event, data) => { emitted.push(String((data as { runId?: string }).runId)); } },
				appendEntry: () => {},
				delivered: [],
				readLedger: (sessionId) => ledger({ sessionId, runId: runOf(sessionId), state: "settled" }),
				readResults: (sessionId) => took({ [runOf(sessionId)]: done("Done") }),
				readRuns: (sessionId) => launched(runOf(sessionId)),
				timers: timers.api,
			}, { restore: true });
			assert.deepEqual([completions.owns("run-1"), timers.active()], [false, 1], "the children could not be listed: the restore goes on");
			fs.rmSync(webChildLedgerDir(), { force: true });
			writeWebChildLedger(ledger());
			// A directory where a ledger is: reading it fails, while the other children are read.
			fs.mkdirSync(path.join(webChildLedgerDir(), "child-3.json"));
			fs.writeFileSync(path.join(webChildLedgerDir(), "child-2.json"), "{");
			completions.tick();
			assert.deepEqual([completions.owns("run-1"), emitted, timers.active()], [true, ["run-1"], 1], "a child it could read is restored at once, the unreadable one is listed again");
			fs.rmdirSync(path.join(webChildLedgerDir(), "child-3.json"));
			writeWebChildLedger(ledger({ sessionId: "child-3", sessionFile: "/sessions/child-3.jsonl", runId: "run-3" }));
			completions.tick();
			assert.deepEqual([completions.owns("run-3"), emitted, timers.active()], [true, ["run-1", "run-3"], 0], "a damaged ledger of another child does not hold the restore");
			completions.dispose();
		} finally {
			if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previous;
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});

	it("says once that the outcome of a run is unknown when the child's ledger is damaged, and waits while it cannot be read", () => {
		let damaged = false;
		let results = took({}, "run-1", "run-2");
		const emitted: Array<{ runId?: string; state?: string; success?: boolean; summary?: string; sessionFile?: string }> = [];
		const timers = manualTimers();
		const completions = createCallerOwnedWebCompletions({
			parentSessionFile: "/sessions/parent.jsonl",
			parentSessionId: "parent-1",
			events: { emit: (_event, data) => { emitted.push(data as (typeof emitted)[number]); } },
			appendEntry: () => {},
			delivered: [],
			readLedger: () => { throw new WebChildLedgerError("the pi-subagents ledger /l/child-1.json is not valid JSON", damaged); },
			readResults: () => results,
			readRuns: () => launched("run-1", "run-2"),
			timers: timers.api,
		});
		completions.watch("child-1", "run-1");
		completions.watch("child-1", "run-2");
		completions.tick();
		assert.deepEqual([emitted, timers.active()], [[], 1], "an unreadable ledger is read again");
		damaged = true;
		results = took({ "run-2": done("Second") }, "run-1");
		completions.tick();
		completions.tick();
		assert.deepEqual(emitted.map((entry) => [entry.runId, entry.state, entry.success, entry.sessionFile]), [["run-1", "unknown", false, undefined], ["run-2", "complete", true, undefined]]);
		assert.match(emitted[0]?.summary ?? "", /\/l\/child-1\.json is not valid JSON/);
		assert.equal(timers.active(), 0);
		completions.dispose();
	});

	it("records a delivered completion again on each check until the parent's session takes the record", () => {
		let failing = true;
		const entries: Array<{ customType: string; data: unknown }> = [];
		let emitted = 0;
		const timers = manualTimers();
		const completions = createCallerOwnedWebCompletions({
			parentSessionFile: "/sessions/parent.jsonl",
			parentSessionId: "parent-1",
			events: { emit: () => { emitted += 1; } },
			appendEntry: (customType, data) => { if (failing) throw new Error("ENOSPC"); entries.push({ customType, data }); },
			delivered: [],
			readLedger: () => ledger({ state: "settled" }),
			readResults: () => took({ "run-1": done("Done") }),
			readRuns: () => launched("run-1"),
			timers: timers.api,
		});
		completions.watch("child-1", "run-1");
		completions.tick();
		assert.deepEqual([emitted, entries, timers.active()], [1, [], 1], "the record is still to be written");
		failing = false;
		completions.tick();
		assert.deepEqual([emitted, entries, timers.active()], [1, [{ customType: CALLER_COMPLETION_ENTRY_TYPE, data: { version: 1, runId: "run-1", sessionId: "child-1" } }], 0], "emitted once, recorded once");
		completions.dispose();
	});
});

describe("caller-owned records of a PI WEB child", () => {
	it("keeps the runs and the results of a child in files apart from its ledger", () => {
		const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-caller-owned-records-"));
		const previous = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		try {
			assert.deepEqual(readCallerOwnedRuns("child-1"), [], "a child without the file is not caller-owned");
			addCallerOwnedRun("child-1", "run-1");
			addCallerOwnedRun("child-1", "run-2");
			addCallerOwnedRun("child-1", "run-3");
			const record = readCallerOwnedRunsRecord("child-1");
			assert.deepEqual([record.runs, Object.keys(record.sending), record.sending["run-1"]?.pid], [["run-1", "run-2", "run-3"], ["run-1", "run-2", "run-3"], process.pid]);
			endCallerOwnedLaunch("child-1", "run-1", false);
			endCallerOwnedLaunch("child-1", "run-2", false);
			endCallerOwnedLaunch("child-1", "run-3", true);
			assert.deepEqual(readCallerOwnedRunsRecord("child-1"), { runs: ["run-1", "run-2", "run-3"], sending: {}, refused: ["run-3"] }, "a refused run stays the code's");
			addCallerOwnedRun("child-2", "run-4");
			forgetCallerOwnedRun("child-2", "run-4");
			assert.deepEqual(readCallerOwnedRunsRecord("child-2"), { runs: [], sending: {}, refused: [] }, "a run taken back leaves the child as it was");
			recordCallerOwnedResult("child-1", "run-3", done("Cancelled before its turn"));
			assert.deepEqual(readCallerOwnedResults("child-1"), { taken: [], results: {} }, "a run the child never took has no result");
			recordCallerOwnedTaken("child-1", "run-1");
			recordCallerOwnedTaken("child-1", "run-2");
			recordCallerOwnedResult("child-1", "run-1", done("First"));
			recordCallerOwnedResult("child-1", "run-2", done("Second"));
			recordCallerOwnedResult("child-1", "run-1", done("A later request of the same policy"));
			assert.deepEqual(readCallerOwnedResults("child-1").taken, ["run-1", "run-2"]);
			assert.deepEqual(Object.fromEntries(Object.entries(readCallerOwnedResults("child-1").results).map(([runId, result]) => [runId, result.finalOutput])), { "run-1": "First", "run-2": "Second" }, "the first result of a run stays");
			assert.deepEqual(fs.readdirSync(webChildLedgerDir()).sort(), ["child-1.caller-results", "child-1.caller-runs", "child-2.caller-runs"], "no ledger-named file and no leftovers; the child that took its run back keeps an empty runs record");
			fs.writeFileSync(path.join(webChildLedgerDir(), "child-1.caller-runs"), "{");
			assert.throws(() => readCallerOwnedRuns("child-1"));
			assert.throws(() => readCallerOwnedRuns("../child-1"), /Invalid child session id/);
		} finally {
			if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previous;
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});

	it("lets only the request that carries the task of a caller-owned run take it", () => {
		const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-caller-owned-taken-"));
		const previous = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		try {
			const policy = { runId: "run-2", asyncReport: { launchRequestId: "launch-2" } };
			assert.equal(callerOwnedRunTakenBy(policy, "launch-2", "child-1"), undefined, "a run the parent never recorded is not caller-owned");
			addCallerOwnedRun("child-1", "run-2");
			assert.equal(callerOwnedRunTakenBy(policy, "steer-1", "child-1"), undefined, "a steer or a follow-up of a refused run does not take it");
			assert.equal(callerOwnedRunTakenBy(policy, "launch-2", "child-1"), "run-2");
		} finally {
			if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previous;
			fs.rmSync(agentDir, { recursive: true, force: true });
		}
	});
});
