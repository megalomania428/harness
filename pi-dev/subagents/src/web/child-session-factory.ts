/**
 * Parent-side adapter: a `ChildSessionFactory` whose children are sessions of
 * the PI WEB daemon that hosts the parent.
 *
 * The daemon owns execution and lifecycle. The adapter prepares the child
 * session file, opens it through the daemon, waits for the companion to
 * confirm the restored contract, sends prompts and steering through the
 * daemon's HTTP API, observes the child through the process registry and
 * aborts through the daemon. Each prompt is registered as a pending request
 * before it is posted; the companion claims it on the matching input and
 * reports the outcome of exactly the turn that carried it, so a turn started
 * from the browser is never taken for the adapter's. It never closes the
 * child runtime on its own: releasing a finished run only stops observing it.
 * A terminal stop is a separate, explicit operation.
 */
import { randomUUID } from "node:crypto";
import * as path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { captureStagedIndexBaseline } from "../runs/shared/acceptance.ts";
import type { ChildSession, ChildSessionEvent, ChildSessionFactory, ChildSessionLaunch } from "../runs/shared/child-session.ts";
import { fileGone, fileGoneAsync, removeFile, replaceWholeFile } from "../shared/durable-files.ts";
import { prunedForkRecoveryPath } from "../shared/pruned-fork.ts";
import { piWebErrorText, type PiWebDaemon } from "./daemon.ts";
import {
	createWebChildAsyncReport,
	createWebChildPolicy,
	parseWebChildSessionFile,
	prepareWebChildSessionFile,
	loadWebChildLedger,
	readWebChildPolicy,
	recordWebChildTombstone,
	reviveWebChildPolicy,
	serializeChildRuntimeConfig,
	updateWebChildLedger,
	webChildFork,
	webChildLabel,
	writeWebChildLedger,
	type WebChildAsyncReport,
	type WebChildLedgerState,
	type WebChildPolicy,
	type WebChildReportInput,
	type WebChildRequestResult,
} from "./policy.ts";
import {
	addWebChildPendingRequest,
	cancelWebChildRequest,
	postWebChildRequest,
	publishWebCompanionState,
	releaseWebChildChannel,
	webChildBusyText,
	webChildChannel,
	webChildRequestText,
	type WebChildEvent,
	type WebChildTurnClaimedEvent,
	type WebChildTurnSettledEvent,
} from "./registry.ts";

const OPEN_TIMEOUT_MS = 30_000;
const ABORT_TIMEOUT_MS = 15_000;

export interface WebChildRecord {
	sessionId: string;
	sessionFile: string;
	cwd: string;
	runId: string;
	agent: string;
	session: WebChildSession;
}

export interface WebChildSession extends ChildSession {
	readonly cwd: string;
	/** Terminal stop: tombstone, abort, then close the runtime. */
	stop(reason: string): Promise<void>;
	/**
	 * Stop observing without touching the child: the accepted request keeps
	 * running in PI WEB and its companion finishes it. Unlike `dispose()` it
	 * cancels nothing. A request that waits for its answer ends with `reason`;
	 * one the child has not accepted yet is cancelled instead.
	 */
	detach(reason?: Error): void;
	/** Only a child started with `startAwaited`: the result of its launch request and the claim of its work period. */
	readonly awaited?: {
		/** The result the companion froze when the request that carried the task closed. */
		launchResult(): WebChildRequestResult | undefined;
		/** The result reached the call that waited for it. */
		returned(): void;
		/** The call ends without a result, so the child wakes the parent when it finishes. */
		released(): void;
	};
}

/** What an asynchronous launch, which does not wait for its child, needs besides the launch itself. */
export interface WebAsyncStart {
	/** The task message, sent as the child's first input. */
	task: string;
	/** What the companion needs to write the report of the finished work. */
	report: WebChildReportInput;
	signal?: AbortSignal;
	/** RPC `callerOwned`: the child's link is quiet in PI WEB and the completion goes to the calling code. */
	callerOwned?: boolean;
}

/** What a launch whose call waits for the result needs besides the launch itself. */
export interface WebAwaitedStart {
	report: WebChildReportInput;
	/** The waiting call's signal; it cancels the launch until the child accepted the task and then only ends the wait. */
	signal?: AbortSignal;
}

export interface WebAsyncStarted {
	sessionId: string;
	sessionFile: string;
	cwd: string;
	runId: string;
	agent: string;
	model?: string;
}

export interface WebChildSessionFactory extends ChildSessionFactory {
	readonly children: ReadonlyMap<string, WebChildRecord>;
	/**
	 * Create the child as a tracked session of PI WEB and hand it the task. Resolves
	 * once the child accepted the task; the factory no longer observes it then.
	 */
	startAsync(launch: ChildSessionLaunch, start: WebAsyncStart): Promise<WebAsyncStarted>;
	/**
	 * Create the child as a tracked session of PI WEB, claiming its work period for
	 * the waiting call. The first `prompt` of the returned session sends the task and
	 * waits until the request that carries it closes.
	 */
	startAwaited(launch: ChildSessionLaunch, start: WebAwaitedStart): Promise<WebChildSession>;
	/**
	 * The orchestrator is about to continue a child whose result a call took: its
	 * claim is released first, so the end of the continued work period wakes the parent.
	 */
	releaseReturnedClaim(childSessionId: string): void;
}

