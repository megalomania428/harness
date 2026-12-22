/**
 * Wiring between the parent-side pi-subagents runtime and PI WEB hosting:
 * which launches PI WEB can host, the per-parent adapter factory, terminal
 * stops and the release of a closing parent's children.
 */
import * as path from "node:path";
import * as fs from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isWebChildSession } from "./companion.ts";
import { detectPiWebDaemon, type PiWebDaemon } from "./daemon.ts";
import { createWebChildSessionFactory, type WebChildRecord, type WebChildSessionFactory } from "./child-session-factory.ts";
import { allocateWebChildSessionFile, hasWebChildLedger, listWebChildLedgers, parseWebChildSessionFile, readWebChildLedger, readWebSessionHeader, recordWebChildTombstone, type WebChildLedger } from "./policy.ts";
import { releaseWebChildChannel, webChildChannel } from "./registry.ts";

interface WebHostState {
	factories: Map<string, WebChildSessionFactory>;
}

const hosts = new WeakMap<object, WebHostState>();

function hostState(owner: object): WebHostState {
	let state = hosts.get(owner);
	if (!state) {
		state = { factories: new Map() };
		hosts.set(owner, state);
	}
	return state;
}

/** The daemon hosting this process, or undefined outside PI WEB; a broken PI WEB environment is an error. */
export function piWebDaemonForLaunch(): PiWebDaemon | undefined {
	return detectPiWebDaemon();
}

/** True in a PI WEB parent session: children run as sessions of the daemon there. */
export function webForegroundByDefault(ctx: Pick<ExtensionContext, "sessionManager">): boolean {
	if (isWebChildSession(ctx)) return false;
	try {
		return piWebDaemonForLaunch() !== undefined;
	} catch {
		// A broken daemon environment is reported by the launch gate itself.
		return true;
	}
}

export interface WebLaunchShape {
	action?: string;
	async: boolean;
	chain: boolean;
	tasks: boolean;
	worktree: boolean;
	/** A step of a workflowScript; PI WEB runs those in the foreground only. */
	workflowStep?: boolean;
	cwd: string;
}

/** Why PI WEB cannot host this request, checked before any child state is created. */
export function webLaunchRefusal(ctx: Pick<ExtensionContext, "cwd" | "sessionManager">, shape: WebLaunchShape): string | undefined {
	if (isWebChildSession(ctx)) return "Nested subagent launches from a PI WEB hosted child are not supported.";
	if (!piWebDaemonForLaunch()) return undefined;
	const unsupported: string[] = [];
	if (shape.async && shape.workflowStep) unsupported.push("async workflow steps (pass async:false)");
	if (shape.chain) unsupported.push("chain");
	if (shape.tasks) unsupported.push("tasks");
	if (shape.worktree) unsupported.push("worktree");
	if (path.resolve(shape.cwd) !== path.resolve(ctx.cwd)) unsupported.push(`a cwd other than the parent's (${ctx.cwd})`);
	if (unsupported.length === 0) return undefined;
	return `PI WEB hosting runs children as sessions of the PI WEB daemon in the parent's cwd; not supported here: ${unsupported.join(", ")}.`;
}

/** The adapter factory of the parent session in `ctx`, or undefined outside PI WEB. */
export function webChildSessionFactoryFor(owner: object, ctx: Pick<ExtensionContext, "cwd" | "sessionManager">, pi: Pick<ExtensionAPI, "appendEntry">): WebChildSessionFactory | undefined {
	const daemon = piWebDaemonForLaunch();
	if (!daemon) return undefined;
	const parentSessionFile = ctx.sessionManager.getSessionFile();
	if (!parentSessionFile) throw new Error("PI WEB hosting needs a persisted parent session.");
	const state = hostState(owner);
	let factory = state.factories.get(parentSessionFile);
	if (!factory) {
		factory = createWebChildSessionFactory({
			daemon,
			parentSessionFile,
			parentSessionId: ctx.sessionManager.getSessionId(),
			parentCwd: ctx.cwd,
			claim: (sessionId, state) => { pi.appendEntry("pi-web.subsession.claim", { version: 1, sessionId, state }); },
			label: (sessionId, label) => { pi.appendEntry("pi-web.subsession.label", { version: 1, sessionId, label }); },
		});
		state.factories.set(parentSessionFile, factory);
	}
	return factory;
}

