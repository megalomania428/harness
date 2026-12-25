import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ChildSupervisorMetadata } from "../runs/shared/child-runtime-config.ts";
import { INTERCOM_DETACH_REQUEST_EVENT, POLL_INTERVAL_MS, SUBAGENT_PEER_MESSAGE_EVENT, SUBAGENT_PEER_REPLY_EVENT, SUBAGENT_PEER_REQUEST_EVENT, SUBAGENT_SUPERVISOR_REQUEST_EVENT, TEMP_ROOT_DIR, type ControlEvent, type IntercomEventBus, type SubagentState } from "../shared/types.ts";
import { writeAtomicJson } from "../shared/atomic-json.ts";
import { shouldUseNativeFsWatch } from "../shared/watch-strategy.ts";
import { ensureSessionFileWritten, peerSenderLines, verifyPeerSender, type PeerSender } from "./peer-sender.ts";
import {
	isPeerNoteLevel,
	PEER_NOTE_ENTRY_TYPE,
	PEER_REQUEST_MESSAGE_TYPE,
	type PeerNoteEntryData,
	type PeerNoteLevel,
	SUPERVISOR_REQUEST_MESSAGE_TYPE,
	SUPERVISOR_REPLY_ENTRY_TYPE,
	supervisorReplyHint,
	type SupervisorReason,
	type SupervisorReplyEntryData,
} from "./supervisor-ui.ts";

const SUPERVISOR_CHANNEL_ROOT = path.join(TEMP_ROOT_DIR, "supervisor-channels");
const REQUESTS_DIR = "requests";
const REPLIES_DIR = "replies";
export const NATIVE_SUPERVISOR_TOOL_NAME = "subagent_supervisor";
const MAX_MESSAGE_BYTES = 64 * 1024;
const DEFAULT_ASK_TIMEOUT_MS = 10 * 60 * 1000;
const CHANNEL_POLL_MS = Math.min(POLL_INTERVAL_MS, 500);
const CHANNEL_SAFETY_POLL_MS = 5000;
// As often as a child waiting for its supervisor's reply looks.
const PEER_REPLY_POLL_MS = 250;
const STALE_EMPTY_CHANNEL_AGE_MS = 60 * 1000;
const STALE_EMPTY_CHANNEL_CLEANUP_INTERVAL_MS = 60 * 1000;
const MAX_SUPERVISOR_REQUEST_CORRELATIONS = 256;
const SUPERVISOR_REQUEST_CORRELATION_RETENTION_MS = 10 * 60 * 1000;

export type SupervisorRequestState = "pending" | "resolved" | "unknown";

/** Called after a child wrote a supervisor request that waits for a reply. */
export type SupervisorRequestObserver = (request: { id: string; reason: SupervisorReason }) => void;

let supervisorRequestObserver: SupervisorRequestObserver | undefined;
let lastPeerRequestCreatedAt = 0;

/** The host of this child session wants to learn of its waiting requests; `undefined` removes the observer. */
export function setSupervisorRequestObserver(observer: SupervisorRequestObserver | undefined): void {
	supervisorRequestObserver = observer;
}

interface SupervisorRequest {
	type: "subagent.supervisor.request";
	id: string;
	createdAt: number;
	expiresAt?: number;
	reason: SupervisorReason;
	message: string;
	expectsReply: boolean;
	orchestratorTarget?: string;
	orchestratorSessionId?: string;
	runId: string;
	agent: string;
	childIndex: number;
	toolCallId?: string;
	childTarget?: string;
	interview?: unknown;
	/** A peer request names its sender's session file here; nothing else it says of its sender is read. */
	sender?: unknown;
	/** The sender the receiver read from session file headers. */
	peer?: PeerSender;
	/** What a peer's code sends besides its text (RPC `peerMessage`, `peerNote`); read only with `sender`. */
	peerDelivery?: PeerDelivery;
}

interface PendingSupervisorRequest extends SupervisorRequest {
	channelDir: string;
	requestFile: string;
}

interface SupervisorRequestCorrelation {
	request: PendingSupervisorRequest;
	state: Exclude<SupervisorRequestState, "unknown">;
	updatedAt: number;
}

interface SupervisorReply {
	type: "subagent.supervisor.reply";
	requestId: string;
	createdAt: number;
	message: string;
	/** Set on the refusal of a peer request whose sender could not be verified. */
	refused?: true;
}

interface ContactSupervisorParams {
	reason: SupervisorReason;
	message?: string;
	interview?: unknown;
}

interface IntercomParams {
	action: "list" | "pending" | "status" | "reply";
	to?: string;
	message?: string;
	replyTo?: string;
}

type SupervisorWatch = (filename: fs.PathLike, listener: fs.WatchListener<string>) => fs.FSWatcher;

interface NativeSupervisorChannelDeps {
	/** Owned live/final-drain mailboxes. Only a completed poll retires the snapshot, never a demand probe. */
	getChannelDirs?: () => { dirs: string[]; retire?: () => void };
	/** Retained scheduled states for the current runtime owner, never foreign owners. */
	getCurrentOwnerStates?: () => Iterable<SubagentState>;
	platform?: NodeJS.Platform;
	/** Whether a run without a native async job (a PI WEB hosted child) is caller-owned. */
	isCallerOwnedRun?: (runId: string) => boolean;
	watch?: SupervisorWatch;
	timers?: Pick<typeof globalThis, "setInterval" | "clearInterval" | "setImmediate" | "clearImmediate">;
}

const ContactSupervisorParamsSchema = Type.Object({
	reason: Type.String({ enum: ["need_decision", "interview_request", "progress_update"] }),
	message: Type.Optional(Type.String()),
	interview: Type.Optional(Type.Unsafe({ type: "object", additionalProperties: true })),
}, { additionalProperties: false });

const IntercomParamsSchema = Type.Object({
	action: Type.String({ enum: ["list", "pending", "status", "reply"] }),
	to: Type.Optional(Type.String()),
	message: Type.Optional(Type.String()),
	replyTo: Type.Optional(Type.String()),
}, { additionalProperties: false });

function safeSegment(value: string): string {
	return value.trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "unknown";
}

export function resolveSupervisorChannelDir(runId: string, agent: string, childIndex: number): string {
	return path.join(SUPERVISOR_CHANNEL_ROOT, `${safeSegment(runId)}-${safeSegment(agent)}-${childIndex}`);
}

export function ensureSupervisorChannelDir(channelDir: string): void {
	fs.mkdirSync(path.join(channelDir, REQUESTS_DIR), { recursive: true, mode: 0o700 });
	fs.mkdirSync(path.join(channelDir, REPLIES_DIR), { recursive: true, mode: 0o700 });
}

/** The channel of peer requests addressed to one session, under the common root. */
export function resolvePeerChannelDir(receiverSessionId: string): string {
	return path.join(SUPERVISOR_CHANNEL_ROOT, `peer-${safeSegment(receiverSessionId)}`);
}

/** What a request of a peer's code carries besides its text; an older receiver takes it as a progress update. */
export type PeerDelivery =
	| { kind: "message"; data?: unknown }
	| { kind: "note"; level: PeerNoteLevel; details?: string };

