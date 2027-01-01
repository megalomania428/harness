/**
 * `/subagents-web` – text-mode management of PI WEB hosted children from the
 * browser chat, without a model turn. Launch with `/run <agent> <task>`; this
 * command diagnoses, inspects and controls the children it launched. The
 * orchestrator's continuation of an idle child shares the same addressing.
 */
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { fileGone, isMissingFile, runFile, sharedWaits } from "../shared/durable-files.ts";
import { SLASH_TEXT_RESULT_TYPE } from "../shared/types.ts";
import { isWebChildSession } from "./companion.ts";
import { queueWebChildInput } from "./child-session-factory.ts";
import { detectPiWebDaemon, piWebErrorText, type PiWebDaemon } from "./daemon.ts";
import { findWebChildren, releaseWebChildClaim, stopWebChildByLedger, webChildLedger, webChildLedgersForParent, webChildStopAddresses } from "./host-integration.ts";
import { findWebChildLedgers, findWebChildPolicyEntry, readWebSessionEntries, unreadLedgersNote, verifyWebChildPolicy, webChildLedgerDir, type WebChildLedger, type WebChildLedgerProblem } from "./policy.ts";
import { addWebChildPendingRequest, cancelWebChildRequest, postWebChildRequest, releaseWebChildChannel, webChildBusyText, webChildChannel, webChildRequestText, type WebChildEvent, type WebChildPendingRequest, type WebChildTurnOutcome, type WebChildTurnSettledEvent } from "./registry.ts";
import { readLiveWebChildActivity, webChildOpenToolCalls, webChildRunActivity } from "./activity.ts";
import { formatRunActivity, type RunActivity } from "../runs/shared/run-activity.ts";
import { formatSessionTurns, readSessionTurns, sessionTurnsLimit, type SessionTurns, type SessionTurnsOptions } from "../runs/shared/session-turns.ts";

export const WEB_SLASH_USAGE = [
	"Usage: /subagents-web <command> [arguments]",
	"  doctor                     check PI WEB hosting",
	"  status [child]             list this session's children, or one child's state",
	"  steer <child> <message>    steer a running child turn",
	"  follow-up <child> <message> queue a follow-up for a running turn, or start a new turn of an idle child",
	"  abort <child>              abort the child's current turn; the child stays usable",
	"  stop <child>               terminal stop: abort, close the runtime and refuse further turns",
	"  result <child>             show the child's last assistant answer",
	"  reconnect <child>          reopen the child in PI WEB and re-check its contract",
	"A child is addressed by its session id (or a unique prefix) or by its run id. Launch children with /run <agent> <task>.",
].join("\n");

function send(pi: ExtensionAPI, text: string): void {
	pi.sendMessage({ customType: SLASH_TEXT_RESULT_TYPE, content: text, display: true });
}

/** The child of this parent `reference` names: its session id, any of its run ids or a unique session id prefix. */
export function resolveLedger(ctx: Pick<ExtensionContext, "sessionManager">, reference: string): WebChildLedger {
	const value = reference.trim();
	const { matches, problems } = findWebChildLedgers(ctx.sessionManager.getSessionFile(), value);
	if (matches.length === 0) throw new Error(`No PI WEB child of this session matches '${value}'.${unreadLedgersNote(problems)}`);
	if (matches.length > 1) throw new Error(`'${value}' matches several children: ${matches.map((ledger) => ledger.sessionId).join(", ")}.`);
	return matches[0]!;
}

/** The answer of a turn that is over: the turn stands when its answer cannot be read back. */
function finishedAnswerText(ledger: WebChildLedger): string | undefined {
	try {
		return lastAssistantText(ledger);
	} catch (error) {
		return `(the answer could not be read: ${error instanceof Error ? error.message : String(error)})`;
	}
}