/** Before the orchestrator continues a child whose result a call took: releases that claim so the continued work wakes the parent. */
export function releaseWebChildClaim(owner: object, ctx: Pick<ExtensionContext, "sessionManager">, childSessionId: string): void {
	const parentSessionFile = ctx.sessionManager.getSessionFile();
	if (parentSessionFile) hosts.get(owner)?.factories.get(parentSessionFile)?.releaseReturnedClaim(childSessionId);
}

/** The prepared session file a PI WEB child of this parent will use. */
export function allocateWebChildSessionFileFor(ctx: Pick<ExtensionContext, "sessionManager">): string {
	const parentSessionFile = ctx.sessionManager.getSessionFile();
	if (!parentSessionFile) throw new Error("PI WEB hosting needs a persisted parent session.");
	return allocateWebChildSessionFile(path.dirname(parentSessionFile)).sessionFile;
}

/** Children this parent launched in this runtime, newest last. */
export function liveWebChildren(owner: object): WebChildRecord[] {
	const state = hosts.get(owner);
	if (!state) return [];
	return [...state.factories.values()].flatMap((factory) => [...factory.children.values()]);
}

/** Resolve a child by session id (or unique prefix) or run id among this runtime's children. */
export function findWebChildren(owner: object, reference: string): WebChildRecord[] {
	const value = reference.trim();
	if (!value) return [];
	const children = liveWebChildren(owner);
	const exact = children.filter((record) => record.sessionId === value || record.runId === value);
	if (exact.length > 0) return exact;
	return children.filter((record) => record.sessionId.startsWith(value));
}

/** Terminal stop of a child this runtime does not observe any more (or never did), by its ledger. */
export type WebChildStopAddress = Pick<WebChildLedger, "sessionId" | "cwd">;

/** Recover only stop addresses from trustworthy child headers, never from damaged ledger data. */
export function webChildStopAddresses(ctx: Pick<ExtensionContext, "sessionManager">, problems?: string[]): WebChildStopAddress[] {
	const parent = ctx.sessionManager.getSessionFile();
	if (!parent) return [];
	const addresses = new Map<string, WebChildStopAddress>(listWebChildLedgers(parent, problems).map((ledger) => [ledger.sessionId, ledger]));
	let names: string[];
	try { names = fs.readdirSync(path.dirname(parent)); }
	catch (error) {
		problems?.push(`Cannot list PI WEB child session headers: ${String(error)}`);
		return [...addresses.values()];
	}
	for (const name of names) {
		const file = path.join(path.dirname(parent), name);
		const allocation = parseWebChildSessionFile(file);
		if (!allocation || addresses.has(allocation.sessionId)) continue;
		try {
			const header = readWebSessionHeader(file);
			if (!header || header.type !== "session" || header.id !== allocation.sessionId || header.parentSession !== parent || typeof header.cwd !== "string") continue;
			if (header.piSubagentsChild !== true && !hasWebChildLedger(allocation.sessionId)) {
				if (problems?.length) problems.push(`Cannot establish whether parent-linked session ${allocation.sessionId} is a pi-subagents child; its header has no child marker and its ledger is inaccessible.`);
				continue;
			}
			addresses.set(allocation.sessionId, { sessionId: allocation.sessionId, cwd: header.cwd });
		} catch { /* no trustworthy parent identity */ }
	}
	return [...addresses.values()];
}