/** A question of a peer's code to the receiver's model, which answers it with `subagent_supervisor` `reply`. */
interface PeerAsk {
	reason: "need_decision" | "interview_request";
	interview?: unknown;
}

/** A request of this session's code for a peer: a message or note without a reply, or a question to its model. */
export type PeerRequestInput = { to: string; message: string } & ({ delivery: PeerDelivery } | { ask: PeerAsk });

/**
 * Queue a request of this session's code in the channel of the peer session `to` and answer its id.
 * Nothing waits: a closed session takes it when it opens again, unless it closed before Pi wrote its file.
 */
export function sendPeerRequest(input: PeerRequestInput & { senderFile: string }): string {
	const requestId = randomUUID();
	// Strictly increasing, so that a receiver taking several at once keeps the order they were sent in.
	lastPeerRequestCreatedAt = Math.max(Date.now(), lastPeerRequestCreatedAt + 1);
	const request = {
		type: "subagent.supervisor.request",
		id: requestId,
		createdAt: lastPeerRequestCreatedAt,
		reason: "ask" in input ? input.ask.reason : "progress_update",
		message: input.message,
		// A question has no `expiresAt`: it waits for its reply however long the receiver stays busy.
		expectsReply: "ask" in input,
		orchestratorSessionId: input.to,
		sender: { sessionFile: input.senderFile },
		...("ask" in input && input.ask.interview !== undefined ? { interview: input.ask.interview } : {}),
		...("delivery" in input ? { peerDelivery: input.delivery } : {}),
	};
	// Measured as `writeAtomicJson` writes the file.
	const serialized = JSON.stringify(request, null, 2);
	if (Buffer.byteLength(serialized, "utf-8") > MAX_MESSAGE_BYTES) throw new Error("Peer request is too large.");
	const channelDir = resolvePeerChannelDir(input.to);
	ensureSupervisorChannelDir(channelDir);
	writeAtomicJson(requestPath(channelDir, requestId), request);
	return requestId;
}

function parsePeerDelivery(value: unknown): PeerDelivery | undefined {
	if (!value || typeof value !== "object") return undefined;
	const delivery = value as Record<string, unknown>;
	if (delivery.kind === "message") {
		return { kind: "message", ...(delivery.data !== undefined ? { data: delivery.data } : {}) };
	}
	if (delivery.kind !== "note") return undefined;
	return {
		kind: "note",
		level: isPeerNoteLevel(delivery.level) ? delivery.level : "info",
		...(typeof delivery.details === "string" && delivery.details ? { details: delivery.details } : {}),
	};
}

function requestPath(channelDir: string, requestId: string): string {
	return path.join(channelDir, REQUESTS_DIR, `${safeSegment(requestId)}.json`);
}

function replyPath(channelDir: string, requestId: string): string {
	return path.join(channelDir, REPLIES_DIR, `${safeSegment(requestId)}.json`);
}

/** The reply in `file` to the request `requestId`; nothing while there is no such reply. */
function readPeerReply(file: string, requestId: string): SupervisorReply | undefined {
	// A stat while the reply is not there yet; the file is read only once it exists.
	if (!fs.existsSync(file)) return undefined;
	try {
		const parsed = JSON.parse(fs.readFileSync(file, "utf-8")) as Partial<SupervisorReply>;
		if (parsed.type !== "subagent.supervisor.reply" || parsed.requestId !== requestId || typeof parsed.message !== "string") return undefined;
		return parsed as SupervisorReply;
	} catch {
		return undefined;
	}
}

function reasonHeading(reason: SupervisorReason): string {
	if (reason === "interview_request") return "Subagent requests a structured supervisor interview.";
	if (reason === "progress_update") return "Subagent progress update.";
	return "Subagent needs a supervisor decision.";
}

function parseStructuredReply(message: string): { value?: unknown; error?: string } {
	const trimmed = message.trim();
	const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i)?.[1]?.trim();
	try {
		return { value: JSON.parse(fenced ?? trimmed) };
	} catch (error) {
		return { error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
	}
}

