/**
 * Wiring between the parent-side pi-subagents runtime and PI WEB hosting:
 * which launches PI WEB can host, the per-parent adapter factory, terminal
 * stops and the release of a closing parent's children.
 */
import * as path from "node:path";
import * as fs from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { attemptFile, fileGone, isMissingFile, runFile, sharedWaits } from "../shared/durable-files.ts";
import { isWebChildSession } from "./companion.ts";
import { detectPiWebDaemon, piWebErrorText, type PiWebDaemon } from "./daemon.ts";
import { createWebChildSessionFactory, type WebChildRecord, type WebChildSessionFactory } from "./child-session-factory.ts";
import { allocateWebChildSessionFile, hasWebChildLedger, listWebChildLedgers, parseWebChildSessionFile, readWebChildLedger, readWebSessionHeader, recordWebChildTombstone, type WebChildLedger, type WebChildLedgerProblem } from "./policy.ts";
import { releaseWebChildChannel, webChildChannel } from "./registry.ts";
import { openWebPeerSession, type OpenedPeerSession } from "./peer-open.ts";
import { createCallerOwnedWebCompletions, deliveredCallerCompletions, addCallerOwnedRun, endCallerOwnedLaunch, forgetCallerOwnedRun, type CallerOwnedWebCompletions } from "./caller-completions.ts";

interface WebHostState {
	factories: Map<string, WebChildSessionFactory>;
	/** Per parent session file: the caller-owned runs whose completion goes to the calling code. */
	completions: Map<string, CallerOwnedWebCompletions>;
}

const hosts = new WeakMap<object, WebHostState>();

