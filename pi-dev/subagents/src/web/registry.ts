/**
 * Process-global rendezvous between the parent-side PI WEB adapter and the
 * child-side companion.
 *
 * Every session a PI WEB daemon hosts runs inside the daemon process, and each
 * session loads its own instance of this extension (module state is not
 * shared between sessions). The adapter and the companion therefore meet in
 * one `globalThis` slot keyed by the child session id: the adapter subscribes
 * to the child's events; the companion publishes its handshake state and
 * forwards its `pi.on` events.
 * Prompts are correlated with turns through pending requests: a sender
 * registers the request before posting it, the companion claims it on the
 * matching `input` and reports the outcome of the turn that carried it.
 */
import type { WebChildPolicy } from "./policy.ts";

export const WEB_CHILD_REGISTRY_KEY = "pi-subagents/web-child-registry/v1";

export interface WebChildEvent {
	type: string;
	[key: string]: unknown;
}

export type WebCompanionState =
	| { kind: "ready"; digest: string }
	| { kind: "failed"; reason: string };

/** A prompt posted to the child and not yet claimed by its companion. */
export interface WebChildPendingRequest {
	id: string;
	text: string;
	/** Cancelled after POST: consume the delayed input without starting a turn. */
	cancelled?: boolean;
	/** A resume: the policy of the new launch that the companion takes on when an idle child accepts this request. */
	revive?: WebChildPolicy;
}

export type WebChildTurnOutcome = "completed" | "aborted" | "failed";

/** Companion event: the requests were accepted as input of the child; `queued` when they joined a running turn. */
export interface WebChildTurnClaimedEvent extends WebChildEvent {
	type: "pi_subagents_turn_claimed";
	requestIds: string[];
	queued: boolean;
}

/** Companion event: the turn that carried the requests settled. */
export interface WebChildTurnSettledEvent extends WebChildEvent {
	type: "pi_subagents_turn_settled";
	requestIds: string[];
	outcome: WebChildTurnOutcome;
	error?: string;
}

/** What a loaded companion exposes to the adapter. */
export interface WebCompanionHandle {
	/** Distinguishes companion instances of the same session across reloads. */
	generation: number;
	/** Launch identity restored from the verified policy. */
	runId?: string;
	state: WebCompanionState;
	isIdle(): boolean;
	hasPendingMessages(): boolean;
	/** Switch the companion into its fail-closed state (terminal stop). */
	terminate(reason: string): void;
	/** Snapshot the requests addressed by an abort before awaiting the daemon. */
	currentRequestIds(): string[];
	/** A sender is about to abort the current turn: its outcome is `aborted`. */
	noteAbort(requestId?: string): void;
	/** Cancel a not-yet-running input without aborting an unrelated browser turn. */
	cancelRequest?(requestId: string): boolean;
	/** Release only this sender's claim and any pre-turn abort attached to it. */
	releaseRequest(requestId: string, outcome?: WebChildTurnOutcome, error?: string): void;
}

export interface WebChildChannel {
	companion?: WebCompanionHandle;
	readonly listeners: Set<(event: WebChildEvent) => void>;
	readonly stateListeners: Set<() => void>;
	readonly pending: WebChildPendingRequest[];
}

interface WebChildRegistry {
	version: 1;
	nextGeneration: number;
	channels: Map<string, WebChildChannel>;
}

function registry(): WebChildRegistry {
	const slot = globalThis as Record<PropertyKey, unknown>;
	const key = Symbol.for(WEB_CHILD_REGISTRY_KEY);
	const existing = slot[key] as WebChildRegistry | undefined;
	if (existing && existing.version === 1) return existing;
	const created: WebChildRegistry = { version: 1, nextGeneration: 1, channels: new Map() };
	slot[key] = created;
	return created;
}

/** The channel of one child session id, created on first use. */
export function webChildChannel(sessionId: string): WebChildChannel {
	const channels = registry().channels;
	let channel = channels.get(sessionId);
	if (!channel) {
		channel = { listeners: new Set(), stateListeners: new Set(), pending: [] };
		channels.set(sessionId, channel);
	}
	return channel;
}

/** Preparation witness in memory; callers still resolve ownership before sending. */
export function hasWebChildCompanionForRun(runId: string): boolean {
	for (const channel of registry().channels.values()) {
		if (channel.companion?.runId === runId) return true;
	}
	return false;
}

/** Drop a channel nobody uses any more. */
export function releaseWebChildChannel(sessionId: string): void {
	const channels = registry().channels;
	const channel = channels.get(sessionId);
	if (!channel) return;
	if (channel.companion || channel.listeners.size > 0 || channel.stateListeners.size > 0 || channel.pending.length > 0) return;
	channels.delete(sessionId);
}

