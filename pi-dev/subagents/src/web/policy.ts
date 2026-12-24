/**
 * The durable contract of a PI WEB hosted child.
 *
 * The parent writes a never-executed top-level session file next to its own:
 * the header names the parent session and its cwd, a `session_info` entry
 * names the child, and a `custom` entry carries the policy the companion
 * restores on every open of the child before the model runs. The policy
 * records which closures the launch had (hook closures), so every open binds
 * each of them explicitly to the ledger or refuses to run.
 * The per-child ledger outside the session file records terminal stops and
 * outcomes, so they survive reconnects, reopens and daemon restarts; a child
 * without a readable ledger does not run.
 */
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ChildRuntimeConfig } from "../runs/shared/child-runtime-config.ts";
import { prunedForkRecoveryPath } from "../shared/pruned-fork.ts";
import type { AcceptanceRole } from "../shared/types.ts";
import { getAgentDir } from "../shared/utils.ts";
import { PI_WEB_SUPPORTED_PI_VERSION } from "./daemon.ts";
import type { WebChildTurnOutcome } from "./registry.ts";

export const WEB_CHILD_POLICY_TYPE = "pi-subagents.web-child-policy";
export const SESSION_VERSION = 3;

export type WebSystemPromptMode = "replace" | "append";

/**
 * The child runtime config as data, plus the paths of the values data cannot
 * carry (closures, Maps, class instances). `runtimeState` is not recorded: the
 * child hooks build a fresh child-safe state when it is absent.
 */
export interface SerializedChildRuntimeConfig {
	config: Record<string, unknown>;
	bindings: string[];
}

/**
 * Closures of the launch config that only report to the observing parent run.
 * Every open binds the first two to the ledger and leaves the others out,
 * which the child hooks treat as "no observer".
 */
export const WEB_CHILD_DETACHED_BINDINGS: readonly string[] = [
	"structuredOutput.capture", "watchdogStatus", "holdFinalDrain", "hasPendingSupervisorRequest", "toolDiagnostic", "runtimeAcknowledgements",
];

export interface WebChildDetachedSinks {
	structuredOutput(value: unknown, acceptanceReport: unknown): void;
	watchdogStatus(event: unknown): void;
}

/**
 * What the companion of a child needs: the output file, the effective acceptance
 * and the staged index baseline of the launch, to write its report and the result
 * of its request. A value that data cannot carry is left out and named in
 * `unserializable`. `timeoutMs` and `deadlineAt` (epoch milliseconds) are the
 * run timeout of the launch and the absolute time it ends the request that
 * carries the task, which `launchRequestId` names before the task is sent.
 * `toolTimeoutMs` is the resolved limit of one tool call, `checkpointBeforeDeadlineMs`
 * how long before the deadline the child is asked for a handoff, `outputClaimPath`
 * the claim of the output path of a `workflowScript` step, `outputMode` and
 * `acceptanceReportOptional` the output and acceptance modes of the launch and
 * `artifactsDir` where acceptance writes its evidence.
 */
export interface WebChildAsyncReport {
	outputPath?: string;
	acceptance?: unknown;
	stagedIndexBaseline?: unknown;
	timeoutMs?: number;
	deadlineAt?: number;
	toolTimeoutMs?: number;
	checkpointBeforeDeadlineMs?: number;
	launchRequestId?: string;
	outputClaimPath?: string;
	outputMode?: "inline" | "file-only";
	acceptanceReportOptional?: boolean;
	artifactsDir?: string;
	unserializable?: string[];
	/** What the parent checks the launch with, from its agent; absent in children launched before release p005. */
	completionGuard?: WebChildCompletionGuard;
}

/**
 * What the parent checks a launch with, which a resume of the child applies again: the tool contract of the agent
 * before the launch and its completion guard after its turns.
 */
export interface WebChildCompletionGuard {
	enabled?: boolean;
	mutationTools?: string[];
	acceptanceRole?: AcceptanceRole;
	tools?: string[];
	excludeTools?: string[];
	mcpDirectTools?: string[];
}

function isLosslessJson(value: unknown): boolean {
	if (value === null) return true;
	if (typeof value === "string" || typeof value === "boolean") return true;
	if (typeof value === "number") return Number.isFinite(value);
	if (Array.isArray(value)) return value.every(isLosslessJson);
	if (typeof value !== "object") return false;
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return false;
	return Object.values(value).every((item) => item === undefined || isLosslessJson(item));
}