function hostState(owner: object): WebHostState {
	let state = hosts.get(owner);
	if (!state) {
		state = { factories: new Map(), completions: new Map() };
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

/** Writes out a parent session Pi has not written yet, as `/run` does before an export (`persistSlashSessionSnapshot`). */
function persistParentSession(sessionManager: ExtensionContext["sessionManager"], sessionFile: string): void {
	const manager = sessionManager as typeof sessionManager & { _rewriteFile?: () => void; flushed?: boolean };
	if (typeof manager._rewriteFile !== "function") return;
	runFile("write out the session file", sessionFile, () => {
		fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
		manager._rewriteFile!();
	});
	manager.flushed = true;
}

/**
 * Appends an entry to the parent session. Pi holds an entry in memory before it writes it out, so when the write fails
 * the entry is dropped from memory too: no reader of the parent's entries – PI WEB listing its children among them –
 * takes a record the file never got, and the next entry does not hang under it.
 */
export function appendParentEntry(pi: Pick<ExtensionAPI, "appendEntry">, sessionManager: ExtensionContext["sessionManager"], customType: string, data: unknown): void {
	const manager = sessionManager as typeof sessionManager & { fileEntries?: Array<{ id?: string; parentId?: string | null }>; byId?: Map<string, unknown>; leafId?: string | null };
	const before = Array.isArray(manager.fileEntries) ? manager.fileEntries.length : undefined;
	try {
		pi.appendEntry(customType, data);
	} catch (error) {
		const entries = manager.fileEntries;
		if (before !== undefined && Array.isArray(entries) && entries.length === before + 1) {
			const [entry] = entries.splice(before, 1);
			if (entry?.id !== undefined) {
				manager.byId?.delete(entry.id);
				if (manager.leafId === entry.id) manager.leafId = entry.parentId ?? null;
			}
		}
		throw error;
	}
}

/** A top-level PI WEB session in `cwd` naming this one as its opener; undefined outside PI WEB. */
export async function openWebPeerSessionFor(ctx: Pick<ExtensionContext, "sessionManager">, cwd: string, message: string): Promise<OpenedPeerSession | undefined> {
	const daemon = piWebDaemonForLaunch();
	if (!daemon) return undefined;
	const sessionFile = ctx.sessionManager.getSessionFile();
	const sessionId = ctx.sessionManager.getSessionId();
	if (!sessionFile || !sessionId) throw new Error("Opening a peer session needs a session with a session file to name as its opener.");
	return openWebPeerSession({
		daemon,
		cwd,
		message,
		opener: { sessionId, sessionFile, persist: () => { persistParentSession(ctx.sessionManager, sessionFile); } },
	});
}

/** Where a top-level PI WEB session runs: enough for the daemon to open it again once it is closed. */
export interface WebSessionAddress {
	sessionId: string;
	cwd: string;
	sessionFile: string;
	/** The data directory of the daemon hosting it. */
	dataDir: string;
}

/** The address of the top-level PI WEB session in `ctx`; undefined outside PI WEB, in a hosted child and without a session file. */
export function webSessionAddress(ctx: Pick<ExtensionContext, "cwd" | "sessionManager">): WebSessionAddress | undefined {
	if (isWebChildSession(ctx)) return undefined;
	let daemon: PiWebDaemon | undefined;
	try {
		daemon = piWebDaemonForLaunch();
	} catch {
		// A broken daemon environment is reported where a launch needs the daemon.
		return undefined;
	}
	const sessionId = ctx.sessionManager.getSessionId();
	const sessionFile = ctx.sessionManager.getSessionFile();
	if (!daemon || !sessionId || !sessionFile) return undefined;
	return { sessionId, cwd: ctx.cwd, sessionFile, dataDir: daemon.dataDir };
}

/**
 * Opens the closed session at `address` through the daemon's status route, as a child opens its closed parent.
 * Asks only for a session of this daemon with its file in place; false if not asked, failures are only logged.
 */
export function openWebSession(address: WebSessionAddress, purpose: string): boolean {
	const failure = `[pi-subagents] PI WEB could not open session ${address.sessionId} ${purpose}`;
	let daemon: PiWebDaemon | undefined;
	try {
		daemon = piWebDaemonForLaunch();
	} catch (error) {
		console.error(`${failure}:`, error);
		return false;
	}
	if (!daemon || path.resolve(daemon.dataDir) !== path.resolve(address.dataDir)) return false;
	// Undefined when the check failed, which is logged: the session is opened by a later request.
	if (attemptFile(() => fileGone(address.sessionFile)) !== false) return false;
	const route = `/sessions/${encodeURIComponent(address.sessionId)}/status?cwd=${encodeURIComponent(address.cwd)}`;
	void daemon.request("GET", route).then((response) => {
		if (response.status !== 200) console.error(`${failure}: ${piWebErrorText(response)}`);
	}, (error: unknown) => {
		console.error(`${failure}:`, error);
	});
	return true;
}

/** The adapter factory of the parent session in `ctx`, or undefined outside PI WEB. */
export function webChildSessionFactoryFor(owner: object, ctx: Pick<ExtensionContext, "cwd" | "sessionManager">, pi: Pick<ExtensionAPI, "appendEntry" | "events">): WebChildSessionFactory | undefined {
	const daemon = piWebDaemonForLaunch();
	if (!daemon) return undefined;
	const parentSessionFile = ctx.sessionManager.getSessionFile();
	if (!parentSessionFile) throw new Error("PI WEB hosting needs a persisted parent session.");
	const state = hostState(owner);
	let factory = state.factories.get(parentSessionFile);
	if (!factory) {
		/** The watcher of each caller-owned launch by run id until the launch ended. */
		const launching = new Map<string, CallerOwnedWebCompletions>();
		factory = createWebChildSessionFactory({
			daemon,
			parentSessionFile,
			parentSessionId: ctx.sessionManager.getSessionId(),
			parentCwd: ctx.cwd,
			claim: (sessionId, state) => { pi.appendEntry("pi-web.subsession.claim", { version: 1, sessionId, state }); },
			label: (sessionId, label) => { pi.appendEntry("pi-web.subsession.label", { version: 1, sessionId, label }); },
			quiet: (sessionId) => { appendParentEntry(pi, ctx.sessionManager, "pi-web.subsession.quiet", { version: 1, sessionId }); },
			persistParent: () => { persistParentSession(ctx.sessionManager, parentSessionFile); },
			callerOwnedPending: (sessionId, runId) => {
				const completions = callerOwnedCompletionsFor(owner, ctx, pi);
				if (!completions) throw new Error("PI WEB hosting: this parent has no session file to record caller-owned runs in.");
				addCallerOwnedRun(sessionId, runId);
				completions.watch(sessionId, runId);
				launching.set(runId, completions);
			},
			callerOwnedForget: (sessionId, runId) => {
				launching.delete(runId);
				try {
					forgetCallerOwnedRun(sessionId, runId);
				} catch (error) {
					console.error(`[pi-subagents] Could not take back caller-owned run ${runId} of child ${sessionId}:`, error);
				}
			},
			// The record, not this parent's watcher, takes the outcome of the launch: a parent reloaded meanwhile reads it from there.
			callerOwnedLaunchEnded: (sessionId, runId, refused) => {
				const completions = launching.get(runId);
				launching.delete(runId);
				if (completions) completions.endLaunch(sessionId, runId, refused);
				else {
					try {
						endCallerOwnedLaunch(sessionId, runId, refused);
					} catch (error) {
						console.error(`[pi-subagents] Could not record the end of the launch of caller-owned run ${runId} of child ${sessionId}:`, error);
					}
				}
			},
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
export type WebChildStopAddress = Pick<WebChildLedger, "sessionId" | "cwd"> & Partial<Pick<WebChildLedger, "runId" | "runIds">>;

/** Recover only stop addresses from trustworthy child headers, never from damaged ledger data. */
export function webChildStopAddresses(ctx: Pick<ExtensionContext, "sessionManager">, problems?: string[]): WebChildStopAddress[] {
	const parent = ctx.sessionManager.getSessionFile();
	return parent ? sharedWaits(() => stopAddressesOf(parent, problems)) : [];
}

function stopAddressesOf(parent: string, problems: string[] | undefined): WebChildStopAddress[] {
	const addresses = new Map<string, WebChildStopAddress>();
	const unread: WebChildLedgerProblem[] = [];
	try {
		for (const ledger of listWebChildLedgers(parent, unread)) addresses.set(ledger.sessionId, ledger);
	} catch (error) {
		problems?.push(`Cannot list PI WEB child ledgers: ${error instanceof Error ? error.message : String(error)}`);
	}
	problems?.push(...unread.map((problem) => problem.error));
	const sessionDir = path.dirname(parent);
	let names: string[];
	try {
		names = runFile("list the session directory", sessionDir, () => fs.readdirSync(sessionDir));
	} catch (error) {
		if (!isMissingFile(error)) problems?.push(`Cannot list PI WEB child session headers: ${error instanceof Error ? error.message : String(error)}`);
		return [...addresses.values()];
	}
	for (const name of names) {
		const file = path.join(path.dirname(parent), name);
		const allocation = parseWebChildSessionFile(file);
		if (!allocation || addresses.has(allocation.sessionId)) continue;
		let header: Record<string, unknown> | undefined;
		try {
			header = readWebSessionHeader(file);
		} catch (error) {
			// No trustworthy parent identity: the failure is logged already.
			problems?.push(`Cannot read the header of session ${allocation.sessionId}: ${error instanceof Error ? error.message : String(error)}`);
			continue;
		}
		if (!header || header.type !== "session" || header.id !== allocation.sessionId || header.parentSession !== parent || typeof header.cwd !== "string") continue;
		try {
			if (header.piSubagentsChild !== true && !hasWebChildLedger(allocation.sessionId)) {
				if (problems?.length) problems.push(`Cannot establish whether parent-linked session ${allocation.sessionId} is a pi-subagents child; its header has no child marker and its ledger is inaccessible.`);
				continue;
			}
		} catch (error) {
			problems?.push(`Cannot establish whether parent-linked session ${allocation.sessionId} is a pi-subagents child: ${error instanceof Error ? error.message : String(error)}`);
			continue;
		}
		addresses.set(allocation.sessionId, { sessionId: allocation.sessionId, cwd: header.cwd });
	}
	return [...addresses.values()];
}

export function findWebChildStopAddresses(ctx: Pick<ExtensionContext, "sessionManager">, reference: string): WebChildStopAddress[] {
	const problems: string[] = [];
	const addresses = webChildStopAddresses(ctx, problems);
	const exact = addresses.filter((child) => child.sessionId === reference || child.runId === reference
		|| child.runIds?.includes(reference) === true || webChildChannel(child.sessionId).companion?.runId === reference);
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

export function webChildLedgersForParent(ctx: Pick<ExtensionContext, "sessionManager">, problems?: WebChildLedgerProblem[]): WebChildLedger[] {
	const parentSessionFile = ctx.sessionManager.getSessionFile();
	return parentSessionFile ? listWebChildLedgers(parentSessionFile, problems) : [];
}

/** Whether `reference` names a child of this parent: its session id (or unique prefix) or its run id. */
export function webChildOwnedByParent(ctx: Pick<ExtensionContext, "sessionManager">, reference: string): boolean {
	const value = reference.trim();
	if (!value) return false;
	const ledgers = webChildLedgersForParent(ctx);
	return ledgers.some((ledger) => ledger.sessionId === value || ledger.runId === value || ledger.runIds?.includes(value) === true || ledger.sessionId.startsWith(value));
}

/** The watcher of this parent's caller-owned runs; `restore` makes a new one pick up the runs whose completion was not delivered yet. */
function callerOwnedCompletionsFor(owner: object, ctx: Pick<ExtensionContext, "sessionManager">, pi: Pick<ExtensionAPI, "appendEntry" | "events">, restore = false): CallerOwnedWebCompletions | undefined {
	const parentSessionFile = ctx.sessionManager.getSessionFile();
	const parentSessionId = ctx.sessionManager.getSessionId();
	if (!parentSessionFile || !parentSessionId) return undefined;
	const state = hostState(owner);
	let completions = state.completions.get(parentSessionFile);
	if (!completions) {
		completions = createCallerOwnedWebCompletions({
			parentSessionFile,
			parentSessionId,
			events: pi.events,
			appendEntry: (customType, data) => { pi.appendEntry(customType, data); },
			delivered: deliveredCallerCompletions(ctx.sessionManager.getEntries()),
		}, { restore });
		state.completions.set(parentSessionFile, completions);
	}
	return completions;
}

/** A PI WEB parent opened or reloaded: emit the completions of its caller-owned runs it has not delivered yet, now or once they end. */
export function restoreCallerOwnedWebCompletions(owner: object, ctx: Pick<ExtensionContext, "sessionManager">, pi: Pick<ExtensionAPI, "appendEntry" | "events">): void {
	try {
		if (!piWebDaemonForLaunch() || isWebChildSession(ctx)) return;
		callerOwnedCompletionsFor(owner, ctx, pi, true);
	} catch (error) {
		console.error("[pi-subagents] Could not restore the completions of caller-owned PI WEB children:", error);
	}
}

/** Whether `runId` is a caller-owned run of a PI WEB child that this extension instance started or restored. */
export function isCallerOwnedWebRun(owner: object, runId: string): boolean {
	return [...hostState(owner).completions.values()].some((completions) => completions.owns(runId));
}

export function webChildLedger(sessionId: string): WebChildLedger | undefined {
	return readWebChildLedger(sessionId);
}

/** The parent session closes or reloads: stop observing its children; none is aborted, they keep running as PI WEB sessions. */
export async function disposeWebChildSessions(owner: object, ctx: Pick<ExtensionContext, "sessionManager"> & Partial<Pick<ExtensionContext, "ui">>): Promise<void> {
	const state = hosts.get(owner);
	const factories = [...(state?.factories.values() ?? [])];
	state?.factories.clear();
	for (const completions of state?.completions.values() ?? []) completions.dispose();
	state?.completions.clear();
	const problems: string[] = [];
	const results = await Promise.allSettled(factories.map((factory) => factory.dispose()));
	for (const result of results) if (result.status === "rejected") problems.push(String(result.reason));
	if (problems.length) {
		const message = `PI WEB child cleanup: ${problems.join("; ")}. Sessions were preserved. Check children by session id.`;
		console.error("[pi-subagents]", message);
		try { ctx.ui?.notify(message, "error"); } catch { /* diagnostics remain available */ }
	}
}