export interface WebChildSessionFactoryOptions {
	daemon: PiWebDaemon;
	parentSessionFile: string;
	parentSessionId?: string;
	parentCwd: string;
	/** Records the claim of a child's work period in the parent session (`pi-web.subsession.claim`). */
	claim(childSessionId: string, state: "awaiting" | "returned" | "released"): void;
	/** Records the label of a resumed child's new launch in the parent session (`pi-web.subsession.label`). */
	label?(childSessionId: string, label: string): void;
	/** Records in the parent session that PI WEB never wakes the parent for the child (`pi-web.subsession.quiet`). */
	quiet?(childSessionId: string): void;
	/** A caller-owned run is about to be sent to a child: record it before the task, so the run is the calling code's at once. */
	callerOwnedPending?(childSessionId: string, runId: string): void;
	/** Writes out the parent session when Pi has not written its file yet: Pi writes it only with the first answer of the model. */
	persistParent?(): void;
	/** The caller-owned run of a resumed child whose link could not turn quiet: take it back before its task. */
	callerOwnedForget?(childSessionId: string, runId: string): void;
	/** The launch of the caller-owned run ended: the child took the task, or, when `refused`, it never will. */
	callerOwnedLaunchEnded?(childSessionId: string, runId: string, refused: boolean): void;
	/** Called for every child the factory created, so management commands can find it. */
	onChild?: (record: WebChildRecord) => void;
	/** Overrides for contract tests. */
	timeouts?: { openMs?: number; abortMs?: number };
}

function sessionRoute(sessionId: string, action: string): string {
	return `/sessions/${encodeURIComponent(sessionId)}/${action}`;
}

/** Reasons a launch cannot be hosted by PI WEB; checked before anything is written. */
export function webLaunchError(launch: ChildSessionLaunch, parentCwd: string): string | undefined {
	if (launch.machine) return "pane-native (machine) placement is not available for PI WEB hosted children";
	if (launch.storage.kind !== "file") return "a PI WEB hosted child needs a prepared session file";
	if (path.resolve(launch.cwd) !== path.resolve(parentCwd)) return `a PI WEB hosted child runs in the parent's cwd (${parentCwd}); '${launch.cwd}' was requested`;
	if (launch.extensionPaths.length > 0) return `agent extensions (${launch.extensionPaths.join(", ")}) cannot be loaded into a PI WEB session; the daemon profile's extensions are shared by every session`;
	if (launch.processEnv && Object.keys(launch.processEnv).length > 0) return "per-child process environment is not available in a PI WEB session";
	if (launch.runtime.fanoutChild || launch.runtime.nestedRoute) return "nested subagent launches are not available for PI WEB hosted children";
	return undefined;
}

function webPolicyForLaunch(launch: ChildSessionLaunch, options: WebChildSessionFactoryOptions, asyncReport?: WebChildAsyncReport): WebChildPolicy {
	const replace = launch.systemPrompt !== undefined;
	return createWebChildPolicy({
		runId: launch.runtime.runId ?? "",
		agent: launch.runtime.agent ?? "subagent",
		childIndex: launch.runtime.childIndex ?? 0,
		cwd: path.resolve(launch.cwd),
		parentSessionFile: options.parentSessionFile,
		...(options.parentSessionId ? { parentSessionId: options.parentSessionId } : {}),
		...(launch.model ? { model: launch.model } : {}),
		...(launch.tools ? { tools: [...launch.tools] } : {}),
		...(launch.excludeTools?.length ? { excludeTools: [...launch.excludeTools] } : {}),
		systemPromptMode: replace ? "replace" : "append",
		agentPrompt: (replace ? launch.systemPrompt : launch.appendSystemPrompt) ?? "",
		noSkills: launch.noSkills,
		noContextFiles: launch.noContextFiles,
		runtime: serializeChildRuntimeConfig(launch.runtime),
		...(asyncReport ? { asyncReport } : {}),
	});
}

/** The run limit of a launch, counted until the companion accepts the task. */
interface LaunchGuard {
	/** The timeout message once the limit passed before the child accepted the task. */
	readonly message: string | undefined;
	/** Rejects with the timeout message when the limit passes; never settles after `clear()`. */
	readonly expired: Promise<never>;
	readonly signal: AbortSignal;
	/** Ends the wait for `work` at the limit without waiting for it. */
	race<T>(work: Promise<T>): Promise<T>;
	/** Throws once the limit passed by the clock, also while synchronous work has held its timer back. */
	check(): void;
	clear(): void;
}

function createLaunchGuard(report: WebChildReportInput): LaunchGuard {
	let message: string | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const controller = new AbortController();
	let expire!: (error: Error) => void;
	const expired = new Promise<never>((_resolve, reject) => { expire = reject; });
	expired.catch(() => undefined);
	let limit: { at: number; end: () => void } | undefined;
	if (report.timeoutMs !== undefined && report.deadlineAt !== undefined) {
		const text = `Subagent timed out after ${report.timeoutMs}ms.`;
		const end = (): void => {
			clearTimeout(timer);
			timer = undefined;
			message = text;
			const error = new Error(text);
			controller.abort(error);
			expire(error);
		};
		timer = setTimeout(end, Math.max(0, report.deadlineAt - Date.now()));
		timer.unref?.();
		limit = { at: report.deadlineAt, end };
	}
	return {
		get message() { return message; },
		expired,
		signal: controller.signal,
		race: (work) => Promise.race([work, expired]),
		check: () => {
			if (!controller.signal.aborted && limit && Date.now() >= limit.at) limit.end();
			controller.signal.throwIfAborted();
		},
		clear: () => {
			if (timer) clearTimeout(timer);
			timer = undefined;
		},
	};
}

function waitForCompanion(sessionId: string, digest: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
	const channel = webChildChannel(sessionId);
	return new Promise((resolve, reject) => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const check = (): boolean => {
			const state = channel.companion?.state;
			if (!state) return false;
			cleanup();
			if (state.kind === "failed") reject(new Error(`the child refused to start: ${state.reason}`));
			else if (state.digest !== digest) reject(new Error("the child restored a different policy"));
			else resolve();
			return true;
		};
		const onAbort = (): void => {
			cleanup();
			reject(signal?.reason);
		};
		const cleanup = (): void => {
			channel.stateListeners.delete(listener);
			signal?.removeEventListener("abort", onAbort);
			if (timer) clearTimeout(timer);
		};
		const listener = (): void => { check(); };
		channel.stateListeners.add(listener);
		if (check()) return;
		if (signal?.aborted) {
			onAbort();
			return;
		}
		signal?.addEventListener("abort", onAbort, { once: true });
		timer = setTimeout(() => {
			cleanup();
			reject(new Error("the pi-subagents companion did not confirm the child contract; install pi-subagents globally in the PI WEB daemon's agent profile"));
		}, timeoutMs);
		timer.unref?.();
	});
}

