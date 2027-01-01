/**
 * Child-side companion of a PI WEB hosted child.
 *
 * Ambient in every session of the daemon profile and inert unless the session
 * file carries a pi-subagents policy entry. On every open it restores the
 * agent contract before the model can run: model and thinking, the child
 * hooks, the exact tool set with a `tool_call` guard, and the agent system
 * prompt rendered from the options Pi itself used. Anything it cannot restore
 * exactly locks the session (fail-closed): input is answered with an
 * explanation, tools are blocked and an unprepared run is aborted. A run that
 * lost the agent prompt to a concurrent prompt (Pi resets the override when
 * the losing prompt fails and reports a premature `agent_settled`) is aborted
 * as well, and so is a run whose prompt a later extension replaced. It
 * forwards its events to the parent adapter through the process registry,
 * claims the prompts senders registered there and records the outcome of the
 * turns that carried them in the child ledger, together with the tool calls
 * counted against the agent's tool budget, which a later open continues.
 */
import { randomUUID } from "node:crypto";
import type { Message } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as piCodingAgent from "@earendil-works/pi-coding-agent";
import { remainingSteeringRecoveryLimits } from "../runs/background/steering.ts";
import { createChildHooks } from "../runs/shared/child-hooks.ts";
import { acceptanceFailureMessage, evaluateAcceptance, stripAcceptanceReport } from "../runs/shared/acceptance.ts";
import { captureSingleOutputSnapshot, extractChildWrittenOutput, hasSingleOutputChangedSinceSnapshot, resolveSingleOutput, resolveSingleOutputClaimPath, type SingleOutputSnapshot } from "../runs/shared/single-output.ts";
import { MISSING_STRUCTURED_ACCEPTANCE_REPORT_ERROR, MISSING_STRUCTURED_OUTPUT_CALL_ERROR } from "../runs/shared/structured-output.ts";
import { effectiveToolTimeoutMs, formatToolTimeoutMessage, toolTimeoutCallKey } from "../runs/shared/tool-timeout.ts";
import { setSupervisorRequestObserver } from "../intercom/native-supervisor-channel.ts";
import { acceptChildWatchdogEvent } from "../watchdog/child-status.ts";
import { FileFailure, filePass, isDamagedFile } from "../shared/durable-files.ts";
import { getFinalOutput } from "../shared/utils.ts";
import type { AcceptanceLedger, ResolvedAcceptanceConfig, ResolvedToolBudget } from "../shared/types.ts";
import { detectPiWebDaemon, PI_WEB_SUPPORTED_PI_VERSION, piWebErrorText, type PiWebDaemon } from "./daemon.ts";
import { applyWebChildLaunchIdentity, deserializeChildRuntimeConfig, findWebChildPolicyEntry, hasWebChildLedger, loadWebChildLedger, readWebSessionHeader, updateWebChildLedger, verifyWebChildPolicy, webChildContractDigest, WEB_CHILD_POLICY_TYPE, type WebChildLedger, type WebChildPolicy, type WebChildRequestResult } from "./policy.ts";
import { callerOwnedRunTakenBy, recordCallerOwnedTaken, recordCallerOwnedTurnResult } from "./caller-completions.ts";
import { createWebChildActivityTracker, readWebChildActivity, webChildActivityTracker, type WebChildActivityTracker } from "./activity.ts";
import { renderWebChildSystemPrompt } from "./prompt.ts";
import type { BuildSystemPromptOptions } from "./system-prompt.ts";
import {
	claimWebChildPendingRequest,
	nextCompanionGeneration,
	publishWebChildEvent,
	publishWebCompanionState,
	webChildBusyText,
	webChildChannel,
	webChildInputText,
	type WebChildEvent,
	type WebChildTurnOutcome,
	type WebCompanionHandle,
} from "./registry.ts";

/**
 * Tools of the orchestrator and of PI WEB delegation. A child never gets them,
 * not even through an explicit `tools` list; `contact_supervisor` and
 * `structured_output` are the child's own tools and stay.
 */
const WEB_CHILD_WITHHELD_TOOLS: ReadonlySet<string> = new Set([
	"subagent", "bg_wait", "subagent_supervisor",
	"spawn_session", "spawn_subsession", "list_subsessions", "check_subsession", "read_subsession", "yield_to_subsessions",
]);
/** Recheck of a request that waits for a compaction, in case the session goes idle without an event this companion sees. */
const SETTLE_RECHECK_MS = 1000;
const STRUCTURED_REPORT_MAX_CHARS = 1000;
/** How long a turn aborted for a timeout may keep running before its request is closed anyway. */
const HARD_FINISH_MS = 4000;
const DEADLINE_CHECKPOINT_MIN_LEAD_MS = 1000;
const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const FORWARDED_EVENTS = [
	"agent_start", "agent_end", "agent_settled", "turn_start", "turn_end",
	"message_start", "message_update", "message_end",
	"tool_execution_start", "tool_execution_update", "tool_execution_end",
] as const;

