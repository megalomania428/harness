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
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as piCodingAgent from "@earendil-works/pi-coding-agent";
import { remainingSteeringRecoveryLimits } from "../runs/background/steering.ts";
import { createChildHooks, type ChildHookExtension } from "../runs/shared/child-hooks.ts";
import { getHostBuiltinToolNames } from "../runs/shared/child-tool-plan.ts";
import type { ResolvedToolBudget } from "../shared/types.ts";
import { detectPiWebDaemon, PI_WEB_SUPPORTED_PI_VERSION } from "./daemon.ts";
import { deserializeChildRuntimeConfig, findWebChildPolicyEntry, hasWebChildLedger, loadWebChildLedger, readWebSessionHeader, updateWebChildLedger, verifyWebChildPolicy, type WebChildLedger, type WebChildPolicy } from "./policy.ts";
import { renderWebChildSystemPrompt } from "./prompt.ts";
import type { BuildSystemPromptOptions } from "./system-prompt.ts";
import {
	claimWebChildPendingRequest,
	nextCompanionGeneration,
	publishWebChildEvent,
	publishWebCompanionState,
	webChildChannel,
	webChildInputText,
	type WebChildEvent,
	type WebChildTurnOutcome,
	type WebCompanionHandle,
} from "./registry.ts";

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

function hasChildHeader(ctx: Pick<ExtensionContext, "sessionManager">): boolean {
	try {
		const file = ctx.sessionManager.getSessionFile();
		return file !== undefined && readWebSessionHeader(file)?.piSubagentsChild === true;
	} catch { return false; }
}