const INPUT_CANCELLATION_FAILED = "The input cancellation failed";

/** The child already took the task, so the late answer of PI WEB cannot change the outcome. */
function logLatePromptFailure(sessionId: string, error: unknown): void {
	console.error(`[pi-subagents] The answer of PI WEB to the task of child ${sessionId} failed after the child took it, the outcome stands (POST ${sessionRoute(sessionId, "prompt")}): ${error instanceof Error ? error.message : String(error)}`);
}

/** Deliver correlated input; PI WEB atomically queues if busy or starts if idle. */
export async function queueWebChildInput(daemon: PiWebDaemon, sessionId: string, cwd: string, text: string, streamingBehavior: "steer" | "followUp", signal?: AbortSignal, requestId?: string, returnOnClaim = false, revive?: WebChildPolicy): Promise<void> {
	if (signal?.aborted) throw new Error("The input was cancelled before it started.");
	const channel = webChildChannel(sessionId);
	// A locked child answers every input itself; the message would never reach
	// the model while the POST still succeeds.
	const companion = channel.companion?.state;
	if (companion?.kind === "failed") throw new Error(`The child session is locked: ${companion.reason}`);
	const id = requestId ?? randomUUID();
	// A resume carries the policy of its new launch, and only an idle child takes it.
	const pending = { id, text: webChildRequestText(id, text), cancelled: false, ...(revive ? { revive } : {}) };
	const withdraw = addWebChildPendingRequest(sessionId, pending);
	let listener!: (event: WebChildEvent) => void;
	let taken = false;
	const claimed = new Promise<void>((resolve, reject) => {
		listener = (event) => {
			if (event.type === "session_shutdown") {
				reject(new Error("The child session runtime closed before accepting the input."));
				return;
			}
			if (!Array.isArray(event.requestIds) || !event.requestIds.includes(id)) return;
			if (event.type === "pi_subagents_turn_claimed") {
				taken = true;
				resolve();
			}
			else if (event.type === "pi_subagents_turn_settled") reject(new Error(String(event.error ?? "the child refused the input")));
		};
	});
	claimed.catch(() => undefined);
	channel.listeners.add(listener);
	let rejectCancelled!: (error: Error) => void;
	const cancelled = new Promise<never>((_resolve, reject) => { rejectCancelled = reject; });
	cancelled.catch(() => undefined);
	let cancellation: Promise<never> | undefined;
	const onAbort = () => {
		cancellation ??= (async () => {
			if (cancelWebChildRequest(sessionId, id)) {
				throw new Error("The input was cancelled before acceptance.");
			}
			try {
				const response = await daemon.request("POST", sessionRoute(sessionId, "abort"), { cwd });
				if (response.status !== 200) throw new Error(piWebErrorText(response));
				channel.companion?.noteAbort(id);
			} catch (error) {
				throw new Error(`${INPUT_CANCELLATION_FAILED}: ${String(error)}`);
			}
			throw new Error("The input was cancelled.");
		})();
		cancellation.catch(rejectCancelled);
	};
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		if (signal?.aborted) throw new Error("The input was cancelled before it started.");
		const body = revive ? { cwd, text: pending.text, idleOnly: true } : { cwd, text: pending.text, streamingBehavior };
		const sending = postWebChildRequest(sessionId, id, () => daemon.request("POST", sessionRoute(sessionId, "prompt"), body).then((response) => {
			if (response.status === 409 && revive) throw new Error(webChildBusyText(sessionId));
			if (response.status !== 200) throw new Error(`PI WEB prompt failed: ${piWebErrorText(response)}`);
		}).catch((error: unknown) => {
			if (returnOnClaim && taken) logLatePromptFailure(sessionId, error);
			throw error;
		}));
		// A launch is done at the claim: the answer to its request is no longer needed.
		await Promise.race([sending, ...(returnOnClaim ? [claimed] : []), cancelled]);
		await Promise.race([claimed, cancelled]);
		if (cancellation) await cancellation;
	} catch (error) {
		if (cancellation) await cancellation;
		cancelWebChildRequest(sessionId, id);
		throw error;
	} finally {
		signal?.removeEventListener("abort", onAbort);
		channel.listeners.delete(listener);
		if (!pending.cancelled) withdraw();
	}
}

