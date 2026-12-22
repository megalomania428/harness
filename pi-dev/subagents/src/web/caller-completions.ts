/**
 * Completions of caller-owned PI WEB children for the calling code. PI WEB records
 * the end of such a child's work in the parent's chat without a turn, and the
 * parent's extensions never see that record; the child's ledger holds the outcome.
 * Two files beside the child's ledger, each with a single writer, keep what the ledger cannot.
 * The parent records each caller-owned run of the child before its task is sent, with the
 * process that sends it, and whether the launch ended before the child took the task
 * (`<child id>.caller-runs`); a child with any such run stays the calling code's. The child's
 * companion records each caller-owned run it took and its frozen result by run id
 * (`<child id>.caller-results`), so a later run does not hide it. The parent watches its
 * caller-owned runs by these files and the ledger and emits `subagent:async-complete` once
 * per run the child took, remembering the delivery in its own session, so a reloaded or
 * reopened parent emits what it missed.
 */
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { acceptanceFailureMessage } from "../runs/shared/acceptance.ts";
import { SUBAGENT_ASYNC_COMPLETE_EVENT, type AcceptanceLedger } from "../shared/types.ts";
import { readProcessStartTime } from "./daemon.ts";
import { listWebChildLedgers, readWebChildLedger, webChildLedgerDir, type WebChildLedger, type WebChildRequestResult } from "./policy.ts";

/** Custom entry of the parent session that records a delivered completion: `{ version: 1, runId, sessionId }`. */
export const CALLER_COMPLETION_ENTRY_TYPE = "pi-subagents.caller-completion";
const POLL_MS = 1000;

function callerOwnedFile(sessionId: string, suffix: "caller-runs" | "caller-results"): string {
	if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(sessionId)) throw new Error(`Invalid child session id '${sessionId}'.`);
	return path.join(webChildLedgerDir(), `${sessionId}.${suffix}`);
}

/** The parsed file, or undefined when there is none; a damaged file throws. */
function readCallerOwnedFile(file: string): Record<string, unknown> | undefined {
	let raw: string;
	try {
		raw = fs.readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	const parsed: unknown = JSON.parse(raw);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || (parsed as { version?: unknown }).version !== 1) throw new Error(`Damaged caller-owned record ${file}.`);
	return parsed as Record<string, unknown>;
}

function writeCallerOwnedFile(file: string, data: Record<string, unknown>): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const temporary = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
	try {
		fs.writeFileSync(temporary, `${JSON.stringify({ version: 1, ...data }, null, 2)}\n`);
		fs.renameSync(temporary, file);
	} catch (error) {
		try { fs.rmSync(temporary, { force: true }); } catch { /* preserve the write error */ }
		throw error;
	}
}

/** The process that sends the task of a caller-owned run; its start time tells it from a later process with the same pid. */
export interface CallerOwnedRunSender {
	pid: number;
	startedAt?: string;
}

/** Only the parent writes this record. */
export interface CallerOwnedRunsRecord {
	/** Every caller-owned run of the child, oldest first; a run is never removed. */
	runs: string[];
	/** Runs whose launch has not ended yet, by the process that sends the task. */
	sending: Record<string, CallerOwnedRunSender>;
	/** Runs whose launch ended before the child took the task: the child never runs them. */
	refused: string[];
}

export function readCallerOwnedRunsRecord(sessionId: string): CallerOwnedRunsRecord {
	const record = readCallerOwnedFile(callerOwnedFile(sessionId, "caller-runs"));
	if (!record) return { runs: [], sending: {}, refused: [] };
	const { runs, sending, refused } = record as { runs?: unknown; sending?: unknown; refused?: unknown };
	const isIds = (value: unknown): value is string[] => Array.isArray(value) && value.every((runId) => typeof runId === "string");
	if (!isIds(runs) || !isIds(refused) || !refused.every((runId) => runs.includes(runId))
		|| !sending || typeof sending !== "object" || Array.isArray(sending)
		|| !Object.entries(sending).every(([runId, sender]) => runs.includes(runId) && Number.isInteger((sender as Partial<CallerOwnedRunSender> | null)?.pid))) {
		throw new Error(`Damaged caller-owned runs of child ${sessionId}.`);
	}
	return { runs, sending: sending as Record<string, CallerOwnedRunSender>, refused };
}