function askTimeoutMs(): number {
	const parsed = Number(process.env.PI_INTERCOM_ASK_TIMEOUT_MS);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_ASK_TIMEOUT_MS;
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new Error("Supervisor request cancelled."));
			return;
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		const cleanup = () => {
			if (timer) clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		};
		const onAbort = () => {
			cleanup();
			reject(new Error("Supervisor request cancelled."));
		};
		timer = setTimeout(() => {
			cleanup();
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

async function waitForReply(channelDir: string, requestId: string, deadline: number, signal?: AbortSignal): Promise<SupervisorReply> {
	const file = replyPath(channelDir, requestId);
	while (Date.now() <= deadline) {
		if (signal?.aborted) throw new Error("Supervisor request cancelled.");
		if (fs.existsSync(file)) {
			const parsed = JSON.parse(fs.readFileSync(file, "utf-8")) as Partial<SupervisorReply>;
			if (parsed.type === "subagent.supervisor.reply" && parsed.requestId === requestId && typeof parsed.message === "string") {
				return parsed as SupervisorReply;
			}
		}
		await delay(250, signal);
	}
	throw new Error("Timed out waiting for supervisor reply.");
}

async function sendSupervisorRequest(params: ContactSupervisorParams, metadata: ChildSupervisorMetadata, signal?: AbortSignal, toolCallId?: string): Promise<AgentToolResult<Record<string, unknown>>> {
	if (!params.message?.trim() && params.reason !== "interview_request") {
		throw new Error("message is required for supervisor decisions and progress updates.");
	}
	ensureSupervisorChannelDir(metadata.channelDir);
	const requestId = randomUUID();
	const expectsReply = params.reason !== "progress_update";
	const createdAt = Date.now();
	const replyDeadline = createdAt + askTimeoutMs();
	const expiresAt = expectsReply ? replyDeadline : undefined;
	const message = params.message?.trim() ?? "";
	const requestToolCallId = typeof toolCallId === "string" && toolCallId.length > 0 ? toolCallId : undefined;
	const request: SupervisorRequest = {
		type: "subagent.supervisor.request",
		id: requestId,
		createdAt,
		...(expiresAt !== undefined ? { expiresAt } : {}),
		reason: params.reason,
		message,
		expectsReply,
		...(metadata.orchestratorTarget ? { orchestratorTarget: metadata.orchestratorTarget } : {}),
		...(metadata.orchestratorSessionId ? { orchestratorSessionId: metadata.orchestratorSessionId } : {}),
		runId: metadata.runId,
		agent: metadata.agent,
		childIndex: metadata.childIndex,
		...(requestToolCallId ? { toolCallId: requestToolCallId } : {}),
		...(metadata.childTarget ? { childTarget: metadata.childTarget } : {}),
		...(params.interview !== undefined ? { interview: params.interview } : {}),
	};
	const serialized = JSON.stringify(request, null, "\t");
	if (Buffer.byteLength(serialized, "utf-8") > MAX_MESSAGE_BYTES) throw new Error("Supervisor request is too large.");
	writeAtomicJson(requestPath(metadata.channelDir, requestId), request);

	if (!expectsReply) {
		return {
			content: [{ type: "text", text: "Supervisor progress update queued." }],
			details: { delivered: true, requestId, reason: params.reason },
		};
	}

	try {
		supervisorRequestObserver?.({ id: requestId, reason: params.reason });
	} catch (error) {
		console.error("[pi-subagents] Supervisor request observer failed:", error);
	}

	try {
		const reply = await waitForReply(metadata.channelDir, requestId, replyDeadline, signal);
		const details: Record<string, unknown> = { requestId, reason: params.reason };
		if (params.reason === "interview_request") {
			const structured = parseStructuredReply(reply.message);
			if (structured.error) details.structuredReplyParseError = structured.error;
			else details.structuredReply = structured.value;
		}
		return {
			content: [{ type: "text", text: `**Reply from supervisor:**\n${reply.message}` }],
			details,
		};
	} catch (error) {
		removeRequestFile(requestPath(metadata.channelDir, requestId));
		throw error;
	}
}

function hasTool(pi: ExtensionAPI, name: string): boolean {
	try {
		return pi.getAllTools?.().some((tool: { name?: unknown }) => tool.name === name) === true;
	} catch {
		return false;
	}
}

/**
 * Register the child-side `contact_supervisor` tool. The host passes the
 * channel metadata in the child runtime config.
 */
export function registerNativeSupervisorClient(pi: ExtensionAPI, metadata: ChildSupervisorMetadata | undefined, current: () => ChildSupervisorMetadata | undefined = () => metadata): void {
	if (!metadata || hasTool(pi, "contact_supervisor")) return;
	const tool: ToolDefinition<typeof ContactSupervisorParamsSchema, Record<string, unknown>> = {
		name: "contact_supervisor",
		label: "Contact Supervisor",
		description: "Contact the parent/supervisor session for a blocking decision, structured interview, or progress update.",
		parameters: ContactSupervisorParamsSchema,
		execute(id, params, signal) {
			// A resumed PI WEB child names the launch it works for at the time of the request.
			return sendSupervisorRequest(params as ContactSupervisorParams, current() ?? metadata, signal, id);
		},
	};
	pi.registerTool(tool);
}

function parseRequestFile(file: string, channelDir: string): PendingSupervisorRequest | undefined {
	try {
		const parsed = JSON.parse(fs.readFileSync(file, "utf-8")) as Partial<SupervisorRequest>;
		if (parsed.type !== "subagent.supervisor.request") return undefined;
		if (typeof parsed.id !== "string" || !parsed.id) return undefined;
		if (parsed.reason !== "need_decision" && parsed.reason !== "interview_request" && parsed.reason !== "progress_update") return undefined;
		if (typeof parsed.message !== "string" || (!parsed.message.trim() && parsed.reason !== "interview_request")) return undefined;
		if (parsed.sender !== undefined) {
			// A peer request: what it says of its sender, run or child is never read; the poll verifies `sender`.
			return {
				type: parsed.type,
				id: parsed.id,
				createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : Number.NaN,
				...(typeof parsed.expiresAt === "number" ? { expiresAt: parsed.expiresAt } : {}),
				reason: parsed.reason,
				message: parsed.message,
				expectsReply: parsed.reason !== "progress_update" && parsed.expectsReply === true,
				...(typeof parsed.orchestratorSessionId === "string" ? { orchestratorSessionId: parsed.orchestratorSessionId } : {}),
				runId: "",
				agent: "",
				childIndex: -1,
				toolCallId: undefined,
				...(parsed.interview !== undefined ? { interview: parsed.interview } : {}),
				peerDelivery: parsePeerDelivery(parsed.peerDelivery),
				sender: parsed.sender,
				channelDir,
				requestFile: file,
			};
		}
		if (typeof parsed.runId !== "string" || typeof parsed.agent !== "string" || typeof parsed.childIndex !== "number") return undefined;
		return {
			...parsed as SupervisorRequest,
			...(typeof parsed.toolCallId === "string" && parsed.toolCallId.length > 0 ? { toolCallId: parsed.toolCallId } : { toolCallId: undefined }),
			// Only the poll sets `peer`, from a verified `sender`; a child request never names one.
			peer: undefined,
			peerDelivery: undefined,
			channelDir,
			requestFile: file,
		};
	} catch {
		return undefined;
	}
}

function listRequestFiles(channelDirs?: string[]): Array<{ channelDir: string; file: string }> {
	if (!channelDirs) {
		try {
			channelDirs = fs.readdirSync(SUPERVISOR_CHANNEL_ROOT, { withFileTypes: true })
				.filter(entry => entry.isDirectory()).map(entry => path.join(SUPERVISOR_CHANNEL_ROOT, entry.name));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
	}
	const files: Array<{ channelDir: string; file: string }> = [];
	for (const channelDir of channelDirs) {
		const requestsDir = path.join(channelDir, REQUESTS_DIR);
		let requestEntries: fs.Dirent[];
		try {
			requestEntries = fs.readdirSync(requestsDir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const requestEntry of requestEntries) {
			if (requestEntry.isFile() && requestEntry.name.endsWith(".json")) files.push({ channelDir, file: path.join(requestsDir, requestEntry.name) });
		}
	}
	return files;
}

function readDirectoryEntries(dir: string): fs.Dirent[] | undefined {
	try {
		return fs.readdirSync(dir, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		return undefined;
	}
}

function directoryMtimeMs(dir: string): number {
	try {
		return fs.statSync(dir).mtimeMs;
	} catch {
		return 0;
	}
}

function removeEmptyDirectory(dir: string): boolean {
	try {
		fs.rmdirSync(dir);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return true;
		if (code === "ENOTEMPTY" || code === "EEXIST" || code === "EPERM" || code === "EBUSY") return false;
		throw error;
	}
}

function removeStaleEmptySupervisorChannel(channelDir: string, nowMs: number): boolean {
	const requestsDir = path.join(channelDir, REQUESTS_DIR);
	const repliesDir = path.join(channelDir, REPLIES_DIR);
	const newestKnownMtimeMs = Math.max(
		directoryMtimeMs(channelDir),
		directoryMtimeMs(requestsDir),
		directoryMtimeMs(repliesDir),
	);
	if (nowMs - newestKnownMtimeMs < STALE_EMPTY_CHANNEL_AGE_MS) return false;

	const requestEntries = readDirectoryEntries(requestsDir);
	if (!requestEntries || requestEntries.length > 0) return false;
	const replyEntries = readDirectoryEntries(repliesDir);
	if (!replyEntries || replyEntries.length > 0) return false;

	if (!removeEmptyDirectory(requestsDir)) return false;
	if (!removeEmptyDirectory(repliesDir)) return false;
	if (!removeEmptyDirectory(channelDir)) return false;
	return true;
}

function cleanupStaleEmptySupervisorChannels(nowMs = Date.now()): number {
	let channelEntries: fs.Dirent[];
	try {
		channelEntries = fs.readdirSync(SUPERVISOR_CHANNEL_ROOT, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
		throw error;
	}

	let removed = 0;
	for (const entry of channelEntries) {
		if (!entry.isDirectory()) continue;
		try {
			if (removeStaleEmptySupervisorChannel(path.join(SUPERVISOR_CHANNEL_ROOT, entry.name), nowMs)) removed++;
		} catch {
			// Cleanup is opportunistic; active writers can race with us and will be picked up by a later pass.
		}
	}
	return removed;
}

function requestMatchesOwner(request: SupervisorRequest, state: Pick<SubagentState, "supervisorOwnerSessionId">): boolean {
	const currentSessionId = state.supervisorOwnerSessionId;
	return Boolean(currentSessionId && request.orchestratorSessionId === currentSessionId);
}

function rememberedForegroundChild(request: SupervisorRequest, state: SubagentState) {
	const run = state.foregroundRuns?.get(request.runId);
	const child = run?.children.find((candidate) => candidate.index === request.childIndex && candidate.agent === request.agent)
		?? run?.children[request.childIndex];
	return run && child ? { run, child } : undefined;
}

function markForegroundSupervisorAttention(request: SupervisorRequest, state: SubagentState): void {
	const remembered = rememberedForegroundChild(request, state);
	if (!remembered || remembered.child.status !== "detached") return;
	const updatedAt = Date.now();
	remembered.run.updatedAt = updatedAt;
	remembered.child.activityState = "needs_attention";
	remembered.child.lastActivityAt = request.createdAt;
	remembered.child.currentTool = "contact_supervisor";
	remembered.child.currentToolStartedAt = request.createdAt;
	remembered.child.updatedAt = updatedAt;
}

function clearForegroundSupervisorAttention(request: SupervisorRequest, pending: Map<string, PendingSupervisorRequest>, state: SubagentState): void {
	if ([...pending.values()].some((candidate) =>
		candidate.expectsReply
		&& candidate.runId === request.runId
		&& candidate.agent === request.agent
		&& candidate.childIndex === request.childIndex
	)) return;
	const remembered = rememberedForegroundChild(request, state);
	if (!remembered || remembered.child.status !== "detached") return;
	const updatedAt = Date.now();
	remembered.run.updatedAt = updatedAt;
	remembered.child.activityState = undefined;
	remembered.child.lastActivityAt = updatedAt;
	remembered.child.currentTool = undefined;
	remembered.child.currentToolStartedAt = undefined;
	remembered.child.updatedAt = updatedAt;
}

function removeRequestFile(file: string): void {
	try {
		fs.rmSync(file, { force: true });
	} catch {
		// Request cleanup is best-effort; reply files and timeout errors remain authoritative.
	}
}

type SupervisorRequestLifecycle = "pending" | "resolved" | "expired" | "inactive" | "missing" | "wrong-session";
type SupervisorRequestLifecycleObserver = (request: PendingSupervisorRequest, lifecycle: SupervisorRequestLifecycle) => void;

function requestExpiresAt(request: SupervisorRequest, now: number): number {
	const expiresAt = (request as { expiresAt?: unknown }).expiresAt;
	if (typeof expiresAt === "number" && Number.isFinite(expiresAt)) return expiresAt;
	// A peer's question waits for its reply however long the receiver stays busy.
	if (request.sender !== undefined) return Number.POSITIVE_INFINITY;
	return Number.isFinite(request.createdAt) ? request.createdAt + askTimeoutMs() : now;
}

function requestRunInactive(request: SupervisorRequest, state: SubagentState): boolean {
	if (state.foregroundControls.has(request.runId)) return false;
	const foreground = rememberedForegroundChild(request, state);
	if (foreground) return foreground.child.status !== "detached";

	const asyncJob = state.asyncJobs.get(request.runId);
	if (!asyncJob) return false;
	if (asyncJob.status === "complete" || asyncJob.status === "failed" || asyncJob.status === "paused") return true;
	const stepStatus = asyncJob.steps?.[request.childIndex]?.status;
	return stepStatus === "complete" || stepStatus === "completed" || stepStatus === "failed" || stepStatus === "paused";
}

function requestLifecycle(request: PendingSupervisorRequest, state: SubagentState, now: number, runState: SubagentState): SupervisorRequestLifecycle {
	if (!requestMatchesOwner(request, state)) return "wrong-session";
	if (!fs.existsSync(request.requestFile)) return "missing";
	if (request.expectsReply && fs.existsSync(replyPath(request.channelDir, request.id))) return "resolved";
	if (request.expectsReply && now > requestExpiresAt(request, now)) return "expired";
	if (request.expectsReply && requestRunInactive(request, runState)) return "inactive";
	return "pending";
}

function cleanupRequestLifecycle(request: PendingSupervisorRequest, lifecycle: SupervisorRequestLifecycle): void {
	if (lifecycle === "resolved" || lifecycle === "expired" || lifecycle === "inactive") removeRequestFile(request.requestFile);
}

function refreshPendingRequests(pending: Map<string, PendingSupervisorRequest>, state: SubagentState, onLifecycle: SupervisorRequestLifecycleObserver, runState: (request: SupervisorRequest) => SubagentState): void {
	const now = Date.now();
	for (const request of pending.values()) {
		const lifecycle = requestLifecycle(request, state, now, runState(request));
		if (lifecycle === "pending") continue;
		pending.delete(request.id);
		onLifecycle(request, lifecycle);
		cleanupRequestLifecycle(request, lifecycle);
	}
}

function formatPendingLine(request: PendingSupervisorRequest): string {
	const replyHint = request.expectsReply ? ` Reply: ${supervisorReplyHint(request.id)}` : "";
	const from = request.peer ? `peer session ${request.peer.sessionId}` : `${request.agent} [${request.runId}#${request.childIndex}]`;
	return `- ${request.id}: ${from} ${request.reason}.${replyHint}`;
}

function peerReasonHeading(reason: SupervisorReason): string {
	if (reason === "interview_request") return "A peer session requests a structured interview.";
	if (reason === "progress_update") return "Peer session progress update.";
	return "A peer session needs a decision.";
}

/** The sender lines come from session headers the receiver read, never from the request. */
function peerRequestVisibleText(request: PendingSupervisorRequest, sender: PeerSender): string {
	const lines = [peerReasonHeading(request.reason), ...peerSenderLines(sender), ""];
	if (request.message) lines.push(request.message);
	if (request.reason === "interview_request") {
		lines.push(
			"",
			"Structured response requested. Reply with JSON, optionally fenced in ```json, matching the requested interview shape.",
		);
		if (request.interview !== undefined) lines.push(JSON.stringify(request.interview, null, "\t"));
	}
	if (request.expectsReply) lines.push("", `Reply with: ${supervisorReplyHint(request.id)}`);
	return lines.join("\n").trimEnd();
}

function requestVisibleText(request: PendingSupervisorRequest): string {
	if (request.peer) return peerRequestVisibleText(request, request.peer);
	const lines = [
		reasonHeading(request.reason),
		`Run: ${request.runId}`,
		`Agent: ${request.agent}`,
		`Child index: ${request.childIndex}`,
	];
	lines.push("");
	if (request.message) lines.push(request.message);
	if (request.reason === "interview_request") {
		lines.push(
			"",
			"Structured response requested. Reply with JSON, optionally fenced in ```json, matching the requested interview shape.",
		);
		if (request.interview !== undefined) lines.push(JSON.stringify(request.interview, null, "\t"));
	}
	if (request.expectsReply) lines.push("", `Reply with: ${supervisorReplyHint(request.id)}`);
	lines.push("", `Live guidance: subagent({ action: "steer", id: ${JSON.stringify(request.runId)}, index: ${request.childIndex}, message: "..." })${request.expectsReply ? " (Reply to the pending request first.)" : ""}`);
	return lines.join("\n").trimEnd();
}

function writeReply(request: PendingSupervisorRequest, message: string, refused = false): SupervisorReply {
	if (!message.trim()) throw new Error("message is required for supervisor replies.");
	const reply: SupervisorReply = {
		type: "subagent.supervisor.reply",
		requestId: request.id,
		createdAt: Date.now(),
		message: message.trim(),
		...(refused ? { refused: true as const } : {}),
	};
	writeAtomicJson(replyPath(request.channelDir, request.id), reply);
	removeRequestFile(request.requestFile);
	return reply;
}

/** A peer request whose sender is not verified reaches neither the model nor the code; a waiting sender gets the refusal. */
function refusePeerRequest(request: PendingSupervisorRequest, reason: string): void {
	if (!request.expectsReply) {
		removeRequestFile(request.requestFile);
		return;
	}
	try {
		writeReply(request, `Request refused: the sender session could not be verified: ${reason}`, true);
	} catch (error) {
		console.error(`Failed to refuse peer request ${request.id}:`, error);
		removeRequestFile(request.requestFile);
	}
}

function appendSupervisorReplyEntry(pi: ExtensionAPI, request: PendingSupervisorRequest, reply: SupervisorReply): void {
	const appendEntry = (pi as unknown as {
		appendEntry?: (customType: string, data?: SupervisorReplyEntryData) => void;
	}).appendEntry;
	if (typeof appendEntry !== "function") return;
	try {
		appendEntry.call(pi, SUPERVISOR_REPLY_ENTRY_TYPE, {
			requestId: request.id,
			reason: request.reason,
			runId: request.runId,
			agent: request.agent,
			childIndex: request.childIndex,
			...(request.childTarget ? { childTarget: request.childTarget } : {}),
			...(request.peer ? { peer: { sessionId: request.peer.sessionId, sessionFile: request.peer.sessionFile } } : {}),
			message: reply.message,
			createdAt: reply.createdAt,
		});
	} catch (error) {
		// The reply file is authoritative; a UI journal failure must not undo a delivered reply.
		console.error("Failed to journal native supervisor reply:", error);
	}
}

function resolvePendingRequest(pending: Map<string, PendingSupervisorRequest>, params: IntercomParams): PendingSupervisorRequest {
	if (params.replyTo) {
		const request = pending.get(params.replyTo);
		if (!request) throw new Error(`No pending supervisor request found for replyTo '${params.replyTo}'.`);
		return request;
	}
	const requests = [...pending.values()].filter((request) => request.expectsReply);
	if (params.to) {
		const normalizedTo = params.to.toLowerCase();
		const matches = requests.filter((request) =>
			request.id.toLowerCase().startsWith(normalizedTo)
			|| request.agent.toLowerCase() === normalizedTo
			|| request.childTarget?.toLowerCase() === normalizedTo
			|| request.peer?.sessionId.toLowerCase() === normalizedTo,
		);
		if (matches.length === 1) return matches[0]!;
		if (matches.length > 1) throw new Error(`Multiple pending supervisor requests match '${params.to}'. Use replyTo.`);
		throw new Error(`No pending supervisor request matches '${params.to}'. Use replyTo.`);
	}
	if (requests.length === 1) return requests[0]!;
	if (requests.length === 0) throw new Error("No pending supervisor requests need a reply.");
	throw new Error("Multiple pending supervisor requests need replies. Use replyTo.");
}

function publicPendingRequests(pending: Map<string, PendingSupervisorRequest>): Array<Record<string, unknown>> {
	return [...pending.values()].map((request) => ({
		id: request.id,
		...(request.peer ? { peer: request.peer } : { runId: request.runId, agent: request.agent, childIndex: request.childIndex }),
		reason: request.reason,
		expectsReply: request.expectsReply,
	}));
}

function buildParentSupervisorTool(pi: ExtensionAPI, pending: Map<string, PendingSupervisorRequest>, state: SubagentState, onLifecycle: SupervisorRequestLifecycleObserver, discover: () => void, runState: (request: SupervisorRequest) => SubagentState): ToolDefinition<typeof IntercomParamsSchema, Record<string, unknown>> {
	return {
		name: NATIVE_SUPERVISOR_TOOL_NAME,
		label: "Subagent Supervisor",
		description: "Native pi-subagents supervisor channel. Use reply/pending/status to answer child subagent requests without overriding pi-intercom.",
		parameters: IntercomParamsSchema,
		async execute(_id, params) {
			// Discover new request files even when demand-gated polling is idle.
			discover();
			refreshPendingRequests(pending, state, onLifecycle, runState);
			const input = params as IntercomParams;
			if (input.action === "status") {
				return { content: [{ type: "text", text: `Native supervisor channel active. Pending replies: ${pending.size}.` }], details: { active: true, pending: pending.size, root: SUPERVISOR_CHANNEL_ROOT } };
			}
			if (input.action === "pending" || input.action === "list") {
				const lines = [...pending.values()].filter((request) => request.expectsReply).map(formatPendingLine);
				return { content: [{ type: "text", text: lines.length ? lines.join("\n") : "No pending supervisor requests." }], details: { pending: publicPendingRequests(pending) } };
			}
			if (input.action === "reply") {
				const request = resolvePendingRequest(pending, input);
				const reply = writeReply(request, input.message ?? "");
				appendSupervisorReplyEntry(pi, request, reply);
				onLifecycle(request, "resolved");
				pending.delete(request.id);
				clearForegroundSupervisorAttention(request, pending, state);
				return { content: [{ type: "text", text: `Replied to supervisor request ${request.id}.` }], details: { replyTo: request.id, runId: request.runId, agent: request.agent } };
			}
			throw new Error(`Unsupported supervisor action: ${input.action}`);
		},
	};
}

/**
 * Record a peer note as a `custom` entry, which Pi never sends to the model; PI WEB shows its
 * `notice` as a card. Answers the id of the new entry when the session manager shows one.
 */
function appendPeerNote(
	pi: ExtensionAPI,
	state: SubagentState,
	request: PendingSupervisorRequest,
	sender: PeerSender,
	delivery: Extract<PeerDelivery, { kind: "note" }>,
): string | undefined {
	const appendEntry = (pi as unknown as {
		appendEntry?: (customType: string, data?: PeerNoteEntryData) => void;
	}).appendEntry;
	if (typeof appendEntry !== "function") return undefined;
	let sessionManager: ExtensionContext["sessionManager"] | undefined;
	let leafBefore: string | null | undefined;
	try {
		sessionManager = state.lastUiContext?.sessionManager;
		if (!sessionManager) {
			console.error(`No session context to write out the session file for peer note ${request.id}; the note stays in memory.`);
		} else {
			leafBefore = sessionManager.getLeafId();
			const sessionFile = sessionManager.getSessionFile();
			// Pi writes a session file only with the first assistant message; the note must outlive an earlier close.
			if (sessionFile && !ensureSessionFileWritten(sessionManager, sessionFile, sessionManager.getSessionId())) {
				console.error(`The session file ${sessionFile} was not written out for peer note ${request.id}.`);
			}
		}
	} catch (error) {
		console.error(`Failed to write out the session file for peer note ${request.id}:`, error);
	}
	// The sender goes first: PI WEB cuts long details at the end.
	const senderText = peerSenderLines(sender).join("\n");
	try {
		appendEntry.call(pi, PEER_NOTE_ENTRY_TYPE, {
			version: 1,
			requestId: request.id,
			notice: {
				text: request.message,
				level: delivery.level,
				details: delivery.details ? `${senderText}\n\n${delivery.details}` : senderText,
			},
			sender,
		});
	} catch (error) {
		// Pi adds the entry to memory before writing it, so it may be there despite the error.
		console.error(`Failed to record peer note ${request.id}:`, error);
	}
	try {
		const leafAfter = sessionManager?.getLeafId();
		return leafAfter && leafAfter !== leafBefore ? leafAfter : undefined;
	} catch {
		return undefined;
	}
}

export function createNativeSupervisorChannel(pi: ExtensionAPI, state: SubagentState, deps: NativeSupervisorChannelDeps = {}): {
	registerTools: () => void;
	start: () => void;
	activateTransport: () => void;
	findPendingAsks: (target: { runId: string; agent: string; childIndex: number }) => string[];
	hasPendingRequests: () => boolean;
	dispose: () => void;
	pending: Map<string, PendingSupervisorRequest>;
	getSupervisorRequestState: (event: ControlEvent) => SupervisorRequestState;
	/** The calling code answers a pending request (RPC `reply`); throws when there is no such request. */
	reply: (input: { runId: string; replyTo: string; message: string }) => { replyTo: string; runId: string; agent: string };
	/**
	 * Queue a request of this session's code for a peer as `sendPeerRequest` does. While this runtime lives,
	 * the reply to a question goes to this session's code once as `subagent:peer-reply`.
	 */
	askPeer: (input: PeerRequestInput & { senderFile: string }) => string;
	/** Pi put a message into the history (`message_end`): a peer's question card there is shown. */
	peerCardShown: (message: { role?: string; customType?: string; details?: unknown }) => void;
	/** The session settled (`agent_settled`): cards of peers' questions Pi dropped from its queue go once into the history without a turn. */
	resendLostPeerCards: () => void;
} {
	const watch = deps.watch ?? fs.watch;
	const timers = deps.timers ?? globalThis;
	const runState = (request: SupervisorRequest): SubagentState => {
		for (const ownerState of deps.getCurrentOwnerStates?.() ?? []) {
			if (ownerState.asyncJobs.has(request.runId)) return ownerState;
		}
		return state;
	};
	/** A request of a caller-owned run goes to the calling code: a visible record without a turn and an event. */
	const callerOwnedRun = (request: SupervisorRequest): boolean =>
		runState(request).asyncJobs.get(request.runId)?.callerOwned === true || deps.isCallerOwnedRun?.(request.runId) === true;
	/** Every taken peer request goes to the code with its verified sender. */
	const emitPeerRequest = (request: PendingSupervisorRequest, sender: PeerSender): void => {
		const expiresAt = requestExpiresAt(request, Date.now());
		(pi as { events?: IntercomEventBus }).events?.emit(SUBAGENT_PEER_REQUEST_EVENT, {
			requestId: request.id,
			reason: request.reason,
			message: request.message,
			...(request.interview !== undefined ? { interview: request.interview } : {}),
			expectsReply: request.expectsReply,
			...(request.expectsReply && Number.isFinite(expiresAt) ? { expiresAt } : {}),
			sender,
		});
	};
	/** A message of a peer's code goes to the code only; a note is also an entry outside the model's context. */
	const deliverPeerMessage = (request: PendingSupervisorRequest, sender: PeerSender, delivery: PeerDelivery): void => {
		const entryId = delivery.kind === "note" ? appendPeerNote(pi, state, request, sender, delivery) : undefined;
		(pi as { events?: IntercomEventBus }).events?.emit(SUBAGENT_PEER_MESSAGE_EVENT, {
			requestId: request.id,
			kind: delivery.kind,
			message: request.message,
			...(delivery.kind === "message" && delivery.data !== undefined ? { data: delivery.data } : {}),
			...(entryId ? { entryId } : {}),
			sender,
		});
	};
	const pending = new Map<string, PendingSupervisorRequest>();
	/** Cards of peers' questions sent to Pi and not yet in the history: Stop drops queued messages without a word. */
	const peerCardsInQueue = new Map<string, Parameters<ExtensionAPI["sendMessage"]>[0]>();
	/** Questions of this session's code to peers' models by request id, until their replies come. */
	const outgoingAsks = new Map<string, { to: string; reason: PeerAsk["reason"]; replyFile: string }>();
	let askPoller: ReturnType<typeof setInterval> | undefined;
	/** Only the asking session reads a peer's reply, so its file goes once the code has it. */
	const deliverPeerReplies = (): void => {
		for (const [requestId, ask] of outgoingAsks) {
			const reply = readPeerReply(ask.replyFile, requestId);
			if (!reply) continue;
			outgoingAsks.delete(requestId);
			const refused = reply.refused === true;
			const structured = ask.reason === "interview_request" && !refused ? parseStructuredReply(reply.message) : undefined;
			try {
				(pi as { events?: IntercomEventBus }).events?.emit(SUBAGENT_PEER_REPLY_EVENT, {
					requestId,
					to: ask.to,
					reason: ask.reason,
					status: refused ? "refused" : "replied",
					message: reply.message,
					...(structured ? (structured.error ? { structuredReplyParseError: structured.error } : { structuredReply: structured.value }) : {}),
				});
			} catch (error) {
				console.error(`Failed to deliver the peer reply to request ${requestId}:`, error);
			}
			try {
				fs.rmSync(ask.replyFile, { force: true });
			} catch (error) {
				console.error(`Failed to remove the peer reply file ${ask.replyFile}:`, error);
			}
		}
		if (outgoingAsks.size === 0 && askPoller) {
			timers.clearInterval(askPoller);
			askPoller = undefined;
		}
	};
	const requestCorrelations = new Map<string, SupervisorRequestCorrelation>();
	const correlationKey = (request: { runId: string; agent: string; childIndex: number; toolCallId?: string }): string | undefined => {
		if (!request.toolCallId) return undefined;
		return JSON.stringify([request.runId, request.agent, request.childIndex, request.toolCallId]);
	};
	const pruneRequestCorrelations = (now = Date.now()): void => {
		for (const [key, correlation] of requestCorrelations) {
			if (correlation.state === "resolved" && now - correlation.updatedAt > SUPERVISOR_REQUEST_CORRELATION_RETENTION_MS) requestCorrelations.delete(key);
		}
		while (requestCorrelations.size > MAX_SUPERVISOR_REQUEST_CORRELATIONS) {
			const oldest = requestCorrelations.keys().next().value;
			if (oldest === undefined) break;
			requestCorrelations.delete(oldest);
		}
	};
	const rememberPendingRequest = (request: PendingSupervisorRequest): void => {
		const key = correlationKey(request);
		if (!key || !request.expectsReply) return;
		requestCorrelations.set(key, { request, state: "pending", updatedAt: Date.now() });
		pruneRequestCorrelations();
	};
	const rememberResolvedRequest = (request: PendingSupervisorRequest): void => {
		const key = correlationKey(request);
		if (!key || !request.expectsReply) return;
		requestCorrelations.set(key, { request, state: "resolved", updatedAt: Date.now() });
		pruneRequestCorrelations();
	};
	const observeRequestLifecycle: SupervisorRequestLifecycleObserver = (request, lifecycle) => {
		if (lifecycle !== "wrong-session") rememberResolvedRequest(request);
	};
	const getSupervisorRequestState = (event: ControlEvent): SupervisorRequestState => {
		if (event.currentTool === "intercom" || event.index === undefined) return "unknown";
		const toolCallId = typeof event.toolCallId === "string" && event.toolCallId.length > 0 ? event.toolCallId : undefined;
		if (!toolCallId) return "unknown";
		pruneRequestCorrelations();
		const key = correlationKey({ runId: event.runId, agent: event.agent, childIndex: event.index, toolCallId });
		if (!key) return "unknown";
		const correlation = requestCorrelations.get(key);
		if (!correlation) return "unknown";
		if (correlation.state === "resolved") return "resolved";
		const now = Date.now();
		if (!fs.existsSync(correlation.request.requestFile)
			|| fs.existsSync(replyPath(correlation.request.channelDir, correlation.request.id))
			|| now > requestExpiresAt(correlation.request, now)
			|| requestRunInactive(correlation.request, runState(correlation.request))) {
			rememberResolvedRequest(correlation.request);
			return "resolved";
		}
		return "pending";
	};
	const seenFiles = new Set<string>();
	const requestWatchers = new Map<string, fs.FSWatcher>();
	let rootWatcher: fs.FSWatcher | undefined;
	let poller: ReturnType<typeof setInterval> | undefined;
	let safetyPoller: ReturnType<typeof setInterval> | undefined;
	let deferredWatcherRefresh: ReturnType<typeof setImmediate> | undefined;
	let started = false;
	let lastStaleCleanupAt = 0;
	const platform = deps.platform ?? process.platform;
	const useNativeWatcher = () => !deps.getChannelDirs && shouldUseNativeFsWatch("supervisor-channel", platform) && platform !== "win32";
	const hasTransportDemand = () => {
		if (pending.size > 0) return true;
		if (state.foregroundControls.size > 0) return true;
		if (deps.getChannelDirs?.().dirs.length) return true;
		if ([...state.asyncJobs.values()].some((job) => job.status === "queued" || job.status === "running")) return true;
		for (const ownerState of deps.getCurrentOwnerStates?.() ?? []) {
			for (const job of ownerState.asyncJobs.values()) {
				if (job.status === "queued" || job.status === "running") return true;
			}
		}
		return false;
	};

	const registerParentTools = (): void => {
		if (!hasTool(pi, NATIVE_SUPERVISOR_TOOL_NAME)) pi.registerTool(buildParentSupervisorTool(pi, pending, state, observeRequestLifecycle, () => poll(), runState));
	};

	const cleanupStaleChannelsIfDue = (): void => {
		if (deps.getChannelDirs) return; // The root owns global retention cleanup.
		const nowMs = Date.now();
		if (nowMs - lastStaleCleanupAt < STALE_EMPTY_CHANNEL_CLEANUP_INTERVAL_MS) return;
		lastStaleCleanupAt = nowMs;
		try {
			cleanupStaleEmptySupervisorChannels(nowMs);
		} catch {
			// Supervisor delivery must not fail because best-effort temp cleanup failed.
		}
	};

	const poll = (): void => {
		cleanupStaleChannelsIfDue();
		// Only display notifications require a live UI context, not request registration.
		refreshPendingRequests(pending, state, observeRequestLifecycle, runState);
		const now = Date.now();
		const channels = deps.getChannelDirs?.();
		const taken: PendingSupervisorRequest[] = [];
		for (const { channelDir, file } of listRequestFiles(channels?.dirs)) {
			if (seenFiles.has(file)) continue;
			const request = parseRequestFile(file, channelDir);
			if (request && requestMatchesOwner(request, state)) taken.push(request);
		}
		// One poll may take several requests of a peer's code, which counts on the order it sent them in.
		const sentAt = (request: PendingSupervisorRequest) => (Number.isFinite(request.createdAt) ? request.createdAt : 0);
		taken.sort((left, right) => sentAt(left) - sentAt(right));
		for (const request of taken) {
			const file = request.requestFile;
			const lifecycle = requestLifecycle(request, state, now, runState(request));
			if (lifecycle !== "pending") {
				seenFiles.add(file);
				observeRequestLifecycle(request, lifecycle);
				cleanupRequestLifecycle(request, lifecycle);
				continue;
			}
			seenFiles.add(file);
			if (request.sender !== undefined) {
				const verified = verifyPeerSender(request.sender);
				if ("error" in verified) {
					refusePeerRequest(request, verified.error);
					continue;
				}
				request.peer = verified.sender;
			}
			if (!request.expectsReply) {
				// Progress is already visible through child activity; do not inject a
				// parent message or trigger a parent model turn. A peer's goes to the code only.
				if (request.peer && request.peerDelivery) deliverPeerMessage(request, request.peer, request.peerDelivery);
				else if (request.peer) emitPeerRequest(request, request.peer);
				removeRequestFile(request.requestFile);
				continue;
			}
			rememberPendingRequest(request);
			pending.set(request.id, request);
			markForegroundSupervisorAttention(request, state);
			const callerOwned = !request.peer && callerOwnedRun(request);
			// A peer's question waits until the work under way ends instead of steering that work.
			const turn = request.peer ? { triggerTurn: true, deliverAs: "followUp" as const } : { triggerTurn: !callerOwned };
			// The ask is already queued above. A sendMessage failure (no UI, stale context) must not
			// lose it, and must not abort the loop before the remaining asks register.
			try {
				const card = {
					customType: request.peer ? PEER_REQUEST_MESSAGE_TYPE : SUPERVISOR_REQUEST_MESSAGE_TYPE,
					content: requestVisibleText(request),
					display: true,
					details: {
						id: request.id,
						requestId: request.id,
						reason: request.reason,
						expectsReply: request.expectsReply,
						...(request.peer ? { peer: request.peer } : { runId: request.runId, agent: request.agent, childIndex: request.childIndex }),
						...(request.childTarget ? { childTarget: request.childTarget } : {}),
						...(request.interview !== undefined ? { interview: request.interview } : {}),
						requestBody: request.message,
						replyHint: supervisorReplyHint(request.id),
					},
				};
				// Before sending: an idle session puts the card into the history while sendMessage runs.
				if (request.peer) peerCardsInQueue.set(request.id, card);
				pi.sendMessage(card, turn);
			} catch (error) {
				console.error(`Failed to surface supervisor request ${request.id} as a user turn:`, error);
			}
			if (callerOwned) {
				(pi as { events?: IntercomEventBus }).events?.emit(SUBAGENT_SUPERVISOR_REQUEST_EVENT, {
					requestId: request.id,
					// RPC `reply` takes this value as its `replyTo`.
					replyTo: request.id,
					runId: request.runId,
					agent: request.agent,
					childIndex: request.childIndex,
					reason: request.reason,
					message: request.message,
					...(request.interview !== undefined ? { interview: request.interview } : {}),
					expiresAt: requestExpiresAt(request, Date.now()),
				});
			}
			if (request.peer) emitPeerRequest(request, request.peer);
			else (pi as { events?: IntercomEventBus }).events?.emit(INTERCOM_DETACH_REQUEST_EVENT, {
				requestId: request.id,
				runId: request.runId,
				agent: request.agent,
				childIndex: request.childIndex,
			});
			if (pending.has(request.id)) markForegroundSupervisorAttention(request, state);
		}
		channels?.retire?.();
	};

	const startPolling = (): void => {
		if (poller) return;
		poller = timers.setInterval(() => {
			poll();
			if (!useNativeWatcher() && (platform === "darwin" || deps.getChannelDirs) && !hasTransportDemand()) {
				if (poller) timers.clearInterval(poller);
				poller = undefined;
			}
		}, CHANNEL_POLL_MS);
		poller.unref?.();
	};
	const startSafetyPolling = (): void => {
		if (safetyPoller) return;
		safetyPoller = timers.setInterval(() => {
			watchExistingRequestDirs();
			poll();
		}, CHANNEL_SAFETY_POLL_MS);
		safetyPoller.unref?.();
	};
	const watchRequestDir = (requestsDir: string): void => {
		if (requestWatchers.has(requestsDir)) return;
		try {
			const watcher = watch(requestsDir, () => poll());
			watcher.on("error", () => {
				try { watcher.close(); } catch {}
				requestWatchers.delete(requestsDir);
				startPolling();
			});
			watcher.unref?.();
			requestWatchers.set(requestsDir, watcher);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") startPolling();
		}
	};
	const watchExistingRequestDirs = (): void => {
		let channelEntries: fs.Dirent[];
		try {
			channelEntries = fs.readdirSync(SUPERVISOR_CHANNEL_ROOT, { withFileTypes: true });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			startPolling();
			return;
		}
		for (const entry of channelEntries) {
			if (entry.isDirectory()) watchRequestDir(path.join(SUPERVISOR_CHANNEL_ROOT, entry.name, REQUESTS_DIR));
		}
	};
	const scheduleWatcherRefresh = (): void => {
		if (deferredWatcherRefresh) return;
		deferredWatcherRefresh = timers.setImmediate(() => {
			deferredWatcherRefresh = undefined;
			if (!started) return;
			watchExistingRequestDirs();
			poll();
		});
		deferredWatcherRefresh.unref?.();
	};

	return {
		registerTools: registerParentTools,
		askPeer: (input) => {
			const requestId = sendPeerRequest(input);
			if (!("ask" in input)) return requestId;
			outgoingAsks.set(requestId, { to: input.to, reason: input.ask.reason, replyFile: replyPath(resolvePeerChannelDir(input.to), requestId) });
			if (!askPoller) {
				askPoller = timers.setInterval(deliverPeerReplies, PEER_REPLY_POLL_MS);
				askPoller.unref?.();
			}
			return requestId;
		},
		peerCardShown: (message) => {
			if (message.role !== "custom" || message.customType !== PEER_REQUEST_MESSAGE_TYPE) return;
			const requestId = (message.details as { requestId?: unknown } | undefined)?.requestId;
			if (typeof requestId === "string") peerCardsInQueue.delete(requestId);
		},
		resendLostPeerCards: () => {
			for (const [requestId, card] of peerCardsInQueue) {
				if (!pending.has(requestId)) {
					peerCardsInQueue.delete(requestId);
					continue;
				}
				// Stop is respected: the card is shown, and the model answers it with the next prompt. Pi tells
				// extensions nothing of a message appended outside a run, so the card comes again only once.
				peerCardsInQueue.delete(requestId);
				try {
					pi.sendMessage(card, { triggerTurn: false });
				} catch (error) {
					console.error(`Failed to show peer request ${requestId} again:`, error);
				}
			}
		},
		reply: (input) => {
			poll();
			const request = pending.get(input.replyTo);
			if (!request || !request.expectsReply) throw new Error(`No pending supervisor request found for replyTo '${input.replyTo}'.`);
			if (request.peer) throw new Error(`Supervisor request ${input.replyTo} is a peer request; answer it with subagent_supervisor reply.`);
			if (request.runId !== input.runId) throw new Error(`Supervisor request ${input.replyTo} belongs to run ${request.runId}, not ${input.runId}.`);
			const reply = writeReply(request, input.message);
			appendSupervisorReplyEntry(pi, request, reply);
			observeRequestLifecycle(request, "resolved");
			pending.delete(request.id);
			clearForegroundSupervisorAttention(request, pending, state);
			return { replyTo: request.id, runId: request.runId, agent: request.agent };
		},
		activateTransport: () => {
			if (!started) return;
			poll();
			if (!useNativeWatcher() && hasTransportDemand()) startPolling();
		},
		findPendingAsks: (target) => {
			// Receipt-only discovery: no registration, notification, cleanup or reply writes.
			const channelDir = resolveSupervisorChannelDir(target.runId, target.agent, target.childIndex);
			let files: string[];
			try { files = fs.readdirSync(path.join(channelDir, REQUESTS_DIR)); }
			catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
				throw error;
			}
			const now = Date.now();
			return files.filter(file => file.endsWith(".json")).flatMap(file => {
				const request = parseRequestFile(path.join(channelDir, REQUESTS_DIR, file), channelDir);
				return request?.expectsReply && request.runId === target.runId
					&& request.agent === target.agent && request.childIndex === target.childIndex
					&& requestLifecycle(request, state, now, runState(request)) === "pending" ? [request.id] : [];
			}).sort();
		},
		hasPendingRequests: () => {
			if (!started) return false;
			poll();
			return pending.size > 0;
		},
		start: () => {
			if (started) return;
			started = true;
			registerParentTools();
			poll();
			if (deps.getChannelDirs) return; // Child polling starts only after a descendant launch.
			try {
				fs.mkdirSync(SUPERVISOR_CHANNEL_ROOT, { recursive: true });
				if (!useNativeWatcher()) {
					if (platform === "win32") startPolling();
					return;
				}
				watchExistingRequestDirs();
				rootWatcher = watch(SUPERVISOR_CHANNEL_ROOT, () => {
					watchExistingRequestDirs();
					poll();
					scheduleWatcherRefresh();
				});
				rootWatcher.on("error", startPolling);
				startSafetyPolling();
				scheduleWatcherRefresh();
			} catch {
				startPolling();
			}
		},
		dispose: () => {
			started = false;
			try {
				rootWatcher?.close();
			} catch {
				// Best effort during shutdown.
			}
			rootWatcher = undefined;
			for (const watcher of requestWatchers.values()) {
				try { watcher.close(); } catch {}
			}
			requestWatchers.clear();
			if (poller) timers.clearInterval(poller);
			poller = undefined;
			if (safetyPoller) timers.clearInterval(safetyPoller);
			safetyPoller = undefined;
			if (deferredWatcherRefresh) timers.clearImmediate(deferredWatcherRefresh);
			deferredWatcherRefresh = undefined;
			if (askPoller) timers.clearInterval(askPoller);
			askPoller = undefined;
			outgoingAsks.clear();
			peerCardsInQueue.clear();
			pending.clear();
			requestCorrelations.clear();
			seenFiles.clear();
		},
		pending,
		getSupervisorRequestState,
	};
}