/** The report description for a launch; values that do not survive JSON are named, not stored. */
export function createWebChildAsyncReport(input: { outputPath?: string; acceptance?: unknown; stagedIndexBaseline?: unknown; timeoutMs?: number; deadlineAt?: number; toolTimeoutMs?: number; checkpointBeforeDeadlineMs?: number; launchRequestId?: string; outputClaimPath?: string; outputMode?: "inline" | "file-only"; acceptanceReportOptional?: boolean; artifactsDir?: string; completionGuard?: WebChildCompletionGuard }): WebChildAsyncReport {
	const unserializable: string[] = [];
	const report: WebChildAsyncReport = {};
	if (input.outputPath !== undefined) report.outputPath = input.outputPath;
	if (input.launchRequestId !== undefined) report.launchRequestId = input.launchRequestId;
	if (input.toolTimeoutMs !== undefined) report.toolTimeoutMs = input.toolTimeoutMs;
	if (input.outputClaimPath !== undefined) report.outputClaimPath = input.outputClaimPath;
	if (input.outputMode !== undefined) report.outputMode = input.outputMode;
	if (input.acceptanceReportOptional !== undefined) report.acceptanceReportOptional = input.acceptanceReportOptional;
	if (input.artifactsDir !== undefined) report.artifactsDir = input.artifactsDir;
	if (input.completionGuard !== undefined) report.completionGuard = JSON.parse(JSON.stringify(input.completionGuard));
	if (input.timeoutMs !== undefined && input.deadlineAt !== undefined) {
		report.timeoutMs = input.timeoutMs;
		report.deadlineAt = input.deadlineAt;
		if (input.checkpointBeforeDeadlineMs !== undefined) report.checkpointBeforeDeadlineMs = input.checkpointBeforeDeadlineMs;
	}
	for (const key of ["acceptance", "stagedIndexBaseline"] as const) {
		const value = input[key];
		if (value === undefined) continue;
		if (isLosslessJson(value)) report[key] = JSON.parse(JSON.stringify(value));
		else unserializable.push(key);
	}
	if (unserializable.length > 0) report.unserializable = unserializable;
	return report;
}

/** What a launch passes about itself; the factory adds the id of the request that carries the task. */
export type WebChildReportInput = Omit<Parameters<typeof createWebChildAsyncReport>[0], "launchRequestId">;

export interface WebChildPolicyBody {
	schemaVersion: 1;
	piVersion: string;
	runId: string;
	agent: string;
	childIndex: number;
	cwd: string;
	parentSessionFile: string;
	parentSessionId?: string;
	model?: string;
	tools?: string[];
	excludeTools?: string[];
	systemPromptMode: WebSystemPromptMode;
	agentPrompt: string;
	noSkills: boolean;
	noContextFiles: boolean;
	runtime: SerializedChildRuntimeConfig;
	/** What the companion of the child needs to write its report and the result of its request (the name is kept for children of release p002). */
	asyncReport?: WebChildAsyncReport;
}

export interface WebChildPolicy extends WebChildPolicyBody {
	digest: string;
}