/** The caller-owned runs of a child; a child with any is the calling code's for good. */
export function readCallerOwnedRuns(sessionId: string): string[] {
	return readCallerOwnedRunsRecord(sessionId).runs;
}

/** The caller-owned run a request of the child takes: only the request that carries the run's task does, not a steer or follow-up. */
export function callerOwnedRunTakenBy(policy: { runId?: string; asyncReport?: { launchRequestId?: string } } | undefined, requestId: string, sessionId: string): string | undefined {
	const runId = policy?.runId;
	if (!runId || policy?.asyncReport?.launchRequestId !== requestId) return undefined;
	return readCallerOwnedRuns(sessionId).includes(runId) ? runId : undefined;
}

/**
 * The PI WEB children of a parent for its restore, with `retry` set while their directory or a ledger cannot be read now:
 * the restore takes the children it could read at once and lists the rest again on its next check. A damaged ledger
 * is skipped, as no later check reads it better.
 */
export function listChildLedgersForRestore(parentSessionFile: string): { ledgers: WebChildLedger[]; retry: boolean } {
	const problems: string[] = [];
	const ledgers = listWebChildLedgers(parentSessionFile, problems);
	return { ledgers, retry: problems.some((problem) => problem.startsWith("Cannot list PI WEB child ledgers") || problem.includes(" cannot be read: ")) };
}

function writeCallerOwnedRunsRecord(sessionId: string, record: CallerOwnedRunsRecord): void {
	writeCallerOwnedFile(callerOwnedFile(sessionId, "caller-runs"), { runs: record.runs, sending: record.sending, refused: record.refused });
}

/** A caller-owned run whose task this process is about to send. */
export function addCallerOwnedRun(sessionId: string, runId: string): void {
	const record = readCallerOwnedRunsRecord(sessionId);
	const startedAt = readProcessStartTime(process.pid);
	writeCallerOwnedRunsRecord(sessionId, {
		runs: [...record.runs.filter((id) => id !== runId), runId],
		sending: { ...record.sending, [runId]: { pid: process.pid, ...(startedAt ? { startedAt } : {}) } },
		refused: record.refused.filter((id) => id !== runId),
	});
}

/** The caller-owned run of a resumed child that could not turn quiet, taken back before its task: the child stays as it was. */
export function forgetCallerOwnedRun(sessionId: string, runId: string): void {
	const record = readCallerOwnedRunsRecord(sessionId);
	if (!record.runs.includes(runId)) return;
	const sending = { ...record.sending };
	delete sending[runId];
	writeCallerOwnedRunsRecord(sessionId, { runs: record.runs.filter((id) => id !== runId), sending, refused: record.refused.filter((id) => id !== runId) });
}

/** The launch of a caller-owned run ended: the child took the task, or, when `refused`, it never will. */
export function endCallerOwnedLaunch(sessionId: string, runId: string, refused: boolean): void {
	const record = readCallerOwnedRunsRecord(sessionId);
	if (!record.runs.includes(runId)) return;
	const sending = { ...record.sending };
	delete sending[runId];
	writeCallerOwnedRunsRecord(sessionId, { runs: record.runs, sending, refused: refused ? [...record.refused.filter((id) => id !== runId), runId] : record.refused });
}

function senderIsAlive(sender: CallerOwnedRunSender): boolean {
	try {
		process.kill(sender.pid, 0);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EPERM") return false;
	}
	// A restarted daemon may get the pid of the one that sent the task.
	return sender.startedAt === undefined || readProcessStartTime(sender.pid) === sender.startedAt;
}

/** Only the child's companion writes this record. */
export interface CallerOwnedResultsRecord {
	/** The caller-owned runs the child took. */
	taken: string[];
	/** Their frozen results by run id. */
	results: Record<string, WebChildRequestResult>;
}

export function readCallerOwnedResults(sessionId: string): CallerOwnedResultsRecord {
	const record = readCallerOwnedFile(callerOwnedFile(sessionId, "caller-results"));
	if (!record) return { taken: [], results: {} };
	const { taken, results } = record as { taken?: unknown; results?: unknown };
	if (!Array.isArray(taken) || !taken.every((runId) => typeof runId === "string")
		|| !results || typeof results !== "object" || Array.isArray(results)) {
		throw new Error(`Damaged caller-owned results of child ${sessionId}.`);
	}
	return { taken, results: results as Record<string, WebChildRequestResult> };
}