export function findWebChildStopAddresses(ctx: Pick<ExtensionContext, "sessionManager">, reference: string): WebChildStopAddress[] {
	const problems: string[] = [];
	const addresses = webChildStopAddresses(ctx, problems);
	const runIds = new Set(webChildLedgersForParent(ctx).filter((child) => child.runId === reference || child.runIds?.includes(reference) === true).map((child) => child.sessionId));
	const exact = addresses.filter((child) => child.sessionId === reference || runIds.has(child.sessionId) || webChildChannel(child.sessionId).companion?.runId === reference);
	if (exact.length) return exact;
	const prefixes = addresses.filter((child) => child.sessionId.startsWith(reference));
	if (prefixes.length > 1) throw new Error(`'${reference}' matches several children: ${prefixes.map((child) => child.sessionId).join(", ")}.`);
	if (!prefixes.length && problems.length) throw new Error(`Cannot resolve PI WEB child run id '${reference}': ${problems.join("; ")}. Stop using the child's session id or unique session id prefix instead; no unrelated session was stopped.`);
	return prefixes;
}

export async function stopWebChildByLedger(ledger: WebChildStopAddress, reason: string): Promise<void> {
	const daemon = piWebDaemonForLaunch();
	if (!daemon) throw new Error("Not running inside a PI WEB session daemon.");
	// The child may still be open in this daemon (a parent reload drops the
	// observer, not the runtime): lock it before the stop is recorded.
	webChildChannel(ledger.sessionId).companion?.terminate(reason);
	releaseWebChildChannel(ledger.sessionId);
	let unrecorded: string | undefined;
	try {
		recordWebChildTombstone(ledger.sessionId, reason);
	} catch (error) {
		unrecorded = error instanceof Error ? error.message : String(error);
	}
	const route = (action: string) => `/sessions/${encodeURIComponent(ledger.sessionId)}/${action}`;
	await daemon.request("POST", route("abort"), { cwd: ledger.cwd }, 15_000).catch(() => undefined);
	const stopped = await daemon.request("POST", route("stop"), { cwd: ledger.cwd }).catch((error: unknown) => error instanceof Error ? error : new Error(String(error)));
	if (stopped instanceof Error || stopped.status !== 200) {
		const failure = stopped instanceof Error ? `PI WEB stop failed: ${stopped.message}` : `PI WEB stop failed with HTTP ${stopped.status}`;
		throw new Error(unrecorded === undefined ? `${failure}.` : `${failure}; besides, ${unrecorded}; stop it again once PI WEB answers and its state file is writable.`);
	}
	if (unrecorded !== undefined) throw new Error(`The child runtime was stopped, but the stop could not be recorded: ${unrecorded}; stop it again once its state file is writable.`);
}

export function webChildLedgersForParent(ctx: Pick<ExtensionContext, "sessionManager">): WebChildLedger[] {
	const parentSessionFile = ctx.sessionManager.getSessionFile();
	return parentSessionFile ? listWebChildLedgers(parentSessionFile) : [];
}

/** Whether `reference` names a child of this parent: its session id (or unique prefix) or its run id. */
export function webChildOwnedByParent(ctx: Pick<ExtensionContext, "sessionManager">, reference: string): boolean {
	const value = reference.trim();
	if (!value) return false;
	const ledgers = webChildLedgersForParent(ctx);
	return ledgers.some((ledger) => ledger.sessionId === value || ledger.runId === value || ledger.runIds?.includes(value) === true || ledger.sessionId.startsWith(value));
}

export function webChildLedger(sessionId: string): WebChildLedger | undefined {
	return readWebChildLedger(sessionId);
}

/** The parent session closes or reloads: stop observing its children; none is aborted, they keep running as PI WEB sessions. */
export async function disposeWebChildSessions(owner: object, ctx: Pick<ExtensionContext, "sessionManager"> & Partial<Pick<ExtensionContext, "ui">>): Promise<void> {
	const state = hosts.get(owner);
	const factories = [...(state?.factories.values() ?? [])];
	state?.factories.clear();
	const problems: string[] = [];
	const results = await Promise.allSettled(factories.map((factory) => factory.dispose()));
	for (const result of results) if (result.status === "rejected") problems.push(String(result.reason));
	if (problems.length) {
		const message = `PI WEB child cleanup: ${problems.join("; ")}. Sessions were preserved. Check children by session id.`;
		console.error("[pi-subagents]", message);
		try { ctx.ui?.notify(message, "error"); } catch { /* diagnostics remain available */ }
	}
}