function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (value && typeof value === "object") {
		const record = value as Record<string, unknown>;
		return `{${Object.keys(record).filter((key) => record[key] !== undefined).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
	}
	return JSON.stringify(value);
}

export function webChildPolicyDigest(body: WebChildPolicyBody): string {
	return createHash("sha256").update(canonicalJson(body)).digest("hex");
}

function serializeValue(value: unknown, at: string, bindings: string[]): unknown {
	if (typeof value === "function" || typeof value === "bigint" || typeof value === "symbol") {
		bindings.push(at);
		return undefined;
	}
	if (value === null || typeof value !== "object") return value;
	if (Array.isArray(value)) return value.map((item, index) => serializeValue(item, `${at}[${index}]`, bindings) ?? null);
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) {
		bindings.push(at);
		return undefined;
	}
	const result: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(value)) {
		const serialized = serializeValue(item, at ? `${at}.${key}` : key, bindings);
		if (serialized !== undefined) result[key] = serialized;
	}
	return result;
}

export function serializeChildRuntimeConfig(config: ChildRuntimeConfig): SerializedChildRuntimeConfig {
	const { runtimeState: _runtimeState, ...rest } = config;
	const bindings: string[] = [];
	const serialized = serializeValue(rest, "", bindings) as Record<string, unknown>;
	return { config: serialized, bindings };
}

/**
 * Rebuild the runtime config for an open without the launching run. Every
 * closure the launch had is either bound to a detached sink or known to be an
 * optional observer; anything else cannot be restored and is an error.
 */
export function deserializeChildRuntimeConfig(serialized: SerializedChildRuntimeConfig, sinks: WebChildDetachedSinks): ChildRuntimeConfig {
	const unsupported = serialized.bindings.filter((binding) => !WEB_CHILD_DETACHED_BINDINGS.includes(binding));
	if (unsupported.length > 0) {
		throw new Error(`the agent runtime needs ${unsupported.join(", ")} of the run that launched it, which cannot be restored without that run`);
	}
	const config = structuredClone(serialized.config) as unknown as ChildRuntimeConfig;
	if (serialized.bindings.includes("structuredOutput.capture") && config.structuredOutput) {
		config.structuredOutput = { ...config.structuredOutput, capture: (value, acceptanceReport) => sinks.structuredOutput(value, acceptanceReport) };
	}
	if (serialized.bindings.includes("watchdogStatus")) config.watchdogStatus = (event) => sinks.watchdogStatus(event);
	return config;
}

const WEB_CHILD_LABEL_MAX_LENGTH = 200;

/** The label a child carries in its parent's session tree and completion notice. */
export function webChildLabel(agent: string, runId: string): string {
	const text = `${agent}, pi-subagents run ${runId}`.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu, " ").trim();
	const characters = Array.from(text);
	return characters.length <= WEB_CHILD_LABEL_MAX_LENGTH ? text : characters.slice(0, WEB_CHILD_LABEL_MAX_LENGTH).join("").trim();
}

export function createWebChildPolicy(body: Omit<WebChildPolicyBody, "schemaVersion" | "piVersion">): WebChildPolicy {
	const complete: WebChildPolicyBody = { schemaVersion: 1, piVersion: PI_WEB_SUPPORTED_PI_VERSION, ...body };
	return { ...complete, digest: webChildPolicyDigest(complete) };
}

/** Parse and verify a policy entry; returns an error text for anything not exactly as written. */
export function verifyWebChildPolicy(data: unknown): { policy: WebChildPolicy } | { error: string } {
	if (!data || typeof data !== "object") return { error: "the policy entry is not an object" };
	const policy = data as Partial<WebChildPolicy>;
	if (policy.schemaVersion !== 1) return { error: `unsupported policy schema ${String(policy.schemaVersion)}` };
	if (typeof policy.digest !== "string") return { error: "the policy has no digest" };
	const { digest, ...body } = policy as WebChildPolicy;
	if (webChildPolicyDigest(body) !== digest) return { error: "the policy digest does not match its content" };
	if (typeof body.runId !== "string" || typeof body.agent !== "string" || typeof body.cwd !== "string" || typeof body.agentPrompt !== "string") {
		return { error: "the policy is missing required fields" };
	}
	if (body.systemPromptMode !== "replace" && body.systemPromptMode !== "append") return { error: "the policy has an unknown system prompt mode" };
	const runtime = body.runtime as Partial<SerializedChildRuntimeConfig> | undefined;
	if (!runtime || typeof runtime.config !== "object" || runtime.config === null || !Array.isArray(runtime.bindings) || !runtime.bindings.every((binding) => typeof binding === "string")) {
		return { error: "the policy has no valid runtime config" };
	}
	return { policy: policy as WebChildPolicy };
}

/** Find the policy entry of a session, if it is a PI WEB hosted child. */
export function findWebChildPolicyEntry(entries: readonly unknown[], digest?: string): unknown | undefined {
	for (const entry of entries) {
		const record = entry as { type?: unknown; customType?: unknown; data?: unknown };
		if (record?.type !== "custom" || record.customType !== WEB_CHILD_POLICY_TYPE) continue;
		if (digest === undefined || (record.data as { digest?: unknown } | null)?.digest === digest) return record.data ?? null;
	}
	return undefined;
}

/** Fields of the runtime config that name one launch – its run, supervisor channel and place among nested runs – not the contract a child restores. */
const WEB_CHILD_LAUNCH_RUNTIME_KEYS: ReadonlySet<string> = new Set(["runId", "supervisorChannelDir", "nestedRoute", "nestedParent", "runFanoutBudget"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The runtime config of a policy without what names its launch, the run id of its watchdog included. */
function webChildRuntimeContract(runtime: SerializedChildRuntimeConfig): SerializedChildRuntimeConfig {
	const config = Object.fromEntries(Object.entries(runtime.config).filter(([key]) => !WEB_CHILD_LAUNCH_RUNTIME_KEYS.has(key)));
	if (isPlainRecord(config.childWatchdog)) {
		const { runId: _runId, ...watchdog } = config.childWatchdog;
		config.childWatchdog = watchdog;
	}
	return { config, bindings: runtime.bindings };
}

/**
 * The digest of the contract a policy restores: everything but what names one launch – its run id, report and launch
 * fields of the runtime – and the versions of the release that wrote it, which a resume after an update writes anew.
 */
export function webChildContractDigest(policy: WebChildPolicy): string {
	const { digest: _digest, schemaVersion: _schemaVersion, piVersion: _piVersion, runId: _runId, asyncReport: _asyncReport, runtime, ...contract } = policy;
	return createHash("sha256").update(canonicalJson({ ...contract, runtime: webChildRuntimeContract(runtime) })).digest("hex");
}

/**
 * The policy of a new launch in the session of a child: its stored contract, with the run id, report and
 * launch fields of the runtime of that launch, as a fresh launch would record them.
 */
export function reviveWebChildPolicy(stored: WebChildPolicy, launch: { runId: string; runtime: SerializedChildRuntimeConfig; asyncReport: WebChildAsyncReport }): WebChildPolicy {
	const { digest: _digest, schemaVersion: _schemaVersion, piVersion: _piVersion, runId: _runId, asyncReport: _asyncReport, ...contract } = stored;
	const config = webChildRuntimeContract(stored.runtime).config;
	for (const [key, value] of Object.entries(launch.runtime.config)) {
		if (WEB_CHILD_LAUNCH_RUNTIME_KEYS.has(key) && value !== undefined) config[key] = value;
	}
	const storedWatchdog = stored.runtime.config.childWatchdog;
	if (isPlainRecord(storedWatchdog) && storedWatchdog.runId !== undefined && isPlainRecord(config.childWatchdog)) {
		config.childWatchdog = { ...config.childWatchdog, runId: launch.runId };
	}
	return createWebChildPolicy({ ...contract, runId: launch.runId, runtime: { config, bindings: stored.runtime.bindings }, asyncReport: webChildRevivedReport(stored.asyncReport, launch.asyncReport) });
}

/**
 * The report of a resumed launch: its own, with the acceptance of the launch the child restored, which the
 * stored agent prompt asks for, rather than one computed anew for the new task.
 */
function webChildRevivedReport(stored: WebChildAsyncReport | undefined, launch: WebChildAsyncReport): WebChildAsyncReport {
	const { acceptance: _acceptance, acceptanceReportOptional: _optional, unserializable, ...report } = launch;
	const kept = (unserializable ?? []).filter((key) => key !== "acceptance");
	if (stored?.unserializable?.includes("acceptance")) kept.push("acceptance");
	return {
		...report,
		...(stored?.acceptance !== undefined ? { acceptance: stored.acceptance } : {}),
		...(stored?.acceptanceReportOptional !== undefined ? { acceptanceReportOptional: stored.acceptanceReportOptional } : {}),
		...(kept.length > 0 ? { unserializable: kept } : {}),
	};
}

/**
 * Moves the runtime config the hooks of an open child read from to the launch of a policy, in place: the launch
 * fields, and the run id of the watchdog, whose object the watchdog holds and reads for every status it writes.
 */
export function applyWebChildLaunchIdentity(config: Record<string, unknown>, policy: WebChildPolicy): void {
	for (const key of WEB_CHILD_LAUNCH_RUNTIME_KEYS) config[key] = policy.runtime.config[key];
	if (isPlainRecord(config.childWatchdog) && config.childWatchdog.runId !== undefined) config.childWatchdog.runId = policy.runId;
}

/** The verified policy its ledger names, read from the child's session file; throws why there is none. */
export function readWebChildPolicy(ledger: WebChildLedger): WebChildPolicy {
	let text: string;
	try {
		text = fs.readFileSync(ledger.sessionFile, "utf8");
	} catch (error) {
		throw new Error(`the session file of child ${ledger.sessionId} cannot be read: ${error instanceof Error ? error.message : String(error)}`);
	}
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		let entry: unknown;
		try { entry = JSON.parse(line); } catch { continue; }
		const data = findWebChildPolicyEntry([entry], ledger.digest);
		if (data === undefined) continue;
		const verified = verifyWebChildPolicy(data);
		if ("error" in verified) throw new Error(`the policy of child ${ledger.sessionId} is damaged: ${verified.error}`);
		return verified.policy;
	}
	throw new Error(`the session file of child ${ledger.sessionId} has no policy for its ledger`);
}

export interface WebChildSessionAllocation {
	sessionId: string;
	sessionFile: string;
	timestamp: string;
}

function entryId(): string {
	return randomUUID().slice(0, 8);
}

/** Choose the id and file name of a new child in the parent's session directory, the way Pi names sessions. */
export function allocateWebChildSessionFile(sessionDir: string): WebChildSessionAllocation {
	const sessionId = randomUUID();
	const timestamp = new Date().toISOString();
	return { sessionId, timestamp, sessionFile: path.join(sessionDir, `${timestamp.replace(/[:.]/g, "-")}_${sessionId}.jsonl`) };
}

/** Recover the allocation from a file name produced by `allocateWebChildSessionFile`. */
export function parseWebChildSessionFile(sessionFile: string): WebChildSessionAllocation | undefined {
	const match = /^(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)_([0-9a-f-]{36})\.jsonl$/.exec(path.basename(sessionFile));
	if (!match) return undefined;
	const [, stamp, sessionId] = match;
	const timestamp = `${stamp!.slice(0, 13)}:${stamp!.slice(14, 16)}:${stamp!.slice(17, 19)}.${stamp!.slice(20, 23)}Z`;
	return { sessionId: sessionId!, timestamp, sessionFile };
}

/**
 * Atomically write a never-executed child session file. The entries of a prepared fork go between the header and
 * the child's own entries, so the child's branch runs through the parent's history to its name and policy.
 */
export function prepareWebChildSessionFile(input: { allocation: WebChildSessionAllocation; parentSessionFile: string; cwd: string; name: string; policy: WebChildPolicy; inherited?: readonly Record<string, unknown>[] }): void {
	const { sessionId, sessionFile, timestamp } = input.allocation;
	const inherited = input.inherited ?? [];
	const usedIds = new Set(inherited.map((entry) => entry.id));
	const newEntryId = (): string => {
		let id = entryId();
		while (usedIds.has(id)) id = entryId();
		usedIds.add(id);
		return id;
	};
	const infoId = newEntryId();
	const policyId = newEntryId();
	const lines = [
		{ type: "session", version: SESSION_VERSION, id: sessionId, timestamp, cwd: input.cwd, parentSession: input.parentSessionFile, piSubagentsChild: true },
		...inherited,
		{ type: "session_info", id: infoId, parentId: inherited.at(-1)?.id ?? null, timestamp, name: input.name.replace(/[\r\n]+/g, " ").trim() || input.policy.agent },
		{ type: "custom", customType: WEB_CHILD_POLICY_TYPE, data: input.policy, id: policyId, parentId: infoId, timestamp },
	];
	const content = `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`;
	const sessionDir = path.dirname(sessionFile);
	const temporary = path.join(sessionDir, `.${path.basename(sessionFile)}.${process.pid}.tmp`);
	fs.mkdirSync(sessionDir, { recursive: true });
	try {
		fs.writeFileSync(temporary, content, { flag: "wx" });
		if (fs.existsSync(sessionFile)) throw new Error(`Child session file already exists: ${sessionFile}`);
		fs.renameSync(temporary, sessionFile);
	} catch (error) {
		fs.rmSync(temporary, { force: true });
		throw error;
	}
}

/** The history of a PI WEB child forked from its parent, or why the child cannot have it. */
export type WebChildFork = { entries: Record<string, unknown>[]; recovery?: Buffer } | { failure: string };

/** The fork of each PI WEB child by its session file, from the allocation of the file until its launch takes it. */
const webChildForks = new Map<string, WebChildFork>();
/** Fork children whose call ended before their launch took the fork; that launch is refused and drops the mark. */
const releasedWebChildForks = new Set<string>();

export function registerWebChildFork(sessionFile: string, fork: WebChildFork): void {
	releasedWebChildForks.delete(sessionFile);
	webChildForks.set(sessionFile, fork);
}

/** The call of the child ended: a fork no launch took goes, and a launch still to come is refused rather than started without it. */
export function releaseWebChildFork(sessionFile: string): void {
	if (webChildForks.delete(sessionFile)) releasedWebChildForks.add(sessionFile);
}

/** Take the history of a fork child for its file, undefined for a child that is not a fork; throws why a fork child cannot have it. */
export function webChildFork(sessionFile: string): { entries: Record<string, unknown>[]; recovery?: Buffer } | undefined {
	if (releasedWebChildForks.delete(sessionFile)) throw new Error("the call that prepared the fork of the parent for this child has ended");
	const fork = webChildForks.get(sessionFile);
	webChildForks.delete(sessionFile);
	if (fork && "failure" in fork) throw new Error(fork.failure);
	return fork;
}

/** Read a prepared fork and its pruning recovery into memory and remove their files: the child no longer depends on them. */
export function takeWebFork(forkFile: string): WebChildFork {
	let removing = false;
	const recoveryFile = prunedForkRecoveryPath(forkFile);
	try {
		const entries = readWebForkEntries(forkFile);
		let recovery: Buffer | undefined;
		try {
			recovery = fs.readFileSync(recoveryFile);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				throw new Error(`unread recovery stays at ${recoveryFile}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		removing = true;
		removeWebForkFiles(forkFile);
		return recovery ? { entries, recovery } : { entries };
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		const recovery = removing ? "" : `; recovery, if present, stays at ${recoveryFile}`;
		const failure = `could not take the fork of the parent ${forkFile}: ${detail}${recovery}`;
		console.error(`[pi-subagents] ${failure}`);
		return { failure };
	}
}