export function nextCompanionGeneration(): number {
	const state = registry();
	return state.nextGeneration++;
}

/** Deliver one child event to every subscribed adapter; listener failures never reach the child. */
export function publishWebChildEvent(sessionId: string, event: WebChildEvent): void {
	const channel = registry().channels.get(sessionId);
	if (!channel) return;
	for (const listener of [...channel.listeners]) {
		try {
			listener(event);
		} catch (error) {
			console.error("[pi-subagents] PI WEB child event listener failed:", error);
		}
	}
}

/** Register a prompt before posting it; the returned function withdraws it if it was not claimed. */
export function addWebChildPendingRequest(sessionId: string, request: WebChildPendingRequest): () => void {
	const channel = webChildChannel(sessionId);
	channel.pending.push(request);
	return () => {
		const index = channel.pending.indexOf(request);
		if (index !== -1) channel.pending.splice(index, 1);
		releaseWebChildChannel(sessionId);
	};
}

/** Keep delayed delivery cancelled until the companion consumes its envelope. */
export function cancelWebChildRequest(sessionId: string, requestId: string): boolean {
	const channel = webChildChannel(sessionId);
	const pending = channel.pending.find((request) => request.id === requestId);
	if (pending) pending.cancelled = true;
	return channel.companion ? channel.companion.cancelRequest?.(requestId) ?? false
		: pending !== undefined;
}

/** A transport failure is a refusal only when delivery can still be cancelled. */
export async function postWebChildRequest(sessionId: string, requestId: string, post: () => Promise<unknown>): Promise<void> {
	const channel = webChildChannel(sessionId);
	let accepted = false;
	const listener = (event: WebChildEvent) => {
		if (event.type === "pi_subagents_turn_claimed" && Array.isArray(event.requestIds) && event.requestIds.includes(requestId)) accepted = true;
	};
	channel.listeners.add(listener);
	try {
		await post();
	} catch (error) {
		// No await between checking acceptance and installing the cancellation.
		// A claim that wins cancellation owns the outcome, not the HTTP response.
		if (!accepted && cancelWebChildRequest(sessionId, requestId)) throw error;
	} finally {
		channel.listeners.delete(listener);
	}
}

/** Transport identity survives Pi's input and before_agent_start awaits. */
export function webChildRequestText(id: string, text: string): string {
	return `${text}\n<!-- pi-subagents-request:${id} -->`;
}

export function webChildRequestId(text: string, requests: readonly { id: string }[]): string | undefined {
	const tokens = new Set([...text.matchAll(/<!-- pi-subagents-request:([a-zA-Z0-9-]+) -->/g)].map((match) => match[1]));
	const matches = [...new Set(requests.filter((request) => tokens.has(request.id)).map((request) => request.id))];
	// Saved tokens are not identities of this input. Never guess between live requests.
	return matches.length === 1 ? matches[0] : undefined;
}

export function webChildInputText(text: string): string {
	return text.replace(/\n?<!-- pi-subagents-request:[a-zA-Z0-9-]+ -->/g, "");
}

/** Why a resume of a working child does not start: a working child takes live input through steer. */
export function webChildBusyText(sessionId: string): string {
	return `Child ${sessionId} is running a turn; action='resume' only revives an idle child. Send live input with subagent({ action: "steer", id: "${sessionId}", message: "..." }).`;
}

/** Claim the registered envelope, allowing surrounding input transformations. */
export function claimWebChildPendingRequest(sessionId: string, text: string): WebChildPendingRequest | undefined {
	const channel = registry().channels.get(sessionId);
	if (!channel) return undefined;
	// A quoted token alone is not delivery of its registered input.
	const id = webChildRequestId(text, channel.pending.filter((request) => text.includes(request.text)));
	if (!id) return undefined;
	const index = channel.pending.findIndex((request) => request.id === id);
	if (index === -1) return undefined;
	return channel.pending.splice(index, 1)[0];
}

export function publishWebCompanionState(sessionId: string, companion: WebCompanionHandle | undefined, generation?: number): void {
	const channel = webChildChannel(sessionId);
	if (companion) channel.companion = companion;
	else if (generation === undefined || channel.companion?.generation === generation) channel.companion = undefined;
	for (const listener of [...channel.stateListeners]) {
		try {
			listener();
		} catch (error) {
			console.error("[pi-subagents] PI WEB companion state listener failed:", error);
		}
	}
	if (!channel.companion) releaseWebChildChannel(sessionId);
}