/** The child took the task of a caller-owned run. */
export function recordCallerOwnedTaken(sessionId: string, runId: string): void {
	const record = readCallerOwnedResults(sessionId);
	if (record.taken.includes(runId)) return;
	writeCallerOwnedFile(callerOwnedFile(sessionId, "caller-results"), { taken: [...record.taken, runId], results: record.results });
}

/** The result of a run the child took, frozen: a request cancelled before its turn has none, and a later one keeps the first. */
export function recordCallerOwnedResult(sessionId: string, runId: string, result: WebChildRequestResult): void {
	const record = readCallerOwnedResults(sessionId);
	if (!record.taken.includes(runId) || record.results[runId] !== undefined) return;
	writeCallerOwnedFile(callerOwnedFile(sessionId, "caller-results"), { taken: record.taken, results: { ...record.results, [runId]: result } });
}

export interface CallerOwnedWebCompletionHost {
	parentSessionFile: string;
	parentSessionId: string;
	events: { emit(channel: string, data: unknown): void };
	appendEntry(customType: string, data?: unknown): void;
	/** Run ids this parent session already delivered, from its `pi-subagents.caller-completion` entries. */
	delivered: Iterable<string>;
	/** Overrides for tests. */
	readLedger?: (sessionId: string) => WebChildLedger | undefined;
	readResults?: (sessionId: string) => CallerOwnedResultsRecord;
	readRuns?: (sessionId: string) => CallerOwnedRunsRecord;
	isAlive?: (sender: CallerOwnedRunSender) => boolean;
	endLaunch?: (sessionId: string, runId: string, refused: boolean) => void;
	listLedgers?: (parentSessionFile: string) => WebChildLedger[];
	timers?: Pick<typeof globalThis, "setInterval" | "clearInterval">;
}

export interface CallerOwnedWebCompletions {
	/**
	 * A caller-owned run of a child: emit its completion once it ended. The run counts as caller-owned at once, but nothing
	 * is emitted for it before the child took it, and a run the child will never take is let go without an event.
	 */
	watch(sessionId: string, runId: string): void;
	/**
	 * The launch of a caller-owned run ended: record it in the child's runs. A record that could not be written is
	 * written again on each check until it is, so a refused launch does not keep its run watched for good.
	 */
	endLaunch(sessionId: string, runId: string, refused: boolean): void;
	/** Check the watched runs now. */
	tick(): void;
	/** Whether `runId` is a caller-owned run this watcher was told of or restored, taken, delivered or not. */
	owns(runId: string): boolean;
	dispose(): void;
}

/** The run ids that the entries of a parent session record as delivered. */
export function deliveredCallerCompletions(entries: readonly unknown[]): Set<string> {
	const delivered = new Set<string>();
	for (const entry of entries) {
		const record = entry as { type?: unknown; customType?: unknown; data?: { runId?: unknown } } | undefined;
		if (record?.type === "custom" && record.customType === CALLER_COMPLETION_ENTRY_TYPE && typeof record.data?.runId === "string") delivered.add(record.data.runId);
	}
	return delivered;
}

/**
 * The `subagent:async-complete` payload of `runId`, a run the child took, once it ended, otherwise undefined. `results`
 * is read after `ledger`: the companion records the result of a run before the ledger moves on to a later run.
 */