export function createWebChildSessionFactory(options: WebChildSessionFactoryOptions): WebChildSessionFactory {
	const { daemon } = options;
	const openTimeoutMs = options.timeouts?.openMs ?? OPEN_TIMEOUT_MS;
	const abortTimeoutMs = options.timeouts?.abortMs ?? ABORT_TIMEOUT_MS;
	const children = new Map<string, WebChildRecord>();
	/** The claims of this runtime that PI WEB has not spent on the end of a work period yet. */
	const openClaims = new Map<string, "awaiting" | "returned">();
	/** The child of each caller-owned launch by run id, from its record until the child took the task or the launch ended. */
	const callerOwnedSessions = new Map<string, string>();
	const writeClaim = (sessionId: string, state: "awaiting" | "returned" | "released"): void => {
		options.claim(sessionId, state);
		if (state === "released") openClaims.delete(sessionId);
		else openClaims.set(sessionId, state);
	};
	/** A failed record is logged; a release only counts for a claim that is still awaiting. */
	const recordClaim = (sessionId: string, state: "returned" | "released", from: "awaiting" | "returned" = "awaiting"): void => {
		if (state === "released" && openClaims.get(sessionId) !== from) return;
		try {
			writeClaim(sessionId, state);
		} catch (error) {
			console.error(`[pi-subagents] Could not record the ${state} claim of child ${sessionId}:`, error);
		}
	};

	const createChild = async (launch: ChildSessionLaunch, start: WebAsyncStart | WebAwaitedStart): Promise<WebChildSession> => {
		// One limit covers everything up to the companion's claim of the task; the companion bounds the run after it.
		const guard = createLaunchGuard(start.report);
		try {
			return await launchChild(launch, start, guard);
		} catch (error) {
			guard.clear();
			throw error;
		}
	};
	const launchChild = async (launch: ChildSessionLaunch, start: WebAsyncStart | WebAwaitedStart, guard: LaunchGuard): Promise<WebChildSession> => {
		const asyncStart = "task" in start ? start : undefined;
		const awaitedStart = asyncStart === undefined ? start : undefined;
		// A fork child takes its history before anything can wait, so a call that ends later finds it taken.
		const fork = launch.storage.kind === "file" ? webChildFork((launch.storage as { sessionFile: string }).sessionFile) : undefined;
		const launchError = webLaunchError(launch, options.parentCwd);
		if (launchError) throw new Error(`PI WEB hosting: ${launchError}.`);
		// A parent whose code launches before any answer of its model has no file yet: it is written out first.
		if (await guard.race(fileGoneAsync(options.parentSessionFile))) {
			guard.check();
			options.persistParent?.();
		}
		if (await guard.race(fileGoneAsync(options.parentSessionFile))) {
			throw new Error(`PI WEB hosting: the parent session file ${options.parentSessionFile} does not exist yet, so the child cannot be listed under it.`);
		}
		const runtime = await guard.race(daemon.runtime());
		const allocation = parseWebChildSessionFile((launch.storage as { sessionFile: string }).sessionFile);
		if (!allocation || path.dirname(allocation.sessionFile) !== path.dirname(options.parentSessionFile)) {
			throw new Error("PI WEB hosting: the child session file must be allocated next to the parent session file.");
		}
		const { sessionId, sessionFile } = allocation;
		const cwd = path.resolve(launch.cwd);
		// The request that carries the task is named in the policy, so the companion
		// recognizes it by id and not by what the ledger lacks after a restart.
		const launchRequestId = randomUUID();
		const asyncReport = createWebChildAsyncReport({ ...start.report, launchRequestId });
		// Waits out a failing file system here: nothing may wait between the checks below and the writes they allow,
		// or another launch or a stop slips in between.
		await guard.race(fileGoneAsync(sessionFile));
		const loaded = loadWebChildLedger(sessionId);
		if ("error" in loaded && !loaded.missing) {
			throw new Error(`PI WEB hosting: refusing to replace the child ledger: ${loaded.error}`);
		}
		const existing = "ledger" in loaded ? loaded.ledger : undefined;
		if (existing?.terminated) throw new Error(`PI WEB hosting: child ${sessionId} was stopped (${existing.terminated.reason}).`);
		// A launch in the session of an existing child (resume) runs under the contract the child restored;
		// only the run id and the report are the new launch's. The companion takes the new policy with the task.
		const createdFile = fileGone(sessionFile);
		let revived: WebChildPolicy | undefined;
		if (!createdFile) {
			if (!existing || existing.sessionFile !== sessionFile || existing.parentSessionFile !== options.parentSessionFile) {
				throw new Error(`PI WEB hosting: ${sessionFile} is not the session of a child of this parent.`);
			}
			try {
				const stored = readWebChildPolicy(existing);
				// The stored acceptance may keep the staged index, which the parent of a resume does not snapshot: the
				// baseline is taken here, before the launch, as a fresh launch takes it.
				const keepsIndex = (stored.asyncReport?.acceptance as { preserveStagedIndex?: unknown } | undefined)?.preserveStagedIndex === true;
				const report = keepsIndex && asyncReport.stagedIndexBaseline === undefined
					? createWebChildAsyncReport({ ...start.report, launchRequestId, stagedIndexBaseline: captureStagedIndexBaseline(cwd) })
					: asyncReport;
				revived = reviveWebChildPolicy(stored, { runId: launch.runtime.runId ?? "", runtime: serializeChildRuntimeConfig(launch.runtime), asyncReport: report });
			} catch (error) {
				throw new Error(`PI WEB hosting: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		const policy = revived ?? webPolicyForLaunch(launch, options, asyncReport);
		const label = webChildLabel(policy.agent, policy.runId);
		const name = launch.runtime.sessionName ?? policy.agent;
		// The checks above are synchronous and may outlast the limit: nothing of the launch is written past it.
		guard.check();
		if (asyncStart?.callerOwned) {
			if (!options.callerOwnedPending) throw new Error("PI WEB hosting: this parent cannot watch caller-owned runs.");
			// Each caller-owned resume records the child quiet again, so a record PI WEB never got – also one the parent's
			// session keeps in memory after its write failed – is made good by the next one. A spawned child is quiet from its session.
			const turnQuiet = revived !== undefined;
			if (turnQuiet && (!options.quiet || !options.callerOwnedForget)) throw new Error("PI WEB hosting: this parent cannot record a quiet child.");
			// The run is recorded before its task is sent: the companion records the runs it takes and their results by
			// run id, and a supervisor request of its first turn already goes to the calling code. From here on the child
			// stays the calling code's whatever becomes of the launch.
			options.callerOwnedPending(sessionId, policy.runId);
			if (turnQuiet) {
				// A resumed child turns quiet before the task is sent, as a spawned one does with the session, so no end of
				// its work wakes the parent, also after a reload of the parent. When it could not, the run is taken back and
				// the resume fails before its task; the next caller-owned resume tries again.
				try {
					options.quiet!(sessionId);
				} catch (error) {
					options.callerOwnedForget!(sessionId, policy.runId);
					throw error;
				}
			}
			callerOwnedSessions.set(policy.runId, sessionId);
		}
		// The earlier call that took the result of a resumed child gives its claim up first, as for a continuation; a
		// caller-owned resume that failed before its task leaves the child as it was, with that claim.
		if (revived) recordClaim(sessionId, "released", "returned");
		// The claim comes before PI WEB can know the child, so no work period of it is told to the parent as unclaimed.
		// A resumed child is known and may run a turn of the browser while it opens: it is claimed with its task.
		if (awaitedStart && !revived) writeClaim(sessionId, "awaiting");
		const setLedgerState = (state: WebChildLedgerState, error?: string): void => {
			try {
				updateWebChildLedger(sessionId, { state, ...(error ? { error } : {}) });
			} catch (ledgerError) {
				console.error("[pi-subagents] Failed to update the PI WEB child ledger:", ledgerError);
			}
		};
		const logCleanupFailure = (action: "stop" | "abort", error: unknown): void => {
			console.error(`[pi-subagents] Could not ${action} child ${sessionId} while cleaning up the launch (POST ${sessionRoute(sessionId, action)}): ${error instanceof Error ? error.message : String(error)}`);
		};
		const requestStop = (): Promise<void> => daemon.request("POST", sessionRoute(sessionId, "stop"), { cwd }).then((response) => {
			if (response.status < 200 || response.status >= 300) throw new Error(`PI WEB stop failed: ${piWebErrorText(response)}`);
		});
		/** A failed stop is logged. */
		const stopChild = (): Promise<void> => requestStop().catch((error) => { logCleanupFailure("stop", error); });
		/**
		 * The call waits for a cleanup before the claim of its task only up to the run limit; the cleanup then goes
		 * on by itself. Returns the reason the call ends with: the limit's if it passed, otherwise `message`.
		 */
		const endAfterCleanup = async (message: string, cleanup: Promise<void>): Promise<string> => {
			await guard.race(cleanup).catch(() => undefined);
			const reason = guard.message ?? message;
			if (awaitedStart && reason !== message) recordClaim(sessionId, "returned");
			return reason;
		};
		/** The text of the run limit stands as it is, so the caller recognizes it; any other failure is named as PI WEB hosting's. */
		const hostingError = (message: string): Error => new Error(message === guard.message ? message : `PI WEB hosting: ${message}`);
		const channel = webChildChannel(sessionId);
		let sessionRequested = false;
		let refused = false;
		let wroteFile = false;
		try {
			// The companion refuses a child without a ledger, so the ledger exists
			// before PI WEB can open the session. A resumed child keeps its ledger: its companion moves it
			// to the new launch when it accepts the task.
			if (!revived) writeWebChildLedger({
				schemaVersion: 1,
				sessionId,
				sessionFile,
				cwd,
				parentSessionFile: options.parentSessionFile,
				runId: policy.runId,
				agent: policy.agent,
				digest: policy.digest,
				mode: "async",
				state: "prepared",
				...(existing?.digest === policy.digest ? {
					toolBudgetUsed: existing.toolBudgetUsed,
					lastTurn: existing.lastTurn,
					launchResult: existing.launchResult,
					structuredOutput: existing.structuredOutput,
				} : {}),
				updatedAt: new Date().toISOString(),
			});
			if (createdFile) {
				prepareWebChildSessionFile({ allocation, parentSessionFile: options.parentSessionFile, cwd, name, policy, ...(fork ? { inherited: fork.entries } : {}) });
				wroteFile = true;
				// The child takes over the pruning recovery of its fork, private to its owner as the fork's was.
				if (fork?.recovery) replaceWholeFile("write the fork recovery", prunedForkRecoveryPath(sessionFile), fork.recovery, { ownerOnly: true });
				// PI WEB opens the ready file as a session of the daemon, so the child is
				// listed under its parent at once, as a tracked child.
				// The durable writes above may outlast the limit: no child is asked for past it.
				guard.check();
				const requested = daemon.request("POST", "/sessions", {
					cwd,
					sessionFile,
					tracked: true,
					label,
					...(asyncStart?.callerOwned ? { quiet: true } : {}),
				});
				sessionRequested = true;
				let accepted: Awaited<typeof requested>;
				try {
					accepted = await guard.race(requested);
				} catch (error) {
					// A request still in flight may be accepted after the limit; what it opens is stopped.
					if (guard.message !== undefined) {
						void requested.then((late) => {
							if (late.status === 200 || late.status === 201) requestStop().catch((stopError) => { logCleanupFailure("stop", stopError); });
						}, () => undefined);
					}
					throw error;
				}
				if (accepted.status !== 200 && accepted.status !== 201) {
					refused = accepted.status >= 400 && accepted.status < 500;
					throw new Error(`PI WEB could not accept the child session: ${piWebErrorText(accepted)}`);
				}
				const body = accepted.body as { id?: unknown; path?: unknown } | undefined;
				if (body?.id !== sessionId || body?.path !== sessionFile) {
					throw new Error(`PI WEB could not accept the child session: it answered with another id or file (${piWebErrorText(accepted)})`);
				}
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			setLedgerState("failed", message);
			releaseWebChildChannel(sessionId);
			// Only an explicit refusal proves PI WEB did not open the file. Without
			// one PI WEB may still be accepting it, with the link in the parent
			// already written, so the child is stopped rather than left tracked.
			// Before the request PI WEB never learned of the child either: nothing will wake the parent for it.
			let failure = message;
			if (!sessionRequested || refused) {
				// A file PI WEB never accepted goes, with the pruning recovery it took over; what stays is named in the error.
				if (refused || wroteFile) {
					// Not left to the cleanup timer: a retried launch writes a file of the same name.
					const leftovers: string[] = [];
					for (const file of [sessionFile, prunedForkRecoveryPath(sessionFile)]) {
						try {
							removeFile(file);
						} catch (removeError) {
							leftovers.push(removeError instanceof Error ? removeError.message : String(removeError));
						}
					}
					if (leftovers.length > 0) failure = `${message}; the file PI WEB did not accept stays: ${leftovers.join("; ")}`;
				}
				if (awaitedStart) recordClaim(sessionId, "released");
			} else {
				if (awaitedStart && message === guard.message) recordClaim(sessionId, "returned");
				throw hostingError(await endAfterCleanup(message, stopChild()));
			}
			throw hostingError(failure);
		}

		const listeners = new Set<(event: ChildSessionEvent) => void>();
		const messages: AgentMessage[] = [];
		let currentRun: {
			id: string;
			/** The request that carries the task of a child started with `startAwaited`. */
			launch: boolean;
			claimed: boolean;
			queued: boolean;
			started: boolean;
			reject: (error: Error) => void;
			settle: () => void;
			/** Called when the companion claims the request. */
			onClaim: () => void;
		} | undefined;
		let disposed = false;
		/** The guard of an asynchronous launch outlives the close of the parent until the task is claimed. */
		let asyncLaunching = asyncStart !== undefined;
		let stopped: string | undefined;
		let tombstoned = false;
		/** The wait for the launch request ended while the child works on: nothing may cancel its request. */
		let abandoned = false;
		let cancelledBeforeClaim = false;
		let launchPromptSent = false;
		let labelled = false;
		/** A resumed child is named after its new launch once it took the task, so a refused resume renames nothing. */
		const writeLabel = (): void => {
			if (!revived || labelled || !options.label) return;
			labelled = true;
			try {
				options.label(sessionId, label);
			} catch (error) {
				console.error(`[pi-subagents] Could not record the label of child ${sessionId}:`, error);
			}
		};
		const onEvent = (event: WebChildEvent): void => {
			const run = currentRun;
			if (event.type === "pi_subagents_turn_claimed") {
				const claimed = event as WebChildTurnClaimedEvent;
				if (claimed.requestIds.includes(launchRequestId)) {
					guard.clear();
					writeLabel();
					// The child took the task: the record of the caller-owned run no longer waits for the launch.
					const ownedRunId = launch.runtime.runId ?? "";
					if (callerOwnedSessions.get(ownedRunId) === sessionId) {
						callerOwnedSessions.delete(ownedRunId);
						options.callerOwnedLaunchEnded?.(sessionId, ownedRunId, false);
					}
				}
				if (run && claimed.requestIds.includes(run.id)) {
					run.claimed = true;
					run.queued = claimed.queued;
					run.onClaim();
				}
				return;
			}
			if (event.type === "pi_subagents_turn_settled") {
				const settled = event as WebChildTurnSettledEvent;
				if (!run || !settled.requestIds.includes(run.id)) return;
				if (settled.outcome === "failed") run.reject(new Error(`The child turn failed: ${settled.error ?? "unknown error"}`));
				else run.settle();
				return;
			}
			if (event.type === "session_shutdown") {
				channel.pending.splice(0);
				run?.reject(new Error(`The child session runtime closed (${String(event.reason ?? "shutdown")}).`));
				return;
			}
			const compaction = event.type === "compaction_start" || event.type === "compaction_end";
			// Only the turn that carries this adapter's request belongs to the run;
			// turns started from the browser before it are not observed.
			if (!compaction && (!run?.claimed || (Array.isArray(event.requestIds) && !event.requestIds.includes(run.id)))) return;
			if (event.type === "agent_start" && run) run.started = true;
			if (event.type === "message_end" && event.message) messages.push(event.message as AgentMessage);
			for (const listener of [...listeners]) listener(event as ChildSessionEvent);
		};
		channel.listeners.add(onEvent);
		const onState = (): void => {
			const state = channel.companion?.state;
			if (state?.kind === "failed" && currentRun) currentRun.reject(new Error(`The child session is locked: ${state.reason}`));
		};
		channel.stateListeners.add(onState);
		const release = (clearGuard = true): void => {
			if (clearGuard && !asyncLaunching) guard.clear();
			channel.listeners.delete(onEvent);
			channel.stateListeners.delete(onState);
			releaseWebChildChannel(sessionId);
		};
		const setState = setLedgerState;
		const failUnaccepted = async (message: string): Promise<string> => {
			if (revived) {
				// A resumed child stays as it is: it may work for the browser, and its ledger still names its earlier launch.
				const reason = await endAfterCleanup(message, Promise.resolve());
				if (awaitedStart && reason === message) recordClaim(sessionId, "released");
				return reason;
			}
			setState("failed", message);
			return endAfterCleanup(message, stopChild());
		};

		try {
			if (!createdFile) {
				const opened = await guard.race(daemon.request("GET", `${sessionRoute(sessionId, "status")}?cwd=${encodeURIComponent(cwd)}`));
				if (opened.status !== 200) throw new Error(`PI WEB could not open the child session: ${piWebErrorText(opened)}`);
			}
			// A resumed child opens with the policy its ledger names; it takes the new one with the task.
			await guard.race(waitForCompanion(sessionId, revived && existing ? existing.digest : policy.digest, openTimeoutMs, guard.signal));
		} catch (error) {
			release(false);
			const message = error instanceof Error ? error.message : String(error);
			if (awaitedStart && message === guard.message) recordClaim(sessionId, "returned");
			throw hostingError(await failUnaccepted(message));
		}

		const post = async (action: string, body: Record<string, unknown>, timeoutMs?: number): Promise<void> => {
			const response = await daemon.request("POST", sessionRoute(sessionId, action), { cwd, ...body }, timeoutMs);
			if (response.status === 409 && body.idleOnly === true) throw new Error(webChildBusyText(sessionId));
			if (response.status !== 200) throw new Error(`PI WEB ${action} failed: ${piWebErrorText(response)}`);
		};
		const childIsStreaming = (): boolean => {
			const companion = channel.companion;
			return companion ? !companion.isIdle() : false;
		};
		let sequence: Promise<void> = Promise.resolve();
		const CANCELLED_BEFORE_CLAIM = "The launch was cancelled before the child accepted its task.";
		const cancelBeforeClaim = (run: NonNullable<typeof currentRun>, reason = CANCELLED_BEFORE_CLAIM): void => {
			cancelledBeforeClaim = true;
			if (!cancelWebChildRequest(sessionId, run.id)) {
				void post("abort", {}, abortTimeoutMs).then(() => { channel.companion?.noteAbort(run.id); }, (error) => {
					if (reason === guard.message) logCleanupFailure("abort", error);
				});
			}
			run.reject(new Error(reason));
		};
		/** The call that waits for the launch request stops waiting: the child never started it, or works on. */
		const endWait = (reason: Error): void => {
			const run = currentRun;
			if (!run?.launch) return;
			if (run.claimed) {
				abandoned = true;
				run.reject(reason);
			} else cancelBeforeClaim(run);
		};
		const onWaitSignal = (): void => {
			endWait(new Error("The wait ended: the call that awaited the child was stopped; the child works on and its completion notice wakes the parent."));
		};
		const runPrompt = async (text: string): Promise<void> => {
			if (disposed) throw new Error("The parent released observation of this child request.");
			if (stopped) throw new Error(`The child session was stopped: ${stopped}`);
			const launch = awaitedStart !== undefined && !launchPromptSent;
			if (launch) {
				launchPromptSent = true;
				if (awaitedStart.signal?.aborted) {
					cancelledBeforeClaim = true;
					throw new Error(await failUnaccepted(CANCELLED_BEFORE_CLAIM));
				}
			}
			const id = launch ? launchRequestId : randomUUID();
			let onClaim!: () => void;
			const claimedByCompanion = new Promise<void>((resolve) => { onClaim = resolve; });
			const settled = new Promise<void>((resolve, reject) => {
				currentRun = { id, launch, claimed: false, queued: false, started: false, settle: resolve, reject, onClaim };
			});
			const run = currentRun as NonNullable<typeof currentRun>;
			let closed = false;
			settled.then(() => { closed = true; }, () => undefined);
			if (launch) {
				awaitedStart.signal?.addEventListener("abort", onWaitSignal, { once: true });
				void guard.expired.catch((error: Error) => {
					if (currentRun?.launch && !currentRun.claimed) cancelBeforeClaim(currentRun, error.message);
				});
			}
			// A stop or shutdown can reject the run while the prompt is still being
			// posted; the rejection is observed below, never left unhandled.
			settled.catch(() => undefined);
			// The request that carries the task of a resumed child moves the child to the policy of its launch.
			const pending = { id, text: webChildRequestText(id, text), cancelled: false, ...(launch && revived ? { revive: revived } : {}) };
			const withdraw = addWebChildPendingRequest(sessionId, pending);
			let unobserve: (() => void) | undefined;
			let failure: string | undefined;
			let finished = false;
			try {
				const sending = (async () => {
					const stopObserving = await daemon.observe(sessionId);
					if (finished) {
						stopObserving();
						return;
					}
					unobserve = stopObserving;
					// A Stop of the parent aborts a claimed child: a resumed one is claimed only now, right before its
					// idle-only prompt, so a turn of the browser that ran while it opened is left alone.
					if (launch && revived) writeClaim(sessionId, "awaiting");
					await postWebChildRequest(sessionId, id, () => post("prompt", launch && revived ? { text: pending.text, idleOnly: true } : { text: pending.text }).catch((error: unknown) => {
						if (launch && (run.claimed || closed)) logLatePromptFailure(sessionId, error);
						// A task that never reached the child leaves it open and idle: the launch is cancelled.
						else if (launch) cancelledBeforeClaim = true;
						throw error;
					}));
				})();
				// The claim, the run limit, a cancellation and a request that closed normally
				// end the wait for the daemon's answer to the request that carries the task.
				await (launch ? Promise.race([sending, claimedByCompanion, settled]) : sending);
				// HTTP acceptance and idle status do not identify a prompt's outcome.
				// Even input handlers before this companion may still be awaiting.
				await settled;
			} catch (error) {
				failure = error instanceof Error ? error.message : String(error);
				if (!abandoned) {
					cancelWebChildRequest(sessionId, id);
					// A resumed child that refused the task before taking it stays as it is, as for any failure before the claim.
					if (cancelledBeforeClaim || (launch && revived && !run.claimed)) {
						// The result of the limit reaches the call itself, so PI WEB must not wake the parent for the stop.
						if (failure === guard.message) recordClaim(sessionId, "returned");
						const reason = await failUnaccepted(failure);
						if (reason !== failure) throw new Error(reason);
					}
					else setState(stopped ? "stopped" : childIsStreaming() ? "running" : "failed", failure);
				}
				throw error;
			} finally {
				finished = true;
				if (launch) {
					guard.clear();
					awaitedStart.signal?.removeEventListener("abort", onWaitSignal);
				}
				if (!abandoned) channel.companion?.releaseRequest(id, failure ? "failed" : "aborted", failure);
				// A delayed cancelled input owns its token until consumed or runtime shutdown.
				if (!pending.cancelled) withdraw();
				unobserve?.();
				currentRun = undefined;
			}
		};
		let asyncUnobserve: (() => void) | undefined;
		const forget = (): void => {
			if (children.get(sessionId) === record) children.delete(sessionId);
		};
		const queueWhileStreaming = async (text: string, streamingBehavior: "steer" | "followUp"): Promise<void> => {
			if (stopped) throw new Error(`The child session was stopped: ${stopped}`);
			if (!childIsStreaming()) throw new Error("The child is not running a turn; there is nothing to steer.");
			await queueWebChildInput(daemon, sessionId, cwd, text, streamingBehavior);
		};

		const session: WebChildSession = {
			cwd,
			subscribe(listener) {
				listeners.add(listener);
				return () => { listeners.delete(listener); };
			},
			prompt(text) {
				// The adapter serializes its own sends; a second idle prompt racing the
				// first would drop the agent system prompt override in Pi.
				const next = sequence.then(() => runPrompt(text));
				sequence = next.catch(() => undefined);
				return next;
			},
			steer: (text) => queueWhileStreaming(text, "steer"),
			followUp: (text) => queueWhileStreaming(text, "followUp"),
			async abort() {
				const run = currentRun;
				if (run && cancelWebChildRequest(sessionId, run.id)) {
					if (run.launch) {
						cancelledBeforeClaim = true;
						run.reject(new Error(CANCELLED_BEFORE_CLAIM));
					} else run.settle();
					return;
				}
				try {
					await post("abort", {}, abortTimeoutMs);
					channel.companion?.noteAbort(run?.id);
					// The companion reports the aborted turn of the launch request itself.
					if (!run?.launch) run?.settle();
				} catch (error) {
					const failure = new Error(`The child cancellation failed: ${error instanceof Error ? error.message : String(error)}`);
					// Persist even after the wait of the call ended and released observation.
					try { updateWebChildLedger(sessionId, { error: failure.message }); }
					catch (ledgerError) { console.error("[pi-subagents] Could not record cancellation failure:", failure, ledgerError); }
					run?.reject(failure);
					throw failure;
				}
			},
			async stop(reason) {
				stopped ??= reason;
				// Lock the live child before anything else: the browser can prompt it
				// while the stop is recorded and the runtime closes.
				channel.companion?.terminate(stopped);
				let unrecorded: string | undefined;
				if (!tombstoned) {
					try {
						recordWebChildTombstone(sessionId, stopped);
						tombstoned = true;
					} catch (error) {
						unrecorded = error instanceof Error ? error.message : String(error);
					}
				}
				await post("abort", {}, abortTimeoutMs).catch(() => undefined);
				try {
					await post("stop", {});
				} catch (error) {
					if (unrecorded === undefined) throw error;
					throw new Error(`${error instanceof Error ? error.message : String(error)}; besides, ${unrecorded}; stop it again once PI WEB answers and its state file is writable.`);
				}
				currentRun?.reject(new Error(`The child session was stopped: ${stopped}`));
				publishWebCompanionState(sessionId, undefined);
				if (unrecorded !== undefined) throw new Error(`The child runtime was stopped, but ${unrecorded}; stop it again once its state file is writable.`);
			},
			async dispose() {
				if (disposed) return;
				disposed = true;
				forget();
				if (currentRun && !abandoned && !(currentRun.launch && currentRun.claimed)) cancelWebChildRequest(sessionId, currentRun.id);
				currentRun?.reject(new Error("The parent released observation of this child request."));
				release();
			},
			detach(reason) {
				if (disposed) return;
				if (reason) endWait(reason);
				disposed = true;
				forget();
				asyncUnobserve?.();
				asyncUnobserve = undefined;
				listeners.clear();
				currentRun = undefined;
				release();
			},
			...(awaitedStart ? {
				awaited: {
					launchResult: () => {
						const loaded = loadWebChildLedger(sessionId);
						const result = "ledger" in loaded ? loaded.ledger.launchResult : undefined;
						return result?.requestId === launchRequestId ? result : undefined;
					},
					returned: () => { recordClaim(sessionId, "returned"); },
					released: () => { recordClaim(sessionId, "released"); },
				},
			} : {}),
			hasQueuedMessages: () => channel.companion?.hasPendingMessages() === true,
			get messages() { return messages; },
			get sessionFile() { return sessionFile; },
			get sessionId() { return sessionId; },
			get modelId() { return policy.model?.replace(/:(off|minimal|low|medium|high|xhigh|max)$/, ""); },
		};
		const record: WebChildRecord = { sessionId, sessionFile, cwd, runId: policy.runId, agent: policy.agent, session };
		children.set(sessionId, record);
		options.onChild?.(record);
		if (asyncStart) {
			const signal = asyncStart.signal ? AbortSignal.any([asyncStart.signal, guard.signal]) : guard.signal;
			try {
				const observing = daemon.observe(sessionId);
				try {
					asyncUnobserve = await guard.race(observing);
				} catch (error) {
					void observing.then((stopObserving) => { stopObserving(); }, () => undefined);
					throw error;
				}
				// The request is the child's own from here: only its claim is awaited and
				// nothing releases it, so detaching cannot cancel the accepted work.
				const queued = queueWebChildInput(daemon, sessionId, cwd, asyncStart.task, "followUp", signal, launchRequestId, true, revived);
				// Past the limit the input loses the race, but its cancellation goes on and may fail.
				queued.catch((error: unknown) => {
					if (guard.message !== undefined && error instanceof Error && error.message.startsWith(INPUT_CANCELLATION_FAILED)) logCleanupFailure("abort", error);
				});
				await guard.race(queued);
			} catch (error) {
				const message = guard.message ?? (error instanceof Error ? error.message : String(error));
				session.detach();
				throw hostingError(await failUnaccepted(message));
			}
			asyncLaunching = false;
			guard.clear();
			session.detach();
		}
		if (awaitedStart?.signal?.aborted) {
			session.detach();
			throw hostingError(await failUnaccepted(CANCELLED_BEFORE_CLAIM));
		}
		return session;
	};

	return {
		children,
		create: () => { throw new Error("PI WEB children start through startAsync or startAwaited."); },
		startAwaited: (launch, start) => createChild(launch, start),
		async startAsync(launch, start) {
			const runId = launch.runtime.runId ?? "";
			let session: Awaited<ReturnType<typeof createChild>>;
			try {
				session = await createChild(launch, start);
			} catch (error) {
				// A launch that fails before the child took the task cancelled or never sent it: the child never runs it. A
				// closing parent does not cancel the launch, which goes on and ends here, so its record ends too.
				const childSessionId = callerOwnedSessions.get(runId);
				if (childSessionId) options.callerOwnedLaunchEnded?.(childSessionId, runId, true);
				throw error;
			} finally {
				callerOwnedSessions.delete(runId);
			}
			const policyAgent = launch.runtime.agent ?? "subagent";
			return {
				sessionId: session.sessionId,
				sessionFile: session.sessionFile ?? "",
				cwd: session.cwd,
				runId: launch.runtime.runId ?? "",
				agent: policyAgent,
				...(session.modelId ? { model: session.modelId } : {}),
			};
		},
		releaseReturnedClaim: (childSessionId) => { recordClaim(childSessionId, "released", "returned"); },
		async dispose() {
			// The parent closed or reloads: stop observing every child without cancelling
			// its work; a call that waits for a child ends, and the child's completion notice
			// wakes the parent. A reload keeps the runtime that wrote the claim open, so
			// the claim of every call that stops waiting is released here, not left behind.
			const reason = new Error("The parent session closed while waiting for the child; the child works on and its completion notice wakes the parent.");
			for (const record of [...children.values()]) {
				recordClaim(record.sessionId, "released");
				record.session.detach(reason);
			}
		},
	};
}