/** The child's last answer; throws when a damaged line may hold a later one. */
function lastAssistantText(ledger: WebChildLedger): string | undefined {
	const damagedLine = Symbol("damaged line");
	let text: string | undefined;
	let hasPolicy = false;
	let damaged = false;
	for (const value of readWebSessionEntries(ledger.sessionFile, damagedLine)) {
		if (value === damagedLine) damaged = true;
		if (!value || typeof value !== "object") continue;
		const entry = value as { type?: string; customType?: string; message?: { role?: string; content?: unknown } };
		const data = findWebChildPolicyEntry([entry], ledger.digest);
		if (data !== undefined && "policy" in verifyWebChildPolicy(data)) {
			hasPolicy = true;
			text = undefined;
			damaged = false;
			continue;
		}
		if (!hasPolicy || entry.type !== "message" || entry.message?.role !== "assistant") continue;
		const content = entry.message.content;
		const parts = typeof content === "string" ? [content] : Array.isArray(content)
			? content.flatMap((part) => (part as { type?: string; text?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string" ? [(part as { text: string }).text] : [])
			: [];
		if (!parts.join("").trim()) continue;
		text = parts.join("\n");
		damaged = false;
	}
	if (hasPolicy && damaged) throw new Error(`the session file is damaged, a line that may hold the last answer is not JSON: ${ledger.sessionFile}`);
	return text;
}

export interface WebChildContinuation {
	ledger: WebChildLedger;
	outcome: WebChildTurnOutcome;
	queued?: boolean;
	/** The new turn of an asynchronous child was accepted; its outcome reaches the parent as a completion notice. */
	started?: boolean;
	error?: string;
	/** The child's last assistant answer after a completed turn. */
	text?: string;
}

/**
 * Continue an idle child of this parent with a new turn in its own session and
 * wait for the outcome of that turn. Upstream resume relaunches a finished run
 * and stays refused in PI WEB; this is the explicit continuation of a hosted
 * child the orchestrator reaches through `subagent({ action: "steer" })`.
 */
export async function continueWebChild(ctx: ExtensionContext, reference: string, message: string, signal?: AbortSignal, allowIdle = true, releaseClaim?: (childSessionId: string) => void): Promise<WebChildContinuation> {
	if (signal?.aborted) throw new Error("The continuation was cancelled before it started.");
	const daemon = detectPiWebDaemon();
	if (!daemon) throw new Error("Not running inside a PI WEB session daemon.");
	const ledger = resolveLedger(ctx, reference);
	if (webChildLedger(ledger.sessionId)?.terminated) throw new Error(`Child ${ledger.sessionId} was stopped; it accepts no input.`);
	const route = (action: string) => `/sessions/${encodeURIComponent(ledger.sessionId)}/${action}`;
	const channel = webChildChannel(ledger.sessionId);
	let sent = false;
	let cancellationConfirmed = false;
	let pending: WebChildPendingRequest | undefined;
	let withdraw: (() => void) | undefined;
	let unobserve: (() => void) | undefined;
	let listener: ((event: WebChildEvent) => void) | undefined;
	let rejectCancelled!: (error: Error) => void;
	const cancelled = new Promise<never>((_resolve, reject) => { rejectCancelled = reject; });
	cancelled.catch(() => undefined);
	const abort = async () => {
		if (pending && cancelWebChildRequest(ledger.sessionId, pending.id)) {
			cancellationConfirmed = true;
			return;
		}
		const response = await daemon.request("POST", route("abort"), { cwd: ledger.cwd });
		if (response.status !== 200) throw new Error(`The continuation cancellation failed: ${piWebErrorText(response)}`);
		channel.companion?.noteAbort(pending?.id);
		cancellationConfirmed = true;
	};
	let cancellation: Promise<void> | undefined;
	const onAbort = () => {
		if (sent && pending) pending.cancelled = true;
		else withdraw?.();
		if (sent) void (cancellation ??= abort()).then(
			() => rejectCancelled(new Error("The continuation was cancelled.")),
			(error) => rejectCancelled(new Error(`The continuation cancellation failed: ${error instanceof Error ? error.message : String(error)}`)),
		);
		else rejectCancelled(new Error("The continuation was cancelled."));
	};
	signal?.addEventListener("abort", onAbort, { once: true });
	const wait = <T>(promise: Promise<T>): Promise<T> => Promise.race([promise, cancelled]);
	try {
		if (signal?.aborted) onAbort();
		const opened = await wait(daemon.request("GET", `${route("status")}?cwd=${encodeURIComponent(ledger.cwd)}`));
		if (opened.status !== 200) throw new Error(`PI WEB could not open child ${ledger.sessionId}: ${piWebErrorText(opened)}`);
		const deadline = Date.now() + 30_000;
		while (!channel.companion && Date.now() < deadline) await wait(new Promise((resolve) => setTimeout(resolve, 200)));
		const companion = channel.companion;
		if (!companion) throw new Error(`Child ${ledger.sessionId} did not restore its agent contract; is pi-subagents installed in the daemon profile?`);
		if (companion.state.kind === "failed") throw new Error(`Child ${ledger.sessionId} is locked: ${companion.state.reason}`);
		if (!companion.isIdle()) {
			if (signal?.aborted) throw new Error("The continuation was cancelled.");
			// From here the correlated sender alone owns cancellation and its result.
			signal?.removeEventListener("abort", onAbort);
			releaseClaim?.(ledger.sessionId);
			await queueWebChildInput(daemon, ledger.sessionId, ledger.cwd, message, "steer", signal);
			return { ledger, outcome: "completed", queued: true };
		}
		if (!allowIdle) throw new Error("The child is idle; steeringRecovery:false disables continuation.");
		if ((webChildLedger(ledger.sessionId) ?? ledger).mode === "async") {
			// The parent does not wait for an asynchronous child: PI WEB wakes it with the child's notice.
			signal?.removeEventListener("abort", onAbort);
			releaseClaim?.(ledger.sessionId);
			await queueWebChildInput(daemon, ledger.sessionId, ledger.cwd, message, "followUp", signal);
			return { ledger, outcome: "completed", started: true };
		}
		const id = randomUUID();
		const settled = new Promise<{ outcome: WebChildTurnOutcome; error?: string }>((resolve, reject) => {
			listener = (event) => {
				if (event.type === "session_shutdown") {
					reject(new Error(`The child runtime closed (${String(event.reason ?? "shutdown")}).`));
					return;
				}
				const requestIds = event.requestIds;
				if (!Array.isArray(requestIds) || !requestIds.includes(id)) return;
				if (event.type === "pi_subagents_turn_settled") {
					const done = event as WebChildTurnSettledEvent;
					resolve({ outcome: done.outcome, ...(done.error ? { error: done.error } : {}) });
				}
			};
		});
		settled.catch(() => undefined);
		channel.listeners.add(listener!);
		// Register before sending; only correlated companion outcomes settle this request.
		pending = { id, text: webChildRequestText(id, message) };
		withdraw = addWebChildPendingRequest(ledger.sessionId, pending);
		const observing = daemon.observe(ledger.sessionId);
		observing.then((dispose) => { if (signal?.aborted) dispose(); }, () => undefined);
		unobserve = await wait(observing);
		if (signal?.aborted) throw new Error("The continuation was cancelled.");
		sent = true;
		const promptText = pending.text;
		await wait(postWebChildRequest(ledger.sessionId, id, async () => {
			const posted = await daemon.request("POST", route("prompt"), { cwd: ledger.cwd, text: promptText, streamingBehavior: "steer" });
			if (posted.status !== 200) throw new Error(`PI WEB prompt failed: ${piWebErrorText(posted)}`);
		}));
		const result = await wait(settled);
		if (cancellation) {
			await cancellation;
			throw new Error("The continuation was cancelled.");
		}
		const text = result.outcome === "completed" ? finishedAnswerText(ledger) : undefined;
		return { ledger, ...result, ...(text !== undefined ? { text } : {}) };
	} catch (error) {
		// Neither an outcome nor a transport error may hide a pending abort error.
		if (cancellation) await cancellation;
		if (sent && pending) cancelWebChildRequest(ledger.sessionId, pending.id);
		throw error;
	} finally {
		signal?.removeEventListener("abort", onAbort);
		if (pending) channel.companion?.releaseRequest(pending.id, cancellationConfirmed ? "aborted" : "failed", "The continuation ended before its claimed turn settled.");
		if (listener) channel.listeners.delete(listener);
		if (!sent || !pending?.cancelled) withdraw?.();
		unobserve?.();
		releaseWebChildChannel(ledger.sessionId);
	}
}

export interface WebChildStatus {
	text: string;
	activity: RunActivity;
}

/** The status of one child; a closed child is reported from its files, since GET status would open its runtime. */
export async function webChildRunStatus(daemon: Pick<PiWebDaemon, "request">, ledger: WebChildLedger): Promise<WebChildStatus> {
	const companion = webChildChannel(ledger.sessionId).companion;
	const contract = companion ? (companion.state.kind === "ready" ? "restored" : `locked (${companion.state.reason})`) : "not loaded";
	// The runtime of an open child runs in this process: what it saw counts over the file.
	const live = readLiveWebChildActivity(ledger.sessionId);
	const { record } = live;
	const activityProblem = "error" in live ? `; activity file unreadable: ${live.error instanceof Error ? live.error.message : String(live.error)}` : "";
	const lastTurn = ledger.lastTurn ? `; last turn ${ledger.lastTurn.outcome} at ${ledger.lastTurn.at}` : "";
	const task = `${ledger.sessionId} ${ledger.agent} (run ${ledger.runId}${ledger.mode === "async" ? ", tracked" : ""}): task ${ledger.state}${ledger.terminated ? ", stopped" : ""}${lastTurn}`;
	const lastError = ledger.error ? `; last error: ${ledger.error}` : "";
	const report = (session: RunActivity["session"], text: string): WebChildStatus => {
		const activity = webChildRunActivity(ledger, session, record);
		return { text: `${text}; activity: ${formatRunActivity(activity)}${activityProblem}`, activity };
	};
	if (!companion) return report("closed", `${task}; session closed; contract ${contract}${lastError}`);
	const response = await daemon.request("GET", `/sessions/${encodeURIComponent(ledger.sessionId)}/status?cwd=${encodeURIComponent(ledger.cwd)}`);
	if (response.status !== 200) return report(undefined, `${ledger.sessionId} ${ledger.agent}: ${ledger.state}; PI WEB: ${piWebErrorText(response)}`);
	const body = response.body as { isStreaming?: boolean; isCompacting?: boolean; pendingMessageCount?: number; messageCount?: number };
	const session = body.isStreaming ? "running" : body.isCompacting ? "compacting" : "idle";
	return report(session, `${task}; session ${session}, ${body.messageCount ?? 0} messages, ${body.pendingMessageCount ?? 0} queued; contract ${contract}${lastError}`);
}

function matchingLedgers(ctx: Pick<ExtensionContext, "sessionManager">, reference: string): WebChildLedger[] {
	return findWebChildLedgers(ctx.sessionManager.getSessionFile(), reference).matches;
}

/** What an answer that found no run adds in PI WEB: the child ledgers that could not be read; empty without any. */
export function unreadWebChildrenNote(ctx: Pick<ExtensionContext, "sessionManager">): string {
	const problems: WebChildLedgerProblem[] = [];
	webChildLedgersForParent(ctx, problems);
	return unreadLedgersNote(problems);
}

/** The status of the PI WEB child of this parent that `reference` names; undefined when it names none. */
export async function webChildStatus(ctx: ExtensionContext, reference: string): Promise<WebChildStatus | undefined> {
	const daemon = detectPiWebDaemon();
	if (!daemon || !reference.trim() || matchingLedgers(ctx, reference).length === 0) return undefined;
	return webChildRunStatus(daemon, resolveLedger(ctx, reference));
}

/** One status line per PI WEB child of this parent; empty outside PI WEB or without children. */
export async function webChildrenStatusLines(ctx: ExtensionContext): Promise<string[]> {
	const daemon = detectPiWebDaemon();
	if (!daemon) return [];
	const problems: WebChildLedgerProblem[] = [];
	// The reads of all children share one ladder: each status reads its files before it first waits.
	const statuses = sharedWaits(() => webChildLedgersForParent(ctx, problems).map((ledger) => webChildRunStatus(daemon, ledger)));
	const lines = (await Promise.all(statuses)).map((status) => status.text);
	return problems.length > 0 ? [...lines, unreadLedgersNote(problems).trim()] : lines;
}

/** `view: "turns"` of the PI WEB child of this parent that `reference` names; undefined when it names none. */
export function webChildTurns(ctx: Pick<ExtensionContext, "sessionManager">, reference: string, turns: unknown): { text: string; turns: SessionTurns } | undefined {
	if (!reference.trim() || matchingLedgers(ctx, reference).length === 0) return undefined;
	const ledger = resolveLedger(ctx, reference);
	const limit = sessionTurnsLimit(turns);
	const companion = webChildChannel(ledger.sessionId).companion;
	let active: SessionTurnsOptions["active"];
	let note = "";
	if (companion && !companion.isIdle()) {
		const live = readLiveWebChildActivity(ledger.sessionId);
		const { record } = live;
		// The turns stay readable without the file and say why a call may not show as running.
		if ("error" in live) note = `\nActivity file unreadable: only the calls this process saw are shown as running (${live.error instanceof Error ? live.error.message : String(live.error)}).`;
		active = { runId: ledger.runId, openToolCalls: webChildOpenToolCalls(ledger, "running", record) };
	}
	// Only the runs its ledger took name turns: a resume whose ledger write failed left its policy behind.
	const runIds = [...(ledger.runIds ?? []), ledger.runId];
	const result = readSessionTurns(ledger.sessionFile, { limit, runIds, ...(active ? { active } : {}) });
	return { text: `Child: ${ledger.sessionId} ${ledger.agent}${note}\n${formatSessionTurns(result)}`, turns: result };
}

const WEB_CHILDREN_LIST_LIMIT = 10;

type WebChildResumability = { state: "resumable" } | { state: "not-resumable"; reason: string; running?: boolean };

/** Whether a child of this parent takes a resume, judged without opening its session: a closed child is idle. */
export function webChildResumability(ledger: WebChildLedger): WebChildResumability {
	if (ledger.terminated) return { state: "not-resumable", reason: `stopped (${ledger.terminated.reason})` };
	try {
		if (!runFile("check the session file", ledger.sessionFile, () => fs.lstatSync(ledger.sessionFile)).isFile()) return { state: "not-resumable", reason: `session file is not a regular file: ${ledger.sessionFile}` };
	} catch (error) {
		return {
			state: "not-resumable",
			reason: isMissingFile(error) ? `session file is missing: ${ledger.sessionFile}` : `session file cannot be inspected: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	const companion = webChildChannel(ledger.sessionId).companion;
	releaseWebChildChannel(ledger.sessionId);
	if (companion?.state.kind === "failed") return { state: "not-resumable", reason: `locked (${companion.state.reason})` };
	if (companion && (!companion.isIdle() || companion.hasPendingMessages())) return { state: "not-resumable", reason: "running – use steer", running: true };
	return { state: "resumable" };
}

/** Why `action: "resume"` refuses a child of this parent, or undefined when the child takes it. */
export function webChildResumeRefusal(ledger: WebChildLedger): string | undefined {
	const resumability = webChildResumability(ledger);
	if (resumability.state === "resumable") return undefined;
	return resumability.running ? webChildBusyText(ledger.sessionId) : `Child ${ledger.sessionId} cannot be resumed: ${resumability.reason}.`;
}

/** `children.list` of a PI WEB parent: its children, the latest updated first, each resumable or not with the reason. */
export function webChildrenListText(ctx: Pick<ExtensionContext, "sessionManager">): string {
	const problems: WebChildLedgerProblem[] = [];
	const children = sharedWaits(() => webChildLedgersForParent(ctx, problems).reverse()
		.map((ledger) => ({ ledger, resumability: webChildResumability(ledger) })));
	const unread = unreadLedgersNote(problems);
	if (children.length === 0) return `No PI WEB children in the active parent session.${unread}`;
	const listed = children.slice(0, WEB_CHILDREN_LIST_LIMIT);
	if (!listed.some((child) => child.resumability.state === "resumable")) {
		const resumable = children.slice(WEB_CHILDREN_LIST_LIMIT).find((child) => child.resumability.state === "resumable");
		if (resumable) listed[WEB_CHILDREN_LIST_LIMIT - 1] = resumable;
	}
	return [
		`PI WEB children (up to ${WEB_CHILDREN_LIST_LIMIT}; latest updated first, with a resumable child kept when available):`,
		...listed.flatMap(({ ledger, resumability }) => [
			`- ${ledger.sessionId} | ${ledger.agent} | run ${ledger.runId} | ${ledger.state} | ${ledger.updatedAt}`,
			resumability.state === "resumable" ? "  resumability: resumable" : `  resumability: not resumable (${resumability.reason})`,
			...(resumability.state === "resumable" ? [`  resume: subagent({ action: "resume", id: "${ledger.sessionId}", message: "..." })`] : []),
		]),
		...(unread ? [unread.trim()] : []),
	].join("\n");
}

async function abortChildTurn(daemon: PiWebDaemon, ledger: WebChildLedger): Promise<void> {
	const channel = webChildChannel(ledger.sessionId);
	const companion = channel.companion;
	const requestIds = [...new Set([
		...(companion?.currentRequestIds() ?? []),
		...channel.pending.map((request) => request.id),
	])];
	const response = await daemon.request("POST", `/sessions/${encodeURIComponent(ledger.sessionId)}/abort`, { cwd: ledger.cwd });
	if (response.status !== 200) throw new Error(`PI WEB abort failed: ${piWebErrorText(response)}`);
	for (const id of requestIds) {
		if (!cancelWebChildRequest(ledger.sessionId, id)) companion?.noteAbort(id);
	}
}

/** Abort the current turn of the PI WEB child `reference` names, as `/subagents-web abort` does; undefined when it names none. */
export async function abortWebChildTurn(ctx: ExtensionContext, reference: string): Promise<string | undefined> {
	const daemon = detectPiWebDaemon();
	if (!daemon || !reference.trim() || matchingLedgers(ctx, reference).length === 0) return undefined;
	const ledger = resolveLedger(ctx, reference);
	await abortChildTurn(daemon, ledger);
	return `Aborted the current turn of child ${ledger.sessionId}; the session stays usable.`;
}

export async function runWebSlashCommand(pi: ExtensionAPI, owner: object, args: string, ctx: ExtensionContext): Promise<string> {
	const trimmed = args.trim();
	const space = trimmed.indexOf(" ");
	const command = space === -1 ? trimmed : trimmed.slice(0, space);
	const rest = space === -1 ? "" : trimmed.slice(space + 1).trim();
	if (!command || command === "help") return WEB_SLASH_USAGE;
	if (isWebChildSession(ctx)) return "This is a PI WEB hosted child session; manage it from its parent session.";
	const daemon = detectPiWebDaemon();
	if (command === "doctor") {
		if (!daemon) return "Not running inside a PI WEB session daemon: PI WEB hosting is off and pi-subagents behaves as upstream.";
		const lines = [`PI WEB session daemon: ${daemon.endpoint.kind === "socket" ? daemon.endpoint.socketPath : `${daemon.endpoint.host}:${daemon.endpoint.port}`} (data dir ${daemon.dataDir})`];
		try {
			const runtime = await daemon.runtime();
			lines.push(`pi-web ${runtime.runtimeVersion}, Pi ${runtime.piVersion}: supported`);
			lines.push("Children: ready session files that PI WEB opens as sessions of its daemon; they appear under this session at once.");
		} catch (error) {
			lines.push(`Unsupported: ${error instanceof Error ? error.message : String(error)}`);
		}
		const parentFile = ctx.sessionManager.getSessionFile();
		try {
			lines.push(parentFile && !fileGone(parentFile) ? `Parent session file: ${parentFile}` : "Parent session file: not written yet (the first message or child writes it)");
		} catch (error) {
			lines.push(`Parent session file: ${error instanceof Error ? error.message : String(error)}`);
		}
		lines.push(`Child ledger: ${webChildLedgerDir()}`);
		lines.push("The companion must be installed globally in the daemon's agent profile; children of a profile without it refuse to start.");
		return lines.join("\n");
	}
	if (!daemon) return "Not running inside a PI WEB session daemon.";
	if (command === "status") {
		if (rest) return (await webChildRunStatus(daemon, resolveLedger(ctx, rest))).text;
		const lines = await webChildrenStatusLines(ctx);
		return lines.length > 0 ? lines.join("\n") : "This session has no PI WEB children.";
	}
	const firstSpace = rest.indexOf(" ");
	const reference = firstSpace === -1 ? rest : rest.slice(0, firstSpace);
	const message = firstSpace === -1 ? "" : rest.slice(firstSpace + 1).trim();
	if (!reference) return WEB_SLASH_USAGE;
	if (command === "stop") {
		// A ledger directory that cannot be listed is among the problems; the session headers still give addresses.
		const problems: string[] = [];
		const addresses = webChildStopAddresses(ctx, problems);
		const run = addresses.find((entry) => entry.runId === reference || entry.runIds?.includes(reference) === true);
		const exact = addresses.filter((entry) => entry.sessionId === (run?.sessionId ?? reference));
		const matches = exact.length ? exact : addresses.filter((entry) => entry.sessionId.startsWith(reference));
		if (matches.length !== 1) throw new Error(matches.length ? "The child reference is ambiguous." : `No PI WEB child of this session matches '${reference}'.${problems.length > 0 ? ` ${problems.join("; ")}.` : ""}`);
		const address = matches[0]!;
		const live = findWebChildren(owner, address.sessionId)[0];
		const reason = message || "stopped from /subagents-web";
		if (live) await live.session.stop(reason);
		else await stopWebChildByLedger(address, reason);
		return `Stopped child ${address.sessionId}: its runtime is closed and it refuses further turns.`;
	}
	const ledger = resolveLedger(ctx, reference);
	const post = async (action: string, body: Record<string, unknown>): Promise<void> => {
		const response = await daemon.request("POST", `/sessions/${encodeURIComponent(ledger.sessionId)}/${action}`, { cwd: ledger.cwd, ...body });
		if (response.status !== 200) throw new Error(`PI WEB ${action} failed: ${piWebErrorText(response)}`);
	};
	switch (command) {
		case "steer":
		case "follow-up": {
			if (!message) return WEB_SLASH_USAGE;
			if (webChildLedger(ledger.sessionId)?.terminated) return `Child ${ledger.sessionId} was stopped; it accepts no input.`;
			const opened = await daemon.request("GET", `/sessions/${encodeURIComponent(ledger.sessionId)}/status?cwd=${encodeURIComponent(ledger.cwd)}`);
			if (opened.status !== 200) throw new Error(`PI WEB could not open child: ${piWebErrorText(opened)}`);
			const channel = webChildChannel(ledger.sessionId);
			const deadline = Date.now() + 30_000;
			while (!channel.companion && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 200));
			const companion = channel.companion;
			if (!companion) throw new Error(`Child ${ledger.sessionId} did not restore its agent contract.`);
			if (companion.state.kind === "failed") throw new Error(`Child ${ledger.sessionId} is locked: ${companion.state.reason}`);
			const running = !companion.isIdle();
			if (command === "steer" && !running) return `Child ${ledger.sessionId} is not running a turn; there is nothing to steer. Use follow-up to start a new turn.`;
			// The request is registered first, so the companion records the outcome
			// of the turn that carries it in the child ledger.
			const id = randomUUID();
			const transportText = webChildRequestText(id, message);
			const pending = { id, text: transportText, cancelled: false };
			const withdraw = addWebChildPendingRequest(ledger.sessionId, pending);
			let listener!: (event: WebChildEvent) => void;
			const claimed = new Promise<void>((resolve, reject) => {
				listener = (event) => {
					if (event.type === "session_shutdown") {
						reject(new Error("The child runtime closed before accepting the input."));
						return;
					}
					if (!Array.isArray(event.requestIds) || !event.requestIds.includes(id)) return;
					if (event.type === "pi_subagents_turn_claimed") resolve();
					else if (event.type === "pi_subagents_turn_settled") reject(new Error(String(event.error ?? "the child refused the input")));
				};
			});
			claimed.catch(() => undefined);
			channel.listeners.add(listener);
			releaseWebChildClaim(owner, ctx, ledger.sessionId);
			try {
				await postWebChildRequest(ledger.sessionId, id, () => post("prompt", running ? { text: transportText, streamingBehavior: command === "steer" ? "steer" : "followUp" } : { text: transportText }));
				await claimed;
			} catch (error) {
				cancelWebChildRequest(ledger.sessionId, id);
				throw error;
			} finally {
				channel.listeners.delete(listener);
				if (!pending.cancelled) withdraw();
			}
			if (running) return `Queued ${command} for child ${ledger.sessionId}.`;
			return `Started a new turn of child ${ledger.sessionId}; see /subagents-web status ${ledger.sessionId} and /subagents-web result ${ledger.sessionId}.`;
		}
		case "abort": {
			await abortChildTurn(daemon, ledger);
			return `Aborted the current turn of child ${ledger.sessionId}; the session stays usable.`;
		}
		case "result": {
			const text = lastAssistantText(ledger);
			const structured = webChildLedger(ledger.sessionId)?.structuredOutput;
			const structuredText = structured ? `\n\nStructured output (${structured.at}):\n\n\`\`\`json\n${JSON.stringify(structured.value, null, 2)}\n\`\`\`` : "";
			if (!text && !structuredText) return `Child ${ledger.sessionId} has no saved assistant answer yet.`;
			return `## Result of ${ledger.agent} (${ledger.sessionId})\n\n${text ?? "(no assistant text)"}${structuredText}`;
		}
		case "reconnect": {
			const fresh = webChildLedger(ledger.sessionId) ?? ledger;
			if (fresh.terminated) return `Child ${ledger.sessionId} was stopped; reconnect is not possible.`;
			const opened = await daemon.request("GET", `/sessions/${encodeURIComponent(fresh.sessionId)}/status?cwd=${encodeURIComponent(fresh.cwd)}`);
			if (opened.status !== 200) return `PI WEB could not open child ${fresh.sessionId}: ${piWebErrorText(opened)}`;
			const deadline = Date.now() + 30_000;
			while (!webChildChannel(fresh.sessionId).companion && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 200));
			return (await webChildRunStatus(daemon, fresh)).text;
		}
		default:
			return `Unknown /subagents-web command '${command}'.\n${WEB_SLASH_USAGE}`;
	}
}

export function registerWebSlashCommands(pi: ExtensionAPI, owner: object): void {
	pi.registerCommand("subagents-web", {
		description: "PI WEB hosted children: doctor, status, steer, follow-up, abort, stop, result, reconnect",
		handler: async (args, ctx) => {
			let text: string;
			try {
				text = await runWebSlashCommand(pi, owner, args, ctx);
			} catch (error) {
				text = `/subagents-web failed: ${error instanceof Error ? error.message : String(error)}`;
			}
			send(pi, text);
		},
	});
}