export function callerCompletionPayload(ledger: WebChildLedger, results: Record<string, WebChildRequestResult>, runId: string, parentSessionId: string): Record<string, unknown> | undefined {
	const base = {
		id: runId,
		runId,
		source: "async",
		mode: "single",
		agent: ledger.agent,
		sessionId: parentSessionId,
		callerOwned: true,
		webHosted: true,
		triggerTurn: false,
		childSessionId: ledger.sessionId,
		sessionFile: ledger.sessionFile,
	};
	const result = results[runId];
	if (!result) {
		if (ledger.terminated) {
			const summary = `The child was stopped: ${ledger.terminated.reason}`;
			return { ...base, success: false, state: "stopped", stopped: true, exitCode: 1, summary, results: [{ agent: ledger.agent, success: false, state: "stopped", output: "", error: summary }] };
		}
		// The companion records the result before the ledger: a run the ledger shows ended, or one it went on from, has none.
		const ended = ledger.runId === runId && ledger.state !== "prepared" && ledger.state !== "running";
		if (!ended && ledger.runIds?.includes(runId) !== true) return undefined;
		const summary = ended
			? `Run ${runId} ended, but its outcome could not be recorded.`
			: `The child went on with run ${ledger.runId}; the outcome of run ${runId} was not recorded.`;
		return { ...base, success: false, state: "unknown", exitCode: 1, summary, results: [{ agent: ledger.agent, success: false, state: "unknown", output: "", error: summary }] };
	}
	// As in the terminal, an output its acceptance rejected makes the run a failed one.
	const acceptance = result.acceptance as AcceptanceLedger | undefined;
	const rejected = acceptance?.status === "rejected";
	const success = result.outcome === "completed" && result.outputFatal !== true && result.structuredOutputError === undefined && !rejected;
	const state = result.outcome === "aborted" ? "paused" : success ? "complete" : "failed";
	const output = result.finalOutput ?? "";
	const error = result.error ?? result.structuredOutputError ?? result.outputSaveError
		?? (rejected ? acceptanceFailureMessage(acceptance) ?? "Acceptance rejected the output." : undefined);
	return {
		...base,
		success,
		state,
		exitCode: success ? 0 : 1,
		...(result.outcome === "aborted" ? { interrupted: true } : {}),
		summary: success ? output : error ?? output,
		results: [{
			agent: ledger.agent,
			success,
			state,
			output,
			...(error ? { error } : {}),
			...(result.savedOutputPath ? { artifactPaths: { outputPath: result.savedOutputPath } } : {}),
			...(result.structuredOutput ? { structuredOutput: result.structuredOutput.value } : {}),
			...(acceptance !== undefined ? { acceptance } : {}),
		}],
	};
}