/** The entries of a prepared fork after its header: the parent's branch up to its leaf. */
function readWebForkEntries(forkFile: string): Record<string, unknown>[] {
	const lines = fs.readFileSync(forkFile, "utf8").split("\n").filter((line) => line.trim());
	const [header, ...entries] = lines.map((line) => JSON.parse(line) as unknown);
	if ((header as { type?: unknown } | null)?.type !== "session") throw new Error(`the fork file ${forkFile} does not start with a session header`);
	if (!entries.every((entry): entry is Record<string, unknown> => typeof (entry as { id?: unknown } | null)?.id === "string")) {
		throw new Error(`the fork file ${forkFile} holds an entry without an id`);
	}
	return entries;
}

/** Remove a fork file, its pruning recovery and the forks directory once it is empty; other forks of the parent keep it. */
export function removeWebForkFiles(forkFile: string): void {
	const failures: string[] = [];
	for (const file of [forkFile, prunedForkRecoveryPath(forkFile)]) {
		try {
			fs.rmSync(file, { force: true });
		} catch (error) {
			failures.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	const dir = path.dirname(forkFile);
	try {
		fs.rmdirSync(dir);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") {
			failures.push(`${dir}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
	if (failures.length) throw new Error(failures.join("; "));
}

export type WebChildLedgerState = "prepared" | "running" | "settled" | "failed" | "aborted" | "stopped" | "unknown";

const WEB_CHILD_LEDGER_STATES: readonly WebChildLedgerState[] = ["prepared", "running", "settled", "failed", "aborted", "stopped", "unknown"];

/** What the companion records about one request of a child when the request is settled. */
export interface WebChildRequestResult {
	requestId: string;
	outcome: WebChildTurnOutcome;
	error?: string;
	finalOutput?: string;
	savedOutputPath?: string;
	outputSaveError?: string;
	outputFatal?: boolean;
	structuredOutput?: { value: unknown; acceptanceReport?: unknown };
	structuredOutputError?: string;
	structuredAcceptanceReportError?: string;
	acceptance?: unknown;
}

export interface WebChildLedger {
	schemaVersion: 1;
	sessionId: string;
	sessionFile: string;
	cwd: string;
	parentSessionFile: string;
	runId: string;
	/** Run ids of the earlier launches in this session, oldest first; `runId` is the latest. */
	runIds?: string[];
	agent: string;
	digest: string;
	/** `async`: a tracked child of the parent's PI WEB session (every child since p003); absent in old records means an untracked `sync` child of p002. */
	mode?: "async" | "sync";
	state: WebChildLedgerState;
	updatedAt: string;
	error?: string;
	terminated?: { at: string; reason: string };
	/** Outcome of the last turn that carried a correlated request, written by the companion. */
	lastTurn?: { requestIds: string[]; outcome: WebChildTurnOutcome; at: string; error?: string };
	/** Result of the request that carried the task, frozen when that request closed; later requests never change it. */
	launchResult?: WebChildRequestResult;
	/** The latest structured output the child captured. */
	structuredOutput?: { value: unknown; acceptanceReport?: unknown; at: string };
	/** The latest watchdog status the child reported. */
	watchdog?: { event: unknown; at: string };
	/** Tool calls counted against the agent's tool budget over every open of the child. */
	toolBudgetUsed?: number;
}

export function webChildLedgerDir(): string {
	return path.join(getAgentDir(), "pi-subagents", "web-children");
}

function ledgerPath(sessionId: string): string {
	if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(sessionId)) throw new Error(`Invalid child session id '${sessionId}'.`);
	return path.join(webChildLedgerDir(), `${sessionId}.json`);
}

/** The ledger of a child, or why there is none usable. */
export function loadWebChildLedger(sessionId: string): { ledger: WebChildLedger } | { error: string; missing?: boolean } {
	let target: string;
	try {
		target = ledgerPath(sessionId);
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
	let text: string;
	try {
		text = fs.readFileSync(target, "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return { missing: code === "ENOENT", error: code === "ENOENT" ? `the child has no pi-subagents ledger (${target})` : `the pi-subagents ledger ${target} cannot be read: ${(error as Error).message}` };
	}
	let parsed: Partial<WebChildLedger>;
	try {
		parsed = JSON.parse(text) as Partial<WebChildLedger>;
	} catch {
		return { error: `the pi-subagents ledger ${target} is not valid JSON` };
	}
	if (parsed?.schemaVersion !== 1 || parsed.sessionId !== sessionId || typeof parsed.digest !== "string") {
		return { error: `the pi-subagents ledger ${target} does not describe this child` };
	}
	// A damaged ledger may have lost its tombstone, so anything but the full
	// shape written by this package is unusable.
	const strings = ["sessionFile", "cwd", "parentSessionFile", "runId", "agent", "updatedAt"] as const;
	const terminated = parsed.terminated;
	if (
		strings.some((key) => typeof parsed[key] !== "string")
		|| !WEB_CHILD_LEDGER_STATES.includes(parsed.state as WebChildLedgerState)
		|| (terminated !== undefined && (typeof terminated !== "object" || terminated === null || typeof terminated.reason !== "string" || typeof terminated.at !== "string"))
		|| (parsed.state === "stopped" && terminated === undefined)
		|| (parsed.toolBudgetUsed !== undefined && !(Number.isSafeInteger(parsed.toolBudgetUsed) && parsed.toolBudgetUsed >= 0))
		|| (parsed.runIds !== undefined && !(Array.isArray(parsed.runIds) && parsed.runIds.every((id) => typeof id === "string")))
	) {
		return { error: `the pi-subagents ledger ${target} is incomplete or damaged` };
	}
	return { ledger: parsed as WebChildLedger };
}

/** Read a bounded header prefix, never the session's message history. */
export function readWebSessionHeader(file: string): Record<string, unknown> | undefined {
	let fd: number | undefined;
	try {
		fd = fs.openSync(file, "r");
		const buffer = Buffer.alloc(1024);
		const chunks: Buffer[] = [];
		for (let total = 0; total < 65536; total += buffer.length) {
			const count = fs.readSync(fd, buffer, 0, buffer.length, null);
			const newline = buffer.subarray(0, count).indexOf(10);
			chunks.push(Buffer.from(buffer.subarray(0, newline < 0 ? count : newline)));
			if (newline >= 0 || count === 0) {
				const header: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
				return header && typeof header === "object"
					? header as Record<string, unknown> : undefined;
			}
		}
	} catch { /* no trustworthy header */ }
	finally {
		if (fd !== undefined) {
			try { fs.closeSync(fd); } catch { /* header recovery is best effort */ }
		}
	}
	return undefined;
}

export function hasWebChildLedger(sessionId: string): boolean {
	try { fs.lstatSync(ledgerPath(sessionId)); return true; }
	catch { return false; }
}

export function readWebChildLedger(sessionId: string): WebChildLedger | undefined {
	const loaded = loadWebChildLedger(sessionId);
	return "ledger" in loaded ? loaded.ledger : undefined;
}

export function writeWebChildLedger(ledger: WebChildLedger): void {
	const target = ledgerPath(ledger.sessionId);
	fs.mkdirSync(path.dirname(target), { recursive: true });
	const temporary = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
	// The ledger carries terminal stops: flush the file and the rename, so a
	// crash cannot bring back an older version without the tombstone.
	try {
		const fd = fs.openSync(temporary, "w");
		try {
			fs.writeFileSync(fd, `${JSON.stringify(ledger, null, 2)}\n`);
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		fs.renameSync(temporary, target);
	} catch (error) {
		try { fs.rmSync(temporary, { force: true }); } catch { /* preserve the write error */ }
		throw error;
	}
	syncDirectory(path.dirname(target));
}

/** Errors of platforms that cannot open or flush a directory at all. */
const DIRECTORY_SYNC_UNSUPPORTED = new Set(["EISDIR", "EINVAL", "ENOTSUP", "EPERM", "EBADF"]);

function syncDirectory(dir: string): void {
	let fd: number | undefined;
	try {
		fd = fs.openSync(dir, "r");
		fs.fsyncSync(fd);
	} catch (error) {
		// Where a directory cannot be flushed the file itself is; a failing flush
		// (EIO and the like) may lose the rename and is a failed write.
		if (!DIRECTORY_SYNC_UNSUPPORTED.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
	}
}

/** Record the terminal stop of a child; a stop that cannot be recorded throws. */
export function recordWebChildTombstone(sessionId: string, reason: string): WebChildLedger {
	const loaded = loadWebChildLedger(sessionId);
	if (!("ledger" in loaded)) throw new Error(`the stop could not be recorded: ${loaded.error}`);
	const recorded = updateWebChildLedger(sessionId, { state: "stopped", terminated: { at: new Date().toISOString(), reason } });
	if (!recorded) throw new Error("the stop could not be recorded: the child state file disappeared");
	return recorded;
}

export function updateWebChildLedger(sessionId: string, update: Partial<Omit<WebChildLedger, "schemaVersion" | "sessionId">>): WebChildLedger | undefined {
	const current = readWebChildLedger(sessionId);
	if (!current) return undefined;
	// A terminal stop is final: later outcome updates never clear it.
	const next: WebChildLedger = { ...current, ...update, terminated: current.terminated ?? update.terminated, updatedAt: new Date().toISOString() };
	if (current.terminated) next.state = "stopped";
	writeWebChildLedger(next);
	return next;
}

export function listWebChildLedgers(parentSessionFile?: string, problems?: string[]): WebChildLedger[] {
	let names: string[];
	try {
		names = fs.readdirSync(webChildLedgerDir());
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") problems?.push(`Cannot list PI WEB child ledgers: ${String(error)}`);
		return [];
	}
	return names
		.filter((name) => name.endsWith(".json"))
		.map((name) => {
			const loaded = loadWebChildLedger(name.slice(0, -".json".length));
			if ("ledger" in loaded) return loaded.ledger;
			problems?.push(loaded.error);
			return undefined;
		})
		.filter((ledger): ledger is WebChildLedger => ledger !== undefined && (parentSessionFile === undefined || ledger.parentSessionFile === parentSessionFile))
		.sort((left, right) => left.updatedAt.localeCompare(right.updatedAt));
}

/** The children `reference` names: by session id or any run id of the child, otherwise by a session id prefix. */
export function matchWebChildLedgers(ledgers: readonly WebChildLedger[], reference: string): WebChildLedger[] {
	const value = reference.trim();
	if (!value) return [];
	const exact = ledgers.filter((ledger) => ledger.sessionId === value || ledger.runId === value || ledger.runIds?.includes(value) === true);
	return exact.length > 0 ? exact : ledgers.filter((ledger) => ledger.sessionId.startsWith(value));
}