/** True when the session carries a pi-subagents child identity. */
export function isWebChildSession(ctx: Pick<ExtensionContext, "sessionManager">): boolean {
	try {
		return findWebChildPolicyEntry(ctx.sessionManager.getEntries()) !== undefined
			|| hasWebChildLedger(ctx.sessionManager.getSessionId()) || hasChildHeader(ctx);
	} catch {
		return false;
	}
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
	failure?: string;
	ready?: boolean;
	allowed: Set<string>;
	/** The current run started from before_agent_start with the agent prompt. */
	armed: boolean;
	/** The system prompt the companion returned for the current run. */
	renderedPrompt?: string;
	/** An agent_start was seen without the run reaching idle. */
	runOpen: boolean;
	claims: CompanionClaim[];
	abortNoted: boolean;
	abortRequests: Set<string>;
	/** Fresh input capabilities, never the externally quoted request ids. */
	acceptedInputs: Map<string, string>;
	turnId?: string;
	prompts: Map<string, string>;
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

function lockedText(reason: string): string {
	return `pi-subagents: this child session is locked and will not run: ${reason}`;
}

export function registerWebChildCompanion(pi: ExtensionAPI): void {
	let run: CompanionRun | undefined;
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
				if (claim?.started && current.turnId !== undefined) return false;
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
				if (claims.some((claim) => claim.started) && current.turnId !== undefined) return;
				current.claims = current.claims.filter((claim) => claim.id !== requestId);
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
	const forward = (event: WebChildEvent): void => {
		if (!run) return;
		publishWebChildEvent(run.sessionId, event);
	};
	/**
	 * Writes the ledger; a ledger that is gone or cannot be written locks the
	 * child, because it can no longer prove there was no terminal stop.
	 * Returns the lock reason when the update was not recorded.
	 */
	const recordLedger = (current: CompanionRun, update: Partial<Omit<WebChildLedger, "schemaVersion" | "sessionId">>): string | undefined => {
		let problem: string;
		try {
			if (updateWebChildLedger(current.sessionId, update)) return undefined;
			problem = "the ledger is missing or damaged";
		} catch (error) {
			problem = error instanceof Error ? error.message : String(error);
		}
		const reason = `the pi-subagents ledger of this child cannot be updated: ${problem}`;
		fail(current, reason);
		if (current.runOpen) abortRun(current, current.ctx, reason);
		return reason;
	};
	const settleClaims = (current: CompanionRun, claims: CompanionClaim[], outcome: WebChildTurnOutcome, error?: string): void => {
		if (claims.length === 0) return;
		const requestIds = claims.map((claim) => claim.id);
		const problem = recordLedger(current, {
			state: current.runOpen && claims.every((claim) => !claim.started)
				? "running" : outcome === "completed" ? "settled" : outcome,
			...(error ? { error } : {}),
			lastTurn: { requestIds, outcome, at: new Date().toISOString(), ...(error ? { error } : {}) },
		});
		// An outcome nobody can read back after a reconnect is reported as a failure.
		const reported = problem === undefined ? { outcome, error } : { outcome: "failed" as const, error: problem };
		publishWebChildEvent(current.sessionId, { type: "pi_subagents_turn_settled", requestIds, outcome: reported.outcome, ...(reported.error ? { error: reported.error } : {}) });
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
	const abortRun = (current: CompanionRun, ctx: ExtensionContext, reason: string): void => {
		current.armed = false;
		current.forcedAbort ??= reason;
		try { ctx.abort(); } catch { /* the session is already gone */ }
	};

	const restore = async (current: CompanionRun, data: unknown): Promise<void> => {
		if (String((piCodingAgent as { VERSION?: unknown }).VERSION) !== PI_WEB_SUPPORTED_PI_VERSION) {
			throw new Error(`the child runs Pi ${String((piCodingAgent as { VERSION?: unknown }).VERSION)}, the policy requires Pi ${PI_WEB_SUPPORTED_PI_VERSION}`);
		}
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
		const initialActive = pi.getActiveTools();
		const before = new Set(pi.getAllTools().map((tool) => tool.name));
		const live = webChildChannel(current.sessionId).live;
		// The upstream tool budget counts calls per hook registration, so every open
		// would start it from zero; an open continues the count of the ledger and
		// gets what is left, as upstream gives a resumed run.
		const budget = (policy.runtime.config as { toolBudget?: ResolvedToolBudget }).toolBudget;
		const budgetUsed = ledger.toolBudgetUsed ?? 0;
		let hooks: ChildHookExtension[];
		if (live && live.digest === policy.digest) {
			if (budget && budgetUsed > 0) throw new Error("the child was reopened during its launch after it used part of its tool budget; start a new run");
			hooks = live.hooks;
		} else {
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
			hooks = createChildHooks({ ...restored, toolBudget });
		}
		for (const hook of hooks) hook.factory(pi);
		// The trusted child hooks may prepend their own boundary instructions.
		// Seal their final prompt, then detect rewrites by later ambient extensions.
		on("before_agent_start", (event) => {
			if (run !== current || !current.armed || current.failure !== undefined) return;
			current.renderedPrompt = String(event.systemPrompt);
			const token = /<!-- pi-subagents-turn:([a-zA-Z0-9-]+) -->/.exec(String(event.systemPrompt))?.[1];
			if (token) current.prompts.set(token, String(event.systemPrompt));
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
				const hookTools = all.filter((name) => !before.has(name));
				const builtins = new Set(getHostBuiltinToolNames(pi) ?? []);
				const excluded = new Set(policy.excludeTools ?? []);
				const missing = (policy.tools ?? []).filter((name) => !excluded.has(name) && !all.includes(name));
				if (missing.length > 0) {
					throw new Error(`the agent requires tools this PI WEB profile does not provide: ${missing.join(", ")}`);
				}
				const selected = policy.tools
					? policy.tools.filter((name) => all.includes(name))
					: [...initialActive.filter((name) => builtins.has(name)), ...hookTools];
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
		run = undefined;
		let data: unknown;
		let sessionId: string;
		try { sessionId = ctx.sessionManager.getSessionId(); } catch { return; }
		try { data = findWebChildPolicyEntry(ctx.sessionManager.getEntries()); }
		catch { /* a child ledger still requires a policy when the entries are damaged */ }
		if (data === undefined && !hasWebChildLedger(sessionId) && !hasChildHeader(ctx)) return;
		const current: CompanionRun = { sessionId, generation: nextCompanionGeneration(), allowed: new Set(), armed: false, runOpen: false, claims: [], abortNoted: false, abortRequests: new Set(), acceptedInputs: new Map(), prompts: new Map(), ctx };
		run = current;
		try {
			if (data === undefined) throw new Error("the child session has a ledger but its policy entry is missing or damaged");
			await restore(current, data);
			const daemon = detectPiWebDaemon();
			if (daemon) current.unobserveQueue = await daemon.observe(sessionId, (event) => observeQueue(current, event));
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
		settleClaims(current, current.claims.splice(0), "failed", current.failure);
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
		forward({ type: "input", text: event.text, source: event.source, streamingBehavior: event.streamingBehavior });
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
		if (request) {
			// This is an admission hint, not evidence of delivery to that turn.
			const queued = event.streamingBehavior !== undefined;
			const problem = recordLedger(current, { state: "running" });
			if (problem !== undefined) {
				publishWebChildEvent(current.sessionId, { type: "pi_subagents_turn_settled", requestIds: [request.id], outcome: "failed", error: problem });
				try { ctx.ui.notify(lockedText(problem), "error"); } catch { /* the notification is advisory */ }
				return { action: "handled" };
			}
			current.claims.push({ id: request.id, queued, started: false,
				observationInterrupted: current.queueDisconnected });
			publishWebChildEvent(current.sessionId, { type: "pi_subagents_turn_claimed", requestIds: [request.id], queued });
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
			const token = acceptedRequestId(current, text) ?? randomUUID();
			if (current.abortRequests.has(token)) {
				try { current.ctx.ui.notify("pi-subagents: cancelled input was discarded before its turn.", "info"); } catch { /* advisory */ }
			}
			const systemPrompt = `${renderWebChildSystemPrompt(current.policy, event.systemPromptOptions as unknown as BuildSystemPromptOptions, String(event.systemPrompt))}\n<!-- pi-subagents-turn:${token} -->`;
			current.prompts.set(token, systemPrompt);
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
				current.turnId = /<!-- pi-subagents-turn:([a-zA-Z0-9-]+) -->/.exec(String(ctx.getSystemPrompt()))?.[1];
				current.renderedPrompt = current.turnId ? current.prompts.get(current.turnId) : undefined;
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
				if (!current.abortNoted && (!checkLedger(current) || !current.armed || current.renderedPrompt === undefined)) {
					// A run that bypassed before_agent_start (an extension's triggered
					// custom message, a retry after a lost override) never gets the
					// agent prompt.
					abortRun(current, ctx, current.failure !== undefined ? lockedText(current.failure) : "this turn did not start with the agent system prompt");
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
					for (const claim of current.claims) if (claim.id === acceptedRequestId(current, text)) claim.started = true;
				}
			}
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
				const claims = current.claims.filter((claim) => claim.started);
				current.claims = current.claims.filter((claim) => !claims.includes(claim));
				const carried = claims;
				if (current.forcedAbort !== undefined) settleClaims(current, carried, "failed", current.forcedAbort);
				else if (current.abortNoted) settleClaims(current, carried, "aborted");
				else if (current.lastStopReason === "error") settleClaims(current, carried, "failed", current.lastErrorMessage ?? "the model request failed");
				else settleClaims(current, carried, "completed");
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
				if (current.turnId) {
					if (carried.some((claim) => claim.id === current.turnId)) current.abortRequests.delete(current.turnId);
					current.prompts.delete(current.turnId);
				}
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

	on("session_before_compact", (event) => forward({ type: "compaction_start", reason: event.reason }));
	on("session_compact", (event) => forward({ type: "compaction_end", reason: event.reason, willRetry: event.willRetry, aborted: false }));
	on("session_compact_failed", (event) => forward({ type: "compaction_end", reason: event.reason, willRetry: event.willRetry, aborted: event.aborted, errorMessage: event.errorMessage }));
}