/** Watches the caller-owned runs of one parent session; `restore` picks up the runs a closed or reloaded parent missed. */
export function createCallerOwnedWebCompletions(host: CallerOwnedWebCompletionHost, options: { restore?: boolean } = {}): CallerOwnedWebCompletions {
	const readLedger = host.readLedger ?? readWebChildLedger;
	const readResults = host.readResults ?? readCallerOwnedResults;
	const readRuns = host.readRuns ?? readCallerOwnedRunsRecord;
	const isAlive = host.isAlive ?? senderIsAlive;
	const writeEnd = host.endLaunch ?? endCallerOwnedLaunch;
	/** Ends of launches still to be recorded, by run id. */
	const ends = new Map<string, { sessionId: string; refused: boolean }>();
	const timers = host.timers ?? globalThis;
	const delivered = new Set(host.delivered);
	const watched = new Map<string, string>();
	const owned = new Set<string>();
	let timer: ReturnType<typeof setInterval> | undefined;
	let disposed = false;
	const stopTimer = (): void => {
		if (timer !== undefined) timers.clearInterval(timer);
		timer = undefined;
	};
	/** The run stays the calling code's; only the watch for its completion ends. */
	const letGo = (runId: string): void => { watched.delete(runId); };
	const recordEnd = (sessionId: string, runId: string, refused: boolean): boolean => {
		try {
			writeEnd(sessionId, runId, refused);
			return true;
		} catch (error) {
			console.error(`[pi-subagents] Could not record the end of the launch of caller-owned run ${runId} of child ${sessionId}:`, error);
			return false;
		}
	};
	/** A reopened parent that could not list its children, or read the runs of some, reads them again on each check. */
	let unlisted = false;
	const unread = new Set<string>();
	/** Children a listing already found, so a listing again reads only the new ones. */
	const listed = new Set<string>();
	const readUnread = (): void => {
		if (unlisted) {
			try {
				const found = host.listLedgers ? { ledgers: host.listLedgers(host.parentSessionFile), retry: false } : listChildLedgersForRestore(host.parentSessionFile);
				for (const ledger of found.ledgers) {
					if (listed.has(ledger.sessionId)) continue;
					listed.add(ledger.sessionId);
					unread.add(ledger.sessionId);
				}
				unlisted = found.retry;
			} catch (error) {
				console.error("[pi-subagents] Could not list the PI WEB children of this parent:", error);
			}
		}
		for (const sessionId of [...unread]) {
			let runs: string[];
			try {
				runs = readRuns(sessionId).runs;
			} catch (error) {
				console.error(`[pi-subagents] Could not read the caller-owned runs of child ${sessionId}:`, error);
				continue;
			}
			unread.delete(sessionId);
			for (const runId of runs) {
				owned.add(runId);
				if (!delivered.has(runId)) watched.set(runId, sessionId);
			}
		}
	};
	/** Delivered completions whose record in the parent's session could not be written yet: written again on each check. */
	const unmarked = new Map<string, string>();
	const recordDelivery = (runId: string, sessionId: string): boolean => {
		try {
			host.appendEntry(CALLER_COMPLETION_ENTRY_TYPE, { version: 1, runId, sessionId });
			return true;
		} catch (error) {
			console.error(`[pi-subagents] Could not record the delivered completion of run ${runId}:`, error);
			return false;
		}
	};
	const tick = (): void => {
		if (unlisted || unread.size > 0) readUnread();
		for (const [runId, sessionId] of [...unmarked]) if (recordDelivery(runId, sessionId)) unmarked.delete(runId);
		for (const [runId, end] of [...ends]) if (recordEnd(end.sessionId, runId, end.refused)) ends.delete(runId);
		for (const [runId, sessionId] of [...watched]) {
			let payload: Record<string, unknown> | undefined;
			try {
				const runs = readRuns(sessionId);
				const ledger = readLedger(sessionId);
				const results = readResults(sessionId);
				if (!results.taken.includes(runId)) {
					// A run taken back before its task was never sent.
					if (!runs.runs.includes(runId)) {
						letGo(runId);
						continue;
					}
					const sender = runs.sending[runId];
					// The child never runs a refused launch, a stopped child takes nothing, and the task of a launch
					// whose process is gone went with it: PI WEB keeps a task only in the process that hosts the child.
					if (runs.refused.includes(runId) || ledger?.terminated || (sender !== undefined && !isAlive(sender))) letGo(runId);
					continue;
				}
				payload = ledger ? callerCompletionPayload(ledger, results.results, runId, host.parentSessionId) : undefined;
			} catch (error) {
				console.error(`[pi-subagents] Could not read the records of caller-owned child ${sessionId}:`, error);
			}
			if (!payload) continue;
			watched.delete(runId);
			delivered.add(runId);
			// The event goes out before the delivery is recorded: a parent that dies in between emits it again once reopened
			// rather than never.
			try {
				host.events.emit(SUBAGENT_ASYNC_COMPLETE_EVENT, payload);
			} catch (error) {
				console.error(`[pi-subagents] Completion observer failed for caller-owned run ${runId}:`, error);
			}
			if (!recordDelivery(runId, sessionId)) unmarked.set(runId, sessionId);
		}
		if (watched.size === 0 && ends.size === 0 && unmarked.size === 0 && !unlisted && unread.size === 0) stopTimer();
	};
	const startTimer = (): void => {
		if (timer !== undefined) return;
		timer = timers.setInterval(tick, POLL_MS);
		(timer as { unref?: () => void }).unref?.();
	};
	const watch = (sessionId: string, runId: string): void => {
		if (disposed || !runId) return;
		owned.add(runId);
		if (delivered.has(runId)) return;
		watched.set(runId, sessionId);
		startTimer();
	};
	const endLaunch = (sessionId: string, runId: string, refused: boolean): void => {
		// A closed parent's launch may end after its watcher is gone: its record is then written once, as here.
		if (recordEnd(sessionId, runId, refused) || disposed) return;
		ends.set(runId, { sessionId, refused });
		startTimer();
	};
	if (options.restore) {
		unlisted = true;
		readUnread();
		if (watched.size > 0 || unlisted || unread.size > 0) startTimer();
	}
	return {
		watch,
		endLaunch,
		tick,
		owns: (runId) => owned.has(runId),
		dispose: () => {
			disposed = true;
			watched.clear();
			ends.clear();
			unmarked.clear();
			unread.clear();
			unlisted = false;
			stopTimer();
		},
	};
}