/** `provider/id[:thinking]` as the agent config names the model. */
export function parseWebChildModel(model: string): { provider: string; id: string; thinking?: string } {
	const slash = model.indexOf("/");
	if (slash <= 0 || slash === model.length - 1) throw new Error(`Model '${model}' is not a provider/id reference.`);
	const provider = model.slice(0, slash);
	let id = model.slice(slash + 1);
	const colon = id.lastIndexOf(":");
	if (colon > 0 && THINKING_LEVELS.has(id.slice(colon + 1))) {
		const thinking = id.slice(colon + 1);
		id = id.slice(0, colon);
		return { provider, id, thinking };
	}
	return { provider, id };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// A session whose files cannot be read is not a child by that alone: a failing ledger directory would lock every ordinary
// session of the daemon. The failure is logged; other errors come from a stale context.
function hasChildHeader(ctx: Pick<ExtensionContext, "sessionManager">): boolean {
	try {
		const file: unknown = ctx.sessionManager.getSessionFile();
		return typeof file === "string" && readWebSessionHeader(file)?.piSubagentsChild === true;
	} catch { return false; }
}

function hasChildLedger(ctx: Pick<ExtensionContext, "sessionManager">): boolean {
	try { return hasWebChildLedger(ctx.sessionManager.getSessionId()); } catch { return false; }
}

function hasChildPolicyEntry(ctx: Pick<ExtensionContext, "sessionManager">): boolean {
	try { return findWebChildPolicyEntry(ctx.sessionManager.getEntries()) !== undefined; } catch { return false; }
}

/** True when the session carries a pi-subagents child identity. */
export function isWebChildSession(ctx: Pick<ExtensionContext, "sessionManager">): boolean {
	// A pass: every tool call asks several times, so a file that keeps failing waits and is logged once.
	return filePass(() => hasChildPolicyEntry(ctx) || hasChildLedger(ctx) || hasChildHeader(ctx));
}

interface CompanionClaim {
	id: string;
	/** Joined a running turn as steering or follow-up instead of starting one. */
	queued: boolean;
	started: boolean;
	/** Observed in Pi's queue, not merely admitted by the input chain. */
	inPiQueue?: boolean;
	removedFromPiQueue?: boolean;
	observationInterrupted?: boolean;
	/** In-process abort evidence observed after this input was accepted. */
	turnAbortObserved?: boolean;
}

interface CompanionRun {
	sessionId: string;
	generation: number;
	policy?: WebChildPolicy;
	/** The runtime config the hooks of this open read their launch from; a resume moves it to the new launch. */
	hooksConfig?: Record<string, unknown>;
	failure?: string;
	ready?: boolean;
	allowed: Set<string>;
	/** The current run started from before_agent_start with the agent prompt. */
	armed: boolean;
	/** The system prompt the companion returned for the current run. */
	renderedPrompt?: string;
	/** The last agent system prompt returned, kept between turns so a turn that skips before_agent_start can be checked against it. */
	agentPrompt?: string;
	/** The agent prompt of the before_agent_start that precedes the next agent_start. */
	pendingTurn?: { prompt: string };
	/** An agent_start was seen without the run reaching idle. */
	runOpen: boolean;
	claims: CompanionClaim[];
	abortNoted: boolean;
	abortRequests: Set<string>;
	/** Fresh input capabilities, never the externally quoted request ids. */
	acceptedInputs: Map<string, string>;
	turnId?: string;
	/** Requests whose turn ended well and wait to see whether a compaction continues it. */
	deferred?: { claims: CompanionClaim[]; outcome: WebChildTurnOutcome; compactionSeen: boolean };
	/** A compaction began while requests of the running turn were started. */
	requestCompactionSeen: boolean;
	settleCheckScheduled: boolean;
	settleRecheckTimer?: ReturnType<typeof setTimeout>;
	/**
	 * Work of the current request: when it began, its tool calls, the
	 * output file as the child left it and the leaf of the session branch before the
	 * request (`null` for an empty branch, absent when it could not be read). Every
	 * source of the request's result is taken from what follows that leaf.
	 */
	asyncStats?: { startedAt: number; toolCalls: number; outputSnapshot?: SingleOutputSnapshot; boundary?: string | null };
	/** The leaf of the session branch when the last run began. */
	runBoundary?: string | null;
	/** The report the last run wrote before it settled, so a later outcome of that run can restate it. */
	runReport?: { outcome: WebChildTurnOutcome; reason?: string; compose: (judged: { outcome: WebChildTurnOutcome; reason?: string }) => string };
	/** The result of the request that carries the task as computed by its latest report; the last report overrides the earlier. */
	launchDraft?: Omit<WebChildRequestResult, "outcome" | "error">;
	/** The tool calls in flight that have a time limit. */
	toolTimeouts: Map<string, { toolName: string; timer: ReturnType<typeof setTimeout> }>;
	toolTimeoutSequence: number;
	/** Closes the requests of a turn that ignores its abort after a timeout. */
	hardFinishTimer?: ReturnType<typeof setTimeout>;
	/** The run timeout of the launch request, armed while that request is open. */
	asyncTimeout?: ReturnType<typeof setTimeout>;
	/** Asks the child for a handoff before the run timeout of the launch request. */
	checkpointTimer?: ReturnType<typeof setTimeout>;
	/** Whether the run timeout of the launch request was armed in this run of the companion. */
	asyncTimeoutArmed?: boolean;
	/** Set when the run timeout closed the launch request: no turn may continue it until a new input starts one through before_agent_start. */
	launchTimedOut?: string;
	forcedAbort?: string;
	lastStopReason?: string;
	lastErrorMessage?: string;
	ctx: ExtensionContext;
	unobserveQueue?: () => void;
	unobserveAbort?: () => void;
	queueDisconnected?: boolean;
}

function acceptedRequestId(current: CompanionRun, text: string): string | undefined {
	const ids = new Set([...text.matchAll(/<!-- pi-subagents-request:([a-zA-Z0-9-]+) -->/g)]
		.map((match) => current.acceptedInputs.get(match[1]!)).filter((id) => id !== undefined));
	return ids.size === 1 ? [...ids][0] : undefined;
}

function leafOf(ctx: Pick<ExtensionContext, "sessionManager">): string | null | undefined {
	try { return ctx.sessionManager.getLeafId(); } catch { return undefined; }
}

/** The outcome a run settles with, as `agent_settled` will judge it. */
function judgeRun(current: CompanionRun, closed?: { reason: string }): { outcome: WebChildTurnOutcome; reason?: string } {
	if (closed !== undefined) return { outcome: "failed", reason: closed.reason };
	if (current.forcedAbort !== undefined) return { outcome: "failed", reason: current.forcedAbort };
	if (current.abortNoted) return { outcome: "aborted" };
	if (current.lastStopReason === "error") return { outcome: "failed", reason: current.lastErrorMessage ?? "the model request failed" };
	return { outcome: "completed" };
}

function lockedText(reason: string): string {
	return `pi-subagents: this child session is locked and will not run: ${reason}`;
}

export function registerWebChildCompanion(pi: ExtensionAPI): void {
	let run: CompanionRun | undefined;
	// The daemon hosts every session of the profile: an error nobody awaits must not end it.
	const logFailure = (what: string, error: unknown): void => {
		console.error(`[pi-subagents] ${what}:`, error);
	};
	const on = pi.on as unknown as (event: string, handler: (event: Record<string, unknown>, ctx: ExtensionContext) => unknown) => void;

	const publish = (current: CompanionRun): void => {
		const handle: WebCompanionHandle = {
			generation: current.generation,
			...(current.policy ? { runId: current.policy.runId } : {}),
			state: current.failure !== undefined || !current.policy ? { kind: "failed", reason: current.failure ?? "no policy" } : { kind: "ready", digest: current.policy.digest },
			isIdle: () => {
				try { return current.ctx.isIdle(); } catch { return true; }
			},
			hasPendingMessages: () => {
				try { return current.ctx.hasPendingMessages(); } catch { return false; }
			},
			terminate: (reason) => fail(current, `terminated: ${reason}`),
			currentRequestIds: () => [...new Set([
				...current.claims.map((claim) => claim.id),
				...(current.deferred?.claims.map((claim) => claim.id) ?? []),
				...webChildChannel(current.sessionId).pending.map((request) => request.id),
			])],
			noteAbort: (requestId) => {
				// A running turn owns its abort even after its sender releases a claim.
				if (current.runOpen && (requestId === undefined || current.claims.some((claim) => claim.id === requestId && claim.started))) current.abortNoted = true;
				else for (const claim of current.claims) {
					if (requestId === undefined || claim.id === requestId) current.abortRequests.add(claim.id);
				}
			},
			cancelRequest: (requestId) => {
				const claim = current.claims.find((item) => item.id === requestId);
				if (claim?.started && current.runOpen) return false;
				if (current.deferred?.claims.some((item) => item.id === requestId)) return false;
				current.abortRequests.add(requestId);
				if (claim?.queued) {
					current.claims = current.claims.filter((item) => item !== claim);
					settleClaims(current, [claim], "aborted");
				}
				return true;
			},
			releaseRequest: (requestId, outcome, error) => {
				const claims = current.claims.filter((claim) => claim.id === requestId);
				// A running turn, including a failed HTTP abort, owns its actual outcome.
				if (claims.some((claim) => claim.started) && current.runOpen) return;
				current.claims = current.claims.filter((claim) => claim.id !== requestId);
				const waiting = current.deferred?.claims.filter((claim) => claim.id === requestId) ?? [];
				if (current.deferred && waiting.length > 0) {
					current.deferred.claims = current.deferred.claims.filter((claim) => claim.id !== requestId);
					if (current.deferred.claims.length === 0) clearDeferred(current);
				}
				claims.push(...waiting);
				if (claims.length > 0) current.abortRequests.add(requestId);
				if (outcome && claims.length > 0) settleClaims(current, claims, outcome, error);
			},
		};
		publishWebCompanionState(current.sessionId, handle);
	};
	const fail = (current: CompanionRun, reason: string): void => {
		if (current.failure !== undefined) return;
		current.failure = reason;
		current.armed = false;
		current.agentPrompt = undefined;
		current.pendingTurn = undefined;
		if (run === current) publish(current);
	};
	const checkLedger = (current: CompanionRun): boolean => {
		if (current.failure !== undefined) return false;
		const loaded = loadWebChildLedger(current.sessionId);
		if ("error" in loaded) fail(current, loaded.error);
		else if (loaded.ledger.terminated) fail(current, `terminated: ${loaded.ledger.terminated.reason}`);
		else if (loaded.ledger.digest !== current.policy?.digest) {
			fail(current, "the child ledger belongs to a different policy");
		}
		return current.failure === undefined;
	};
	/** Failed file operations are logged where they fail, once until they change. */
	const logActivityFailure = (what: string, error: unknown): void => {
		if (!(error instanceof FileFailure)) logFailure(what, error);
	};
	const activity = (sessionId: string): WebChildActivityTracker => webChildActivityTracker(sessionId, () => createWebChildActivityTracker({
		read: (id) => {
			try {
				return readWebChildActivity(id);
			} catch (error) {
				// A failed read is retried; a damaged file, which is logged, keeps nothing to continue.
				if (!isDamagedFile(error)) throw error;
				return undefined;
			}
		},
		onReadError: (error) => logActivityFailure("could not read the recorded activity of the child", error),
		onWriteError: (error) => logActivityFailure("could not record the activity of the child", error),
	}));
	const forward = (event: WebChildEvent): void => {
		if (!run) return;
		if (run.policy) activity(run.sessionId).observe(run.sessionId, run.policy.runId, event);
		publishWebChildEvent(run.sessionId, event);
	};
	/**
	 * Writes the ledger; a ledger that is gone or cannot be written locks the
	 * child, because it can no longer prove there was no terminal stop.
	 * Returns the lock reason when the update was not recorded.
	 */
	const recordLedger = (current: CompanionRun, update: Partial<Omit<WebChildLedger, "schemaVersion" | "sessionId">>): string | undefined => {
		try {
			return updateWebChildLedger(current.sessionId, update) ? undefined : loseLedger(current, "the ledger is missing");
		} catch (error) {
			return loseLedger(current, error instanceof Error ? error.message : String(error));
		}
	};
	const loseLedger = (current: CompanionRun, problem: string): string => {
		const reason = `the pi-subagents ledger of this child cannot be updated: ${problem}`;
		fail(current, reason);
		if (current.runOpen) abortRun(current, current.ctx, reason);
		return reason;
	};
	function disarmAsyncTimeout(current: CompanionRun): void {
		if (current.asyncTimeout !== undefined) clearTimeout(current.asyncTimeout);
		current.asyncTimeout = undefined;
		if (current.checkpointTimer !== undefined) clearTimeout(current.checkpointTimer);
		current.checkpointTimer = undefined;
	}
	function clearHardFinish(current: CompanionRun): void {
		if (current.hardFinishTimer !== undefined) clearTimeout(current.hardFinishTimer);
		current.hardFinishTimer = undefined;
	}
	function removeToolTimeout(current: CompanionRun, key: string): void {
		const active = current.toolTimeouts.get(key);
		if (!active) return;
		clearTimeout(active.timer);
		current.toolTimeouts.delete(key);
	}
	function clearToolTimeout(current: CompanionRun, event: Record<string, unknown>): void {
		const id = typeof event.toolCallId === "string" && event.toolCallId.length > 0 ? `id:${event.toolCallId}` : undefined;
		if (id !== undefined) {
			removeToolTimeout(current, id);
			return;
		}
		const key = [...current.toolTimeouts].find(([, active]) => active.toolName === event.toolName)?.[0];
		if (key !== undefined) removeToolTimeout(current, key);
	}
	function clearAllToolTimeouts(current: CompanionRun): void {
		for (const key of [...current.toolTimeouts.keys()]) removeToolTimeout(current, key);
	}
	function disarmRunTimers(current: CompanionRun): void {
		disarmAsyncTimeout(current);
		clearHardFinish(current);
		clearAllToolTimeouts(current);
	}
	const settleClaims = (current: CompanionRun, claims: CompanionClaim[], outcomeAsked: WebChildTurnOutcome, errorAsked?: string): void => {
		if (claims.length === 0) return;
		const requestIds = claims.map((claim) => claim.id);
		let outcome = outcomeAsked;
		let error = errorAsked;
		// The result of the request that carries the task is frozen once, with the outcome
		// the request closes with; an output or structured output failure fails it.
		const launchId = current.policy?.asyncReport?.launchRequestId;
		let launchResult: WebChildRequestResult | undefined;
		const recorded = launchId !== undefined && requestIds.includes(launchId) ? loadWebChildLedger(current.sessionId) : undefined;
		// Without a readable ledger nobody knows whether the result is frozen already: the ledger takes none then, and
		// the record of a caller-owned run keeps its first one.
		const unreadable = recorded && "error" in recorded && !recorded.missing ? recorded.error : undefined;
		if (launchId !== undefined && recorded && !("ledger" in recorded && recorded.ledger.launchResult?.requestId === launchId)) {
			const draft = current.launchDraft?.requestId === launchId ? current.launchDraft : { requestId: launchId };
			const computed = outcome === "completed" ? draft.structuredOutputError ?? (draft.outputFatal === true ? draft.outputSaveError : undefined) : undefined;
			if (computed !== undefined) {
				outcome = "failed";
				error = computed;
			}
			launchResult = { ...draft, outcome, ...(error ? { error } : {}) };
		}
		// A caller-owned run keeps its own result, written before the ledger can move on to a later run.
		let resultProblem: string | undefined;
		const ownRunId = current.policy?.runId;
		if (launchResult && ownRunId) {
			try {
				recordCallerOwnedTurnResult(current.sessionId, ownRunId, launchResult);
			} catch (resultError) {
				resultProblem = `the result of caller-owned run ${ownRunId} could not be recorded: ${resultError instanceof Error ? resultError.message : String(resultError)}`;
				logFailure(resultProblem, resultError);
			}
		}
		const ledgerProblem = unreadable !== undefined ? loseLedger(current, unreadable) : recordLedger(current, {
			state: current.runOpen && claims.every((claim) => !claim.started)
				? "running" : outcome === "completed" ? "settled" : outcome,
			...(error ? { error } : {}),
			lastTurn: { requestIds, outcome, at: new Date().toISOString(), ...(error ? { error } : {}) },
			...(launchResult ? { launchResult } : {}),
		});
		const problem = ledgerProblem ?? resultProblem;
		// An outcome nobody can read back after a reconnect is reported as a failure.
		const reported = problem === undefined ? { outcome, error } : { outcome: "failed" as const, error: problem };
		publishWebChildEvent(current.sessionId, { type: "pi_subagents_turn_settled", requestIds, outcome: reported.outcome, ...(reported.error ? { error: reported.error } : {}) });
		if (!current.claims.some((claim) => claim.started) && !current.deferred) {
			current.asyncStats = undefined;
			disarmAsyncTimeout(current);
			clearHardFinish(current);
		} else if (claims.some((claim) => claim.id === current.policy?.asyncReport?.launchRequestId)) {
			// A turn that follows the launch request must not meet its deadline.
			disarmAsyncTimeout(current);
		}
	};
	function clearDeferred(current: CompanionRun): void {
		current.deferred = undefined;
		if (current.settleRecheckTimer !== undefined) clearTimeout(current.settleRecheckTimer);
		current.settleRecheckTimer = undefined;
	}
	/** The request's turn is final: report its outcome, nothing continues it. */
	const closeDeferred = (current: CompanionRun): void => {
		const deferred = current.deferred;
		if (!deferred) return;
		clearDeferred(current);
		settleClaims(current, deferred.claims, deferred.outcome);
	};
	/**
	 * A request whose turn ended well is final once the session is idle. A
	 * compaction in progress, or a turn that already started, keeps it waiting
	 * for the event that decides; the recheck only guards against a missed one.
	 */
	const settleCheck = (current: CompanionRun): void => {
		if (!current.deferred || run !== current) return;
		let idle = true;
		try { idle = current.ctx.isIdle(); } catch { /* the session is gone: nothing continues the request */ }
		if (idle) {
			closeDeferred(current);
			return;
		}
		if (current.settleRecheckTimer !== undefined) return;
		const timer = setTimeout(() => {
			current.settleRecheckTimer = undefined;
			try { settleCheck(current); } catch (error) { logFailure("the recheck of a request that waits for a compaction failed", error); }
		}, SETTLE_RECHECK_MS);
		timer.unref?.();
		current.settleRecheckTimer = timer;
	};
	// Idle is judged one macrotask after the event: right after `ctx.compact()`
	// the session still reports idle, the compaction takes it only afterwards.
	const scheduleSettleCheck = (current: CompanionRun): void => {
		if (current.settleCheckScheduled) return;
		current.settleCheckScheduled = true;
		setImmediate(() => {
			current.settleCheckScheduled = false;
			try { settleCheck(current); } catch (error) { logFailure("the check of a request that waits for a compaction failed", error); }
		});
	};
	const observeQueue = (current: CompanionRun, event: Record<string, unknown>): void => {
		if (run !== current) return;
		if (event.type === "pi_subagents_observation_interrupted") {
			current.queueDisconnected = true;
			for (const claim of current.claims) claim.observationInterrupted = true;
			return;
		}
		if (event.type !== "status.update") return;
		const status = event.status as { queuedMessages?: { text?: unknown }[]; isStreaming?: boolean; isCompacting?: boolean } | undefined;
		if (!Array.isArray(status?.queuedMessages)) return;
		current.queueDisconnected = false;
		const queued = new Set(status.queuedMessages.flatMap((message) => {
			const id = typeof message.text === "string" ? acceptedRequestId(current, message.text) : undefined;
			return id ? [id] : [];
		}));
		for (const claim of current.claims) {
			if (claim.started) continue;
			if (queued.has(claim.id)) {
				claim.inPiQueue = true;
				claim.removedFromPiQueue = false;
				claim.observationInterrupted = false;
			}
			else if (claim.inPiQueue) claim.removedFromPiQueue = true;
		}
		// Queue removal precedes user message_start in Pi. Wait for the idle
		// witness before classifying a removal as discard rather than delivery.
		if (status.isStreaming !== false || status.isCompacting === true
			|| !current.ctx.isIdle()) return;
		const uncertain = current.claims.filter((claim) => !claim.started
			&& !queued.has(claim.id) && claim.observationInterrupted
			&& !claim.turnAbortObserved);
		const dropped = current.claims.filter((claim) => !claim.started
			&& !queued.has(claim.id)
			&& (claim.removedFromPiQueue || (claim.observationInterrupted
				&& claim.turnAbortObserved)) && !uncertain.includes(claim));
		current.claims = current.claims.filter((claim) => !dropped.includes(claim)
			&& !uncertain.includes(claim));
		for (const claim of [...dropped, ...uncertain]) current.abortRequests.add(claim.id);
		settleClaims(current, dropped, "aborted");
		settleClaims(current, uncertain, "failed",
			"Delivery unconfirmed: queue observation was interrupted.");
	};
	/** A request that waits for a reply opens a closed parent, so its model can answer. */
	const observeSupervisorRequests = (current: CompanionRun, daemon: PiWebDaemon): void => {
		const policy = current.policy;
		if (!policy?.parentSessionId) return;
		const route = `/sessions/${encodeURIComponent(policy.parentSessionId)}/status?cwd=${encodeURIComponent(policy.cwd)}`;
		setSupervisorRequestObserver(() => {
			void daemon.request("GET", route).then((response) => {
				if (response.status !== 200) console.error(`[pi-subagents] PI WEB could not open the parent session of child ${current.sessionId}: ${piWebErrorText(response)}`);
			}, (error: unknown) => {
				console.error(`[pi-subagents] PI WEB could not open the parent session of child ${current.sessionId}:`, error);
			});
		});
	};
	const abortRun = (current: CompanionRun, ctx: ExtensionContext, reason: string): void => {
		current.armed = false;
		current.forcedAbort ??= reason;
		try { ctx.abort(); } catch { /* the session is already gone */ }
	};
	/**
	 * A resume starts a new launch in this session: only an idle child takes it, under the contract it restored,
	 * with the run id, report and limits of the new launch. The policy entry goes first, so a reopen after a failed
	 * ledger write still finds the policy its ledger names. Returns why the child refused the launch.
	 */
	const reviveLaunch = (current: CompanionRun, next: WebChildPolicy, ctx: ExtensionContext): string | undefined => {
		let idle = false;
		try { idle = ctx.isIdle() && !ctx.hasPendingMessages(); } catch { /* the session is gone */ }
		if (!idle || current.runOpen || current.claims.length > 0 || current.deferred !== undefined) return webChildBusyText(current.sessionId);
		const previous = current.policy;
		const verified = verifyWebChildPolicy(next);
		if ("error" in verified) return `the policy of the resumed launch is invalid: ${verified.error}`;
		if (!previous || webChildContractDigest(verified.policy) !== webChildContractDigest(previous)) return "the resumed launch does not carry the contract this child restored";
		const loaded = loadWebChildLedger(current.sessionId);
		if (!("ledger" in loaded)) return loaded.error;
		try {
			pi.appendEntry(WEB_CHILD_POLICY_TYPE, verified.policy);
		} catch (error) {
			return `the policy of the resumed launch could not be recorded: ${error instanceof Error ? error.message : String(error)}`;
		}
		const runIds = [...(loaded.ledger.runIds ?? []), loaded.ledger.runId].filter((id, index, all) => id !== verified.policy.runId && all.indexOf(id) === index);
		const problem = recordLedger(current, { digest: verified.policy.digest, runId: verified.policy.runId, runIds, state: "running", error: undefined, launchResult: undefined, structuredOutput: undefined, watchdog: undefined });
		if (problem !== undefined) return problem;
		disarmAsyncTimeout(current);
		current.policy = verified.policy;
		// The hooks were built from the policy this session opened with: they move to the new launch with it.
		if (current.hooksConfig) applyWebChildLaunchIdentity(current.hooksConfig, verified.policy);
		current.asyncTimeoutArmed = false;
		current.launchTimedOut = undefined;
		current.launchDraft = undefined;
		publish(current);
		return undefined;
	};

	const restore = async (current: CompanionRun, data: unknown): Promise<void> => {
		if (String((piCodingAgent as { VERSION?: unknown }).VERSION) !== PI_WEB_SUPPORTED_PI_VERSION) {
			throw new Error(`the child runs Pi ${String((piCodingAgent as { VERSION?: unknown }).VERSION)}, the policy requires Pi ${PI_WEB_SUPPORTED_PI_VERSION}`);
		}
		current.agentPrompt = undefined;
		const verified = verifyWebChildPolicy(data);
		if ("error" in verified) throw new Error(verified.error);
		const policy = verified.policy;
		current.policy = policy;
		// The ledger carries the terminal stop, so a child whose ledger is gone
		// or unreadable cannot prove it was not stopped and does not run.
		const loaded = loadWebChildLedger(current.sessionId);
		if ("error" in loaded) throw new Error(loaded.error);
		const ledger = loaded.ledger;
		if (ledger.terminated) throw new Error(`terminated: ${ledger.terminated.reason}`);
		if (ledger.digest !== policy.digest) throw new Error("the child ledger belongs to a different policy");
		if (policy.model) {
			const reference = parseWebChildModel(policy.model);
			const model = current.ctx.modelRegistry.find(reference.provider, reference.id);
			if (!model) throw new Error(`model ${reference.provider}/${reference.id} is not available in this PI WEB profile`);
			if (!(await pi.setModel(model))) throw new Error(`model ${reference.provider}/${reference.id} has no configured auth in this PI WEB profile`);
			if (reference.thinking) pi.setThinkingLevel(reference.thinking as Parameters<ExtensionAPI["setThinkingLevel"]>[0]);
		}
		// The upstream tool budget counts calls per hook registration, so every open
		// would start it from zero; an open continues the count of the ledger and
		// gets what is left, as upstream gives a resumed run.
		const budget = (policy.runtime.config as { toolBudget?: ResolvedToolBudget }).toolBudget;
		const budgetUsed = ledger.toolBudgetUsed ?? 0;
		const restored = deserializeChildRuntimeConfig(policy.runtime, {
			structuredOutput: (value, acceptanceReport) => { recordLedger(current, { structuredOutput: { value, acceptanceReport, at: new Date().toISOString() } }); },
			watchdogStatus: (event) => { recordLedger(current, { watchdog: { event, at: new Date().toISOString() } }); },
		});
		let toolBudget = budget;
		if (budget && budgetUsed > 0) {
			try {
				toolBudget = remainingSteeringRecoveryLimits({ initialToolBudget: budget }, { toolCount: budgetUsed }).toolBudget;
			} catch {
				throw new Error(`the agent's tool budget is used up (${budgetUsed} of ${budget.hard} tool calls)`);
			}
		}
		const hooksConfig = { ...restored, toolBudget };
		current.hooksConfig = hooksConfig as unknown as Record<string, unknown>;
		for (const hook of createChildHooks(hooksConfig)) hook.factory(pi);
		// The trusted child hooks may prepend their own boundary instructions.
		// Seal their final prompt, then detect rewrites by later ambient extensions.
		on("before_agent_start", (event) => {
			if (run !== current || !current.armed || current.failure !== undefined) return;
			current.renderedPrompt = String(event.systemPrompt);
			current.agentPrompt = current.renderedPrompt;
			if (current.pendingTurn) current.pendingTurn.prompt = current.renderedPrompt;
		});
		if (budget) {
			let used = budgetUsed;
			// Registered after the hooks, so it sees the calls the budget counted and
			// let through; calls the budget blocks only come after its hard limit,
			// where the next open is refused anyway.
			on("tool_call", () => {
				if (run !== current || current.failure !== undefined) return undefined;
				used += 1;
				const problem = recordLedger(current, { toolBudgetUsed: used });
				return problem === undefined ? undefined : { block: true, reason: lockedText(problem) };
			});
		}
		// Pi 0.85.1 iterates this extension's live handler array with for-of.
		// Appending after the hooks runs this gate after their session_start handlers.
		on("session_start", () => {
			if (run !== current || current.failure !== undefined) return;
			try {
				const all = pi.getAllTools().map((tool) => tool.name);
				const excluded = new Set(policy.excludeTools ?? []);
				// Without a list the child gets every tool of the profile; the orchestrator's own tools never reach it.
				const requested = policy.tools?.filter((name) => !WEB_CHILD_WITHHELD_TOOLS.has(name));
				const missing = (requested ?? []).filter((name) => !excluded.has(name) && !all.includes(name));
				if (missing.length > 0) {
					throw new Error(`the agent requires tools this PI WEB profile does not provide: ${missing.join(", ")}`);
				}
				const selected = requested
					? requested.filter((name) => all.includes(name))
					: all.filter((name) => !WEB_CHILD_WITHHELD_TOOLS.has(name));
				current.allowed = new Set(selected.filter((name) => !excluded.has(name)));
				try {
					pi.setActiveTools([...current.allowed]);
				} catch (error) {
					throw new Error(`could not apply the tool set: ${error instanceof Error ? error.message : String(error)}`);
				}
				current.ready = checkLedger(current);
			} catch (error) {
				current.failure = error instanceof Error ? error.message : String(error);
			}
			publish(current);
		});
	};

	on("session_start", async (_event, ctx) => {
		run?.unobserveAbort?.();
		if (run) disarmRunTimers(run);
		run = undefined;
		let sessionId: string;
		try { sessionId = ctx.sessionManager.getSessionId(); } catch { return; }
		if (!isWebChildSession(ctx)) return;
		const current: CompanionRun = { sessionId, generation: nextCompanionGeneration(), allowed: new Set(), armed: false, runOpen: false, claims: [], abortNoted: false, abortRequests: new Set(), acceptedInputs: new Map(), requestCompactionSeen: false, settleCheckScheduled: false, toolTimeouts: new Map(), toolTimeoutSequence: 0, ctx };
		run = current;
		// Before the ledger: a child that stays locked, even by a ledger it cannot read, keeps
		// no tool of its old runtime open either.
		activity(sessionId).start(sessionId);
		try {
			const loaded = loadWebChildLedger(sessionId);
			if ("error" in loaded) throw new Error(loaded.error);
			let data: unknown;
			try { data = findWebChildPolicyEntry(ctx.sessionManager.getEntries(), loaded.ledger.digest); }
			catch { /* a child ledger still requires a policy when the entries are damaged */ }
			if (data === undefined) throw new Error("the child session has a ledger but its policy entry is missing or damaged");
			await restore(current, data);
			const daemon = detectPiWebDaemon();
			if (daemon) {
				current.unobserveQueue = await daemon.observe(sessionId, (event) => observeQueue(current, event), current.policy!.cwd);
				observeSupervisorRequests(current, daemon);
			}
		} catch (error) {
			current.failure = error instanceof Error ? error.message : String(error);
			publish(current);
		}
	});

	on("session_shutdown", (event) => {
		const current = run;
		if (!current) return;
		// Shutdown handlers may yield while PI WEB still holds this runtime.
		// Keep its guards installed until the runtime really disappears: an input
		// already routed here must not mistake a closing child for a parent.
		fail(current, `the child session runtime closed (${String(event.reason ?? "shutdown")})`);
		forward({ type: "session_shutdown", reason: event.reason });
		const waiting = current.deferred?.claims ?? [];
		clearDeferred(current);
		disarmRunTimers(current);
		settleClaims(current, [...current.claims.splice(0), ...waiting], "failed", current.failure);
		setSupervisorRequestObserver(undefined);
		current.unobserveQueue?.();
		current.unobserveAbort?.();
		current.abortRequests.clear();
		current.acceptedInputs.clear();
		webChildChannel(current.sessionId).pending.splice(0);
		publishWebCompanionState(current.sessionId, undefined, current.generation);
	});

	on("input", (event, ctx) => {
		const current = run;
		if (!current) return undefined;
		const input: WebChildEvent = { type: "input", text: event.text, source: event.source, streamingBehavior: event.streamingBehavior };
		forward(input);
		const request = typeof event.text === "string" ? claimWebChildPendingRequest(current.sessionId, event.text) : undefined;
		if (!checkLedger(current) || !current.ready) {
			const reason = current.failure ?? "the child contract is still being restored";
			if (request) settleClaims(current, [{ id: request.id, queued: false, started: false }], "failed", lockedText(reason));
			try { ctx.ui.notify(lockedText(reason), "error"); } catch { /* the notification is advisory */ }
			return { action: "handled" };
		}
		if (request?.cancelled) {
			current.abortRequests.delete(request.id);
			settleClaims(current, [{ id: request.id, queued: false, started: false }], "aborted");
			try { ctx.ui.notify("pi-subagents: cancelled input was discarded before its turn.", "info"); } catch { /* advisory */ }
			return { action: "handled" };
		}
		if (request?.revive) {
			const refusal = reviveLaunch(current, request.revive, ctx);
			if (refusal !== undefined) {
				// The ledger keeps the outcome of the child's own work: only the sender learns of the refusal.
				publishWebChildEvent(current.sessionId, { type: "pi_subagents_turn_settled", requestIds: [request.id], outcome: "failed", error: refusal });
				try { ctx.ui.notify(`pi-subagents: ${refusal}`, "info"); } catch { /* advisory */ }
				return { action: "handled" };
			}
			// The input opens the new run: its activity starts here, not with the first event Pi sends after it.
			if (current.policy) activity(current.sessionId).observe(current.sessionId, current.policy.runId, input);
		}
		if (request) {
			// This is an admission hint, not evidence of delivery to that turn.
			const queued = event.streamingBehavior !== undefined;
			let problem = recordLedger(current, { state: "running" });
			// The parent learns from this record, not from its own launch, that the child took a caller-owned run.
			const ownRunId = current.policy?.runId;
			try {
				const taken = problem === undefined ? callerOwnedRunTakenBy(current.policy, request.id, current.sessionId) : undefined;
				if (taken) recordCallerOwnedTaken(current.sessionId, taken);
			} catch (error) {
				problem = `caller-owned run ${ownRunId} could not be recorded as taken: ${error instanceof Error ? error.message : String(error)}`;
			}
			if (problem !== undefined) {
				publishWebChildEvent(current.sessionId, { type: "pi_subagents_turn_settled", requestIds: [request.id], outcome: "failed", error: problem });
				try { ctx.ui.notify(lockedText(problem), "error"); } catch { /* the notification is advisory */ }
				return { action: "handled" };
			}
			current.claims.push({ id: request.id, queued, started: false,
				observationInterrupted: current.queueDisconnected });
			publishWebChildEvent(current.sessionId, { type: "pi_subagents_turn_claimed", requestIds: [request.id], queued });
			if (current.policy?.asyncReport !== undefined) armAsyncTimeout(current, current.policy.asyncReport);
		}
		// Exchange the accepted envelope for a fresh capability. Quoted request ids
		// and capabilities from persisted inputs confer no ownership on this input.
		const capability = request ? randomUUID() : undefined;
		if (request && capability) current.acceptedInputs.set(capability, request.id);
		const text = String(event.text).replace(
			/<!-- pi-subagents-request:([a-zA-Z0-9-]+) -->/g,
			(_token, id: string) => id === request?.id
				? `<!-- pi-subagents-request:${capability} -->` : "",
		);
		return text === event.text ? undefined : { action: "transform", text };
	});

	on("before_agent_start", (event) => {
		const current = run;
		if (!current?.policy || !checkLedger(current) || !current.ready) return undefined;
		try {
			const text = String(event.prompt);
			const token = acceptedRequestId(current, text);
			if (token !== undefined && current.abortRequests.has(token)) {
				try { current.ctx.ui.notify("pi-subagents: cancelled input was discarded before its turn.", "info"); } catch { /* advisory */ }
			}
			// The same prompt for every turn keeps the provider's prompt cache valid;
			// the turn is tied to its request by `pendingTurn`, not by a marker in it.
			const systemPrompt = renderWebChildSystemPrompt(current.policy, event.systemPromptOptions as unknown as BuildSystemPromptOptions, String(event.systemPrompt));
			current.agentPrompt = systemPrompt;
			current.pendingTurn = { prompt: systemPrompt };
			current.launchTimedOut = undefined;
			current.armed = true;
			current.renderedPrompt = systemPrompt;
			return { systemPrompt };
		} catch (error) {
			fail(current, error instanceof Error ? error.message : String(error));
			try { current.ctx.ui.notify(lockedText(current.failure!), "error"); } catch { /* advisory */ }
			return undefined;
		}
	});

	pi.on("context", (event) => {
		if (!run) return undefined;
		return { messages: event.messages.filter((message) => {
			if (message.role !== "user") return true;
			const text = typeof message.content === "string" ? message.content
				: message.content.filter((part) => part.type === "text").map((part) => part.text).join("");
			const id = acceptedRequestId(run!, text);
			if (!id || !run!.abortRequests.has(id)) return true;
			try { run!.ctx.ui.notify("pi-subagents: cancelled input was discarded before its turn.", "info"); } catch { /* advisory */ }
			return false;
		}).map((message) => message.role === "user"
			? { ...message, content: typeof message.content === "string"
				? webChildInputText(message.content)
				: message.content.map((part) => part.type === "text"
					? { ...part, text: webChildInputText(part.text) } : part) }
			: message) };
	});

	on("tool_call", (event) => {
		const current = run;
		if (!current) return undefined;
		const toolName = String(event.toolName);
		if (current.failure !== undefined) return { block: true, reason: lockedText(current.failure) };
		if (!current.armed) return { block: true, reason: "pi-subagents: this turn did not start with the agent system prompt; tools are blocked." };
		if (!current.allowed.has(toolName)) return { block: true, reason: `pi-subagents: tool '${toolName}' is not allowed for this agent.` };
		return undefined;
	});

	for (const name of FORWARDED_EVENTS) {
		on(name, (event, ctx) => {
			const current = run;
			if (!current) return;
			if (name === "agent_settled" && current.runOpen && ctx.signal !== undefined) {
				// A settle while a run is still open comes from a concurrent prompt
				// that lost the race: Pi has just dropped the agent prompt of the
				// open run, so that run must not reach another model request.
				const reason = "another prompt reached the child at the same moment; the turn was aborted because it lost the agent system prompt";
				abortRun(current, ctx, reason);
				const affected = current.claims.filter((claim) => claim.started || !claim.queued);
				current.claims = current.claims.filter((claim) => !affected.includes(claim));
				settleClaims(current, affected, "failed", reason);
				forward({ type: "pi_subagents_premature_settle" });
				return;
			}
			if (name === "agent_start") {
				current.runBoundary = leafOf(ctx);
				current.runReport = undefined;
				if (current.pendingTurn !== undefined) {
					// The turn of the request accepted by before_agent_start.
					const turn = current.pendingTurn;
					current.pendingTurn = undefined;
					closeDeferred(current);
					current.turnId = undefined;
					current.renderedPrompt = turn.prompt;
				} else if (!current.armed) {
					// A turn Pi started without before_agent_start (a triggered message,
					// a continuation after compaction) runs under the prompt of the last
					// turn: Pi of the `pi` recipe (p003 or newer) holds it in every request
					// of the turn, upstream Pi 0.85.1 only in the first one.
					const prompt = current.agentPrompt;
					const intact = current.launchTimedOut === undefined && current.failure === undefined && checkLedger(current) && prompt !== undefined
						&& String(ctx.getSystemPrompt()).startsWith(prompt);
					if (intact) {
						current.armed = true;
						current.renderedPrompt = prompt;
						current.turnId = undefined;
					}
					const deferred = current.deferred;
					if (deferred?.compactionSeen === true && intact) {
						// The compaction that followed the request's turn started this one.
						clearDeferred(current);
						for (const claim of deferred.claims) claim.started = true;
						current.claims.push(...deferred.claims);
					} else {
						closeDeferred(current);
					}
				}
				current.runOpen = true;
				current.abortNoted = current.turnId !== undefined && current.abortRequests.has(current.turnId);
				current.unobserveAbort?.();
				const signal = ctx.signal;
				if (signal) {
					// Pi exposes the run signal before agent_start. Unlike assistant
					// stopReason, it also witnesses abort during terminating tools.
					const observed = () => {
						current.abortNoted = true;
						for (const claim of current.claims) {
							if (!claim.started) claim.turnAbortObserved = true;
						}
					};
					signal.addEventListener("abort", observed, { once: true });
					current.unobserveAbort = () => signal.removeEventListener("abort", observed);
					if (signal.aborted) observed();
				}
				if (current.abortNoted) {
					current.armed = false;
					try { ctx.abort(); } catch { /* runtime already closed */ }
				}
				for (const claim of current.claims) if (claim.id === current.turnId) claim.started = true;
				ensureAsyncStats(current);
				if (!current.abortNoted && (!checkLedger(current) || !current.armed || current.renderedPrompt === undefined)) {
					// A run that bypassed before_agent_start with an agent prompt that is
					// not intact (an extension's triggered message after the companion
					// was reopened, a retry after a lost override) never gets it.
					abortRun(current, ctx, current.failure !== undefined ? lockedText(current.failure) : current.launchTimedOut ?? "this turn did not start with the agent system prompt");
				} else if (!current.abortNoted && current.renderedPrompt !== undefined && !String(ctx.getSystemPrompt()).startsWith(current.renderedPrompt)) {
					// Extensions after this one may still rewrite the prompt in their own
					// before_agent_start; appending keeps the contract, anything else does not.
					abortRun(current, ctx, "another extension replaced the agent system prompt of this turn");
				}
			}
			if (name === "message_start" || name === "message_end") {
				const message = event.message as { role?: string; content?: unknown } | undefined;
				if (message?.role === "user") {
					const text = typeof message.content === "string" ? message.content
						: Array.isArray(message.content) ? message.content.filter((part) => part.type === "text").map((part) => part.text).join("") : "";
					const requestId = acceptedRequestId(current, text);
					for (const claim of current.claims) if (claim.id === requestId) claim.started = true;
					ensureAsyncStats(current);
					// Without a marker in the prompt the turn learns its request from the
					// user message that carries the accepted capability, before the model runs.
					if (name === "message_start" && requestId !== undefined && current.turnId === undefined) {
						current.turnId = requestId;
						if (current.abortRequests.has(requestId)) {
							current.abortNoted = true;
							current.armed = false;
							try { ctx.abort(); } catch { /* runtime already closed */ }
						}
					}
				}
			}
			if (name === "tool_execution_start" && current.asyncStats) current.asyncStats.toolCalls += 1;
			if (name === "tool_execution_start") armToolTimeout(current, event);
			if (name === "tool_execution_end") clearToolTimeout(current, event);
			if (name === "agent_end") clearAllToolTimeouts(current);
			const requestIds = current.claims.filter((claim) => claim.started).map((claim) => claim.id);
			forward({ ...event, type: name, requestIds });
			if (name === "message_end") {
				const message = (event as { message?: { role?: unknown; stopReason?: unknown; errorMessage?: unknown } }).message;
				if (message?.role === "assistant") {
					current.lastStopReason = typeof message.stopReason === "string" ? message.stopReason : undefined;
					current.lastErrorMessage = typeof message.errorMessage === "string" ? message.errorMessage : undefined;
				}
			}
			if (name === "agent_settled") {
				// Real settlement has no active run signal. agent_end handlers still
				// own an abortable run, including inputs queued by other hooks.
				current.runOpen = false;
				current.armed = false;
				current.renderedPrompt = undefined;
				// The report the run wrote at agent_end names the outcome and reason known then; an abort
				// or the run timeout that landed since decides the outcome the ledger records.
				const written = current.runReport;
				current.runReport = undefined;
				const judgedNow = judgeRun(current);
				if (written !== undefined && judgedNow.outcome !== "completed" && (written.outcome !== judgedNow.outcome || written.reason !== judgedNow.reason)) {
					try {
						pi.appendEntry("pi-web.subsession.report", { version: 1, text: written.compose(judgedNow) });
					} catch (error) {
						logFailure("could not restate the report of a request", error);
					}
				}
				const claims = current.claims.filter((claim) => claim.started);
				current.claims = current.claims.filter((claim) => !claims.includes(claim));
				const carried = claims;
				if (current.forcedAbort !== undefined) settleClaims(current, carried, "failed", current.forcedAbort);
				else if (current.abortNoted) settleClaims(current, carried, "aborted");
				else if (current.lastStopReason === "error") settleClaims(current, carried, "failed", current.lastErrorMessage ?? "the model request failed");
				else if (carried.length > 0) {
					// A compaction may continue the request in a turn of its own: its
					// outcome is final only once the session is idle.
					const waiting = current.deferred;
					current.deferred = {
						claims: [...(waiting?.claims ?? []), ...carried],
						outcome: "completed",
						compactionSeen: current.requestCompactionSeen || waiting?.compactionSeen === true,
					};
					scheduleSettleCheck(current);
				}
				current.requestCompactionSeen = false;
				// A browser-owned turn may outlive the last cancelled queued claim.
				// Once it settles, that claim's ledger must not remain running.
				if (carried.length === 0 && current.claims.length === 0) {
					const loaded = loadWebChildLedger(current.sessionId);
					if ("ledger" in loaded && loaded.ledger.state === "running" && loaded.ledger.lastTurn) {
						const outcome = loaded.ledger.lastTurn.outcome;
						recordLedger(current, { state: outcome === "completed" ? "settled" : outcome });
					}
				}
				current.unobserveAbort?.();
				current.unobserveAbort = undefined;
				current.abortNoted = false;
				if (current.turnId && carried.some((claim) => claim.id === current.turnId)) current.abortRequests.delete(current.turnId);
				for (const [token, id] of current.acceptedInputs) {
					if (!current.abortRequests.has(id) && (id === current.turnId || carried.some((claim) => claim.id === id))) {
						current.acceptedInputs.delete(token);
					}
				}
				current.turnId = undefined;
				current.forcedAbort = undefined;
				current.lastStopReason = undefined;
				current.lastErrorMessage = undefined;
			}
		});
	}

	const ensureAsyncStats = (current: CompanionRun): void => {
		const report = current.policy?.asyncReport;
		if (!report || !current.claims.some((claim) => claim.started)) return;
		if (current.asyncStats === undefined) {
			current.asyncStats = { startedAt: Date.now(), toolCalls: 0, outputSnapshot: captureSingleOutputSnapshot(report.outputPath), boundary: leafOf(current.ctx) };
		}
		armAsyncTimeout(current, report);
	};
	/**
	 * The run timeout of a launch bounds the request that carries its task, as
	 * upstream bounds a background run; later requests (steer, follow-up) are not
	 * limited. That request is known by the id the policy names, never by what the
	 * ledger lacks.
	 */
	const armAsyncTimeout = (current: CompanionRun, report: NonNullable<WebChildPolicy["asyncReport"]>): void => {
		if (report.timeoutMs === undefined || report.deadlineAt === undefined || report.launchRequestId === undefined) return;
		if (current.asyncTimeoutArmed === true) return;
		// Armed once the child accepted the task, started or not: a request that never reaches
		// a turn (no model, an input handled elsewhere) must not keep a waiting call forever.
		if (!current.claims.some((claim) => claim.id === report.launchRequestId)) return;
		current.asyncTimeoutArmed = true;
		const launchRequestId = report.launchRequestId;
		const message = `Subagent timed out after ${report.timeoutMs}ms.`;
		const expire = (): void => {
			current.asyncTimeout = undefined;
			if (run !== current || current.failure !== undefined) return;
			current.launchTimedOut = message;
			if (current.runOpen) {
				abortRun(current, current.ctx, message);
				armHardFinish(current, message);
				return;
			}
			const unstarted = current.claims.filter((claim) => claim.id === launchRequestId && !claim.started);
			if (unstarted.length > 0) {
				current.claims = current.claims.filter((claim) => !unstarted.includes(claim));
				current.abortRequests.add(launchRequestId);
				settleClaims(current, unstarted, "failed", message);
			}
			const deferred = current.deferred;
			if (!deferred) return;
			clearDeferred(current);
			// The request is closed whether or not its report could be written.
			void (async () => {
				try {
					await writeAsyncReport(current, current.ctx, { reason: message, launch: deferred.claims.some((claim) => claim.id === launchRequestId) });
				} catch (error) {
					logFailure("could not write the report of a request that timed out", error);
				}
				try {
					settleClaims(current, deferred.claims, "failed", message);
				} catch (error) {
					logFailure("could not close a request that timed out", error);
				}
			})();
		};
		const remaining = report.deadlineAt - Date.now();
		if (remaining <= 0) {
			try { expire(); } catch (error) { logFailure("the run timeout of a request failed", error); }
			return;
		}
		const checkpointMs = report.checkpointBeforeDeadlineMs;
		if (checkpointMs !== undefined && remaining - checkpointMs >= DEADLINE_CHECKPOINT_MIN_LEAD_MS) {
			const checkpoint = setTimeout(() => {
				current.checkpointTimer = undefined;
				try {
					if (run !== current || current.failure !== undefined || current.launchTimedOut !== undefined) return;
					if (!current.claims.some((claim) => claim.started && claim.id === launchRequestId)) return;
					let idle = true;
					try { idle = current.ctx.isIdle(); } catch { /* the session is gone */ }
					if (idle) return;
					const seconds = Math.round(Math.max(0, (report.deadlineAt ?? 0) - Date.now()) / 1000);
					pi.sendUserMessage(`Deadline checkpoint from the runner: this run is killed in about ${seconds} seconds. Finish the current tool call only, then stop and reply with a handoff: changed files, build/test state, remaining work, and commit/PR state. Do not start new work.`, { deliverAs: "steer" });
				} catch (error) {
					logFailure("could not send the deadline checkpoint", error);
				}
			}, remaining - checkpointMs);
			checkpoint.unref?.();
			current.checkpointTimer = checkpoint;
		}
		const timer = setTimeout(() => {
			try { expire(); } catch (error) { logFailure("the run timeout of a request failed", error); }
		}, remaining);
		timer.unref?.();
		current.asyncTimeout = timer;
	};
	/**
	 * A turn aborted for a timeout that does not end within the grace period (a
	 * tool ignores the abort) closes its requests anyway, as upstream stops waiting
	 * for such a child. Pi still streams, so the work period of the child ends with
	 * the turn, and the late `agent_settled` closes nothing a second time.
	 */
	const armHardFinish = (current: CompanionRun, reason: string): void => {
		if (current.hardFinishTimer !== undefined) return;
		const timer = setTimeout(() => {
			current.hardFinishTimer = undefined;
			void hardFinish(current, reason).catch((error: unknown) => { logFailure("could not close a request that ignored its abort", error); });
		}, HARD_FINISH_MS);
		timer.unref?.();
		current.hardFinishTimer = timer;
	};
	const hardFinish = async (current: CompanionRun, reason: string): Promise<void> => {
		if (run !== current) return;
		const claims = current.claims.filter((claim) => claim.started);
		if (claims.length === 0) return;
		current.claims = current.claims.filter((claim) => !claims.includes(claim));
		const launchRequestId = current.policy?.asyncReport?.launchRequestId;
		try {
			await writeAsyncReport(current, current.ctx, { reason, launch: launchRequestId !== undefined && claims.some((claim) => claim.id === launchRequestId) });
		} catch (error) {
			logFailure("could not write the report of a request that ignored its abort", error);
		}
		settleClaims(current, claims, "failed", reason);
	};
	/** Limits one tool call of any turn of the child to the `toolTimeoutMs` of its launch. */
	const armToolTimeout = (current: CompanionRun, event: Record<string, unknown>): void => {
		const report = current.policy?.asyncReport;
		if (!report || run !== current || current.failure !== undefined || typeof event.toolName !== "string") return;
		const toolName = event.toolName;
		const limit = effectiveToolTimeoutMs(toolName, report.toolTimeoutMs);
		if (limit === undefined) return;
		const launchOpen = report.launchRequestId !== undefined && current.claims.some((claim) => claim.started && claim.id === report.launchRequestId);
		if (launchOpen && report.deadlineAt !== undefined && limit >= report.deadlineAt - Date.now()) return;
		const key = toolTimeoutCallKey(event, ++current.toolTimeoutSequence);
		const message = formatToolTimeoutMessage(toolName, limit);
		const timer = setTimeout(() => {
			removeToolTimeout(current, key);
			if (run !== current || current.failure !== undefined || !current.runOpen) return;
			abortRun(current, current.ctx, message);
			armHardFinish(current, message);
		}, limit);
		timer.unref?.();
		current.toolTimeouts.set(key, { toolName, timer });
	};
	/**
	 * The report of a child for its parent, and the result of the request that
	 * carries its task: written by every turn that carries a request, before Pi
	 * lets the session go idle, so the parent is never woken, and the waiting call
	 * never answered, without them. The last report of a work period is the one the
	 * parent reads; the latest result of the launch request is frozen when it closes.
	 */
	const writeAsyncReport = async (current: CompanionRun, ctx: ExtensionContext, closed?: { reason: string; launch?: boolean }): Promise<void> => {
		const report = current.policy?.asyncReport;
		const policy = current.policy;
		const stats = current.asyncStats;
		if (!report || !policy || !stats || (!closed && !current.claims.some((claim) => claim.started))) return;
		const launchId = report.launchRequestId;
		const carriesLaunch = launchId !== undefined && (closed?.launch === true || current.claims.some((claim) => claim.started && claim.id === launchId));
		const judged = judgeRun(current, closed);
		const outcome = judged.outcome;
		const lines: string[] = [];
		let acceptanceLine = "Acceptance: skipped";
		// A completed launch request that lacks its structured output or its output file fails, as settleClaims freezes it.
		let launchFailure: string | undefined;
		const draft: Omit<WebChildRequestResult, "outcome" | "error"> | undefined = carriesLaunch ? { requestId: launchId } : undefined;
		try {
			const entries = ctx.sessionManager.getBranch();
			// Every source of the result is the request's own: what the branch holds
			// after the leaf the request began at, however many turns (continuations
			// after a compaction included) it took. The answer is the last run's.
			const lastUserAt = entries.map((entry) => (entry as { type?: unknown; message?: { role?: unknown } }).type === "message"
				&& (entry as { message?: { role?: unknown } }).message?.role === "user").lastIndexOf(true) + 1;
			const after = (id: string | null | undefined): number | undefined => {
				if (id === null) return 0;
				const index = id === undefined ? -1 : entries.findIndex((entry) => entry.id === id);
				return index < 0 ? undefined : index + 1;
			};
			const requestFrom = after(stats.boundary) ?? lastUserAt;
			const runFrom = Math.max(requestFrom, after(current.runBoundary) ?? 0);
			const messagesFrom = (from: number): Message[] => entries.slice(from).flatMap((entry) => {
				const message = (entry as { type?: unknown; message?: unknown }).type === "message" ? (entry as { message?: unknown }).message : undefined;
				return message ? [message as Message] : [];
			});
			const messages = messagesFrom(requestFrom);
			const answer = getFinalOutput(messagesFrom(runFrom));
			const text = stripAcceptanceReport(answer);
			const loaded = loadWebChildLedger(current.sessionId);
			const ledger = "ledger" in loaded ? loaded.ledger : undefined;
			// The answer stands without the ledger; structured output and acceptance, which need it, fail with the reason.
			const unread = "error" in loaded && !loaded.missing ? loaded.error : undefined;
			const captured = ledger?.structuredOutput;
			const structured = captured !== undefined && Date.parse(captured.at) >= stats.startedAt ? captured : undefined;
			const structuredConfig = (policy.runtime.config as { structuredOutput?: { schema?: unknown; acceptanceReport?: "required" | "optional" } }).structuredOutput;
			let structuredOutputError: string | undefined;
			let structuredAcceptanceReportError: string | undefined;
			if (structuredConfig?.schema !== undefined && outcome === "completed") {
				if (structured === undefined) structuredOutputError = unread ?? MISSING_STRUCTURED_OUTPUT_CALL_ERROR;
				else if (structuredConfig.acceptanceReport === "required" && structured.acceptanceReport === undefined) structuredAcceptanceReportError = MISSING_STRUCTURED_ACCEPTANCE_REPORT_ERROR;
			}
			let fullOutput = text;
			if (!fullOutput.trim() && structured !== undefined) fullOutput = JSON.stringify(structured.value, null, 2);
			let saveError: string | undefined;
			let savedPath: string | undefined;
			let fatalError = false;
			if (report.outputPath && outcome === "completed" && structuredOutputError === undefined) {
				const changed = hasSingleOutputChangedSinceSnapshot(report.outputPath, stats.outputSnapshot);
				if (!carriesLaunch && fullOutput.trim() === "" && changed !== true) {
					if (changed === undefined) saveError = "the output file could not be checked";
					// An empty answer of a request without the task keeps the file; the claim of its path still holds.
					if (report.outputClaimPath && resolveSingleOutputClaimPath(report.outputPath) !== report.outputClaimPath) {
						saveError = "Output path changed after it was claimed.";
						fatalError = true;
					}
				} else {
					// A file the child wrote itself stays its output; only an untouched one gets the answer.
					const untouched = changed === false;
					const saved = resolveSingleOutput(report.outputPath, fullOutput, stats.outputSnapshot, report.outputClaimPath);
					saveError = saved.saveError;
					savedPath = saved.savedPath;
					fatalError = saved.fatalError === true;
					fullOutput = stripAcceptanceReport(saved.fullOutput);
					if (untouched && saved.savedPath) stats.outputSnapshot = captureSingleOutputSnapshot(report.outputPath);
				}
			}
			if (report.outputPath) lines.push(`Output: ${report.outputPath}${saveError ? ` (not saved: ${saveError})` : ""}`);
			if (structured) {
				const json = JSON.stringify(structured.value) ?? "null";
				lines.push(`Structured output: ${json.length > STRUCTURED_REPORT_MAX_CHARS ? `${json.slice(0, STRUCTURED_REPORT_MAX_CHARS)}… (truncated)` : json}`);
			}
			const judgedAcceptance = await acceptanceResult(current, report, outcome, answer, messages, structured?.acceptanceReport, structuredAcceptanceReportError ?? unread, savedPath !== undefined, ledger?.watchdog?.event);
			acceptanceLine = judgedAcceptance.line;
			if (draft) {
				draft.finalOutput = fullOutput;
				if (savedPath !== undefined) draft.savedOutputPath = savedPath;
				if (saveError !== undefined) draft.outputSaveError = saveError;
				if (fatalError) draft.outputFatal = true;
				if (structured !== undefined && structuredConfig?.schema !== undefined) {
					draft.structuredOutput = { value: structured.value, ...(structuredConfig.acceptanceReport !== undefined && structured.acceptanceReport !== undefined ? { acceptanceReport: structured.acceptanceReport } : {}) };
				}
				if (structuredOutputError !== undefined) draft.structuredOutputError = structuredOutputError;
				if (structuredAcceptanceReportError !== undefined) draft.structuredAcceptanceReportError = structuredAcceptanceReportError;
				if (judgedAcceptance.ledger !== undefined) draft.acceptance = JSON.parse(JSON.stringify(judgedAcceptance.ledger));
				if (outcome === "completed") launchFailure = structuredOutputError ?? (fatalError ? saveError : undefined);
			}
		} catch (error) {
			acceptanceLine = `Acceptance: not checked – ${error instanceof Error ? error.message : String(error)}`;
		}
		if (draft) current.launchDraft = draft;
		// The run timeout or an abort may land while the acceptance was awaited; the
		// ledger records the outcome the turn settles with, so the report names it too.
		const duration = `Duration: ${((Date.now() - stats.startedAt) / 1000).toFixed(1)}s, tool calls: ${String(stats.toolCalls)}`;
		const compose = (final: { outcome: WebChildTurnOutcome; reason?: string }, acceptance: string): string => [
			`pi-subagents run ${policy.runId}: ${policy.agent} ${final.outcome}${final.reason ? ` – ${final.reason}` : ""}`,
			duration,
			...lines,
			acceptance,
		].join("\n");
		const skipped = (final: { outcome: WebChildTurnOutcome }): string => `Acceptance: skipped – the turn ${final.outcome === "aborted" ? "was aborted" : "failed"}`;
		const judgedFinal = judgeRun(current, closed);
		const final: { outcome: WebChildTurnOutcome; reason?: string } = launchFailure !== undefined && judgedFinal.outcome === "completed"
			? { outcome: "failed", reason: launchFailure }
			: judgedFinal;
		if (final.outcome !== outcome) acceptanceLine = skipped(final);
		const written = compose(final, acceptanceLine);
		if (closed === undefined) {
			current.runReport = { outcome: final.outcome, ...(final.reason !== undefined ? { reason: final.reason } : {}), compose: (restated) => compose(restated, skipped(restated)) };
		}
		pi.appendEntry("pi-web.subsession.report", { version: 1, text: written });
	};
	/** The acceptance of a request: the line of its report and, when it was checked, the ledger the waiting call applies. */
	const acceptanceResult = async (current: CompanionRun, report: NonNullable<WebChildPolicy["asyncReport"]>, outcome: WebChildTurnOutcome, answer: string, messages: Message[], childReport: unknown, reportError: string | undefined, outputDurable: boolean, watchdogEvent: unknown): Promise<{ line: string; ledger?: AcceptanceLedger }> => {
		const policy = current.policy!;
		const unserializable = report.unserializable ?? [];
		const acceptance = report.acceptance as ResolvedAcceptanceConfig | undefined;
		if (unserializable.includes("acceptance")) return { line: "Acceptance: not checked (acceptance could not be stored for a PI WEB run)" };
		if (acceptance === undefined || acceptance.level === "none") return { line: "Acceptance: skipped" };
		if (unserializable.includes("stagedIndexBaseline") && acceptance.preserveStagedIndex) {
			return { line: "Acceptance: not checked (stagedIndexBaseline could not be stored for a PI WEB run)" };
		}
		if (outcome !== "completed") return { line: `Acceptance: skipped – the turn ${outcome === "aborted" ? "was aborted" : "failed"}` };
		const written = report.outputPath ? extractChildWrittenOutput(messages, report.outputPath, policy.cwd) : undefined;
		const watchdog = isRecord(watchdogEvent)
			? acceptChildWatchdogEvent({ current: undefined, event: watchdogEvent as unknown as Parameters<typeof acceptChildWatchdogEvent>[0]["event"], runId: policy.runId, agent: policy.agent, childIndex: policy.childIndex })
			: undefined;
		const ledger: AcceptanceLedger = await evaluateAcceptance({
			acceptance,
			output: answer,
			cwd: policy.cwd,
			runId: policy.runId,
			...(typeof report.stagedIndexBaseline === "string" ? { stagedIndexBaseline: report.stagedIndexBaseline } : {}),
			...(written !== undefined && report.outputPath ? { fileOutput: { content: written, path: report.outputPath, authoritative: report.outputMode === "file-only", durable: outputDurable } } : {}),
			...(childReport !== undefined ? { report: childReport as Parameters<typeof evaluateAcceptance>[0]["report"] } : {}),
			...(reportError !== undefined ? { reportError } : {}),
			...(report.acceptanceReportOptional === true ? { reportOptional: true } : {}),
			...(report.artifactsDir !== undefined ? { artifactsDir: report.artifactsDir } : {}),
			...(watchdog !== undefined ? { watchdog } : {}),
		});
		if (ledger.status === "rejected") return { line: `Acceptance: failed – ${acceptanceFailureMessage(ledger) ?? "rejected"}`, ledger };
		return { line: ledger.status === "not-required" ? "Acceptance: skipped" : "Acceptance: passed", ledger };
	};
	on("agent_end", async (_event, ctx) => {
		const current = run;
		if (!current || current.failure !== undefined) return;
		await writeAsyncReport(current, ctx);
	});

	// A compaction that begins after a request's turn may continue it; one that
	// begins inside the turn does so once the turn settles. Only these events
	// tell a compaction from a turn another extension triggered.
	const noteCompaction = (): void => {
		const current = run;
		if (!current) return;
		if (current.deferred) current.deferred.compactionSeen = true;
		if (current.claims.some((claim) => claim.started)) current.requestCompactionSeen = true;
	};
	on("session_before_compact", (event) => {
		noteCompaction();
		forward({ type: "compaction_start", reason: event.reason });
	});
	on("session_compact", (event) => {
		noteCompaction();
		forward({ type: "compaction_end", reason: event.reason, willRetry: event.willRetry, aborted: false });
		if (run) scheduleSettleCheck(run);
	});
	on("session_compact_failed", (event) => {
		noteCompaction();
		forward({ type: "compaction_end", reason: event.reason, willRetry: event.willRetry, aborted: event.aborted, errorMessage: event.errorMessage });
		if (run) scheduleSettleCheck(run);
	});
}
