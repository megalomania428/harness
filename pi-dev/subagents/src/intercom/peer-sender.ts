import * as fs from "node:fs";
import * as path from "node:path";
import {
	attemptFile,
	DamagedFile,
	fileFailure,
	FileFailure,
	fileGone,
	isDamagedFile,
	isMissingFile,
	removeFile,
	reportDamagedFile,
	runFile,
} from "../shared/durable-files.ts";

/** A session as its Pi session file header names it. */
export interface PeerSessionLink {
	sessionId: string;
	sessionFile: string;
	cwd: string;
}

/** Why the `parentSession` chain stops before a session without a parent. */
export type PeerChainBreak = "missing" | "unreadable" | "cycle" | "limit";

/**
 * The sender of a peer request as the receiver reads it from session file
 * headers, never from what the request says about its sender.
 */
export interface PeerSender extends PeerSessionLink {
	/** Sessions up the `parentSession` chain, nearest first. */
	parents: PeerSessionLink[];
	/** The chain ends at a session without `parentSession`. */
	rootReached: boolean;
	chainBreak?: PeerChainBreak;
}

export const MAX_PEER_PARENT_LINKS = 32;
const MAX_HEADER_BYTES = 64 * 1024;
const HEADER_READ = "read the session file header";
/** Keeps the model's text bounded however long the header fields are; Linux paths fit (PATH_MAX). */
const MAX_SENDER_FIELD_CHARS = 4096;

interface SessionHeader {
	id: string;
	cwd: string;
	/** Absent for a session without a parent; `null` when the header's `parentSession` is not a path. */
	parentSession?: string | null;
}

type HeaderRead = { header: SessionHeader } | { error: "missing" | "unreadable"; detail: string; transient?: true };

/**
 * A failure to read, unlike a missing file or a wrong header, is `transient`: the request waits instead of being refused.
 * A wrong header is logged as damage, except in a `partial` file, which Pi may not have written whole yet.
 */
function readSessionHeader(file: string, partial = false): HeaderRead {
	const what = partial ? "check the session file header" : HEADER_READ;
	try {
		return runFile(what, file, (): HeaderRead => {
			const read = readHeaderOnce(file);
			if (typeof read !== "string") {
				reportDamagedFile(HEADER_READ, file, undefined);
				return { header: read };
			}
			if (!partial) throw new DamagedFile(read);
			return { error: "unreadable", detail: read };
		});
	} catch (error) {
		if (isMissingFile(error)) return { error: "missing", detail: "does not exist" };
		if (!(error instanceof FileFailure)) throw error;
		if (isDamagedFile(error)) return { error: "unreadable", detail: (error.cause as DamagedFile).message };
		return { error: "unreadable", detail: `cannot be read (${error.code})`, transient: true };
	}
}

/** The header of `file`, or what is wrong with its content. */
function readHeaderOnce(file: string): SessionHeader | string {
	const noHeader = "does not start with a session header";
	// Non-blocking, so a FIFO named like a session file cannot hang the poll.
	const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
	try {
		if (!fs.fstatSync(fd).isFile()) return "is not a regular file";
		const buffer = Buffer.alloc(MAX_HEADER_BYTES);
		const length = fs.readSync(fd, buffer, 0, MAX_HEADER_BYTES, 0);
		const text = buffer.subarray(0, length).toString("utf-8");
		const end = text.indexOf("\n");
		if (end < 0 && length === MAX_HEADER_BYTES) return noHeader;
		const parsed = JSON.parse((end < 0 ? text : text.slice(0, end)).replace(/\r$/, "")) as Record<string, unknown> | null;
		if (!parsed || typeof parsed !== "object" || parsed.type !== "session" || typeof parsed.id !== "string" || !parsed.id || typeof parsed.cwd !== "string") {
			return noHeader;
		}
		const parentSession = parsed.parentSession === undefined
			? undefined
			: typeof parsed.parentSession === "string" && parsed.parentSession ? parsed.parentSession : null;
		return { id: parsed.id, cwd: parsed.cwd, ...(parentSession !== undefined ? { parentSession } : {}) };
	} catch (error) {
		if (error instanceof SyntaxError) return noHeader;
		throw error;
	} finally {
		fs.closeSync(fd);
	}
}

function startsWithHeader(sessionFile: string, sessionId: string): boolean {
	const read = readSessionHeader(sessionFile, true);
	return !("error" in read) && read.header.id === sessionId;
}

/** Whether a failed write-out left `sessionFile`: it created the file, or the file is empty or this session's own. */
function leftByWriteOut(sessionFile: string, sessionId: string, existed: boolean): boolean {
	if (!existed) return true;
	try {
		if (runFile("check the session file", sessionFile, () => fs.statSync(sessionFile).size) === 0) return true;
	} catch (error) {
		if (isMissingFile(error)) return false;
		throw error;
	}
	return startsWithHeader(sessionFile, sessionId);
}

/**
 * Write out a session Pi has not written yet and answer whether the file now starts with its header.
 * Pi creates an unflushed session's file with `wx`, so `flushed` decides and a failed write removes its file.
 */
export function ensureSessionFileWritten(sessionManager: object, sessionFile: string, sessionId: string): boolean {
	const manager = sessionManager as { _rewriteFile?: () => void; flushed?: boolean };
	if (manager.flushed !== true && typeof manager._rewriteFile === "function") {
		const sessionDir = path.dirname(sessionFile);
		runFile("create the session directory", sessionDir, () => fs.mkdirSync(sessionDir, { recursive: true }));
		const what = "write out the session file";
		try {
			runFile(what, sessionFile, () => {
				const existed = !fileGone(sessionFile);
				try {
					manager._rewriteFile?.();
				} catch (error) {
					// The write error matters more than a failed cleanup, which is logged.
					attemptFile(() => {
						if (leftByWriteOut(sessionFile, sessionId, existed)) removeFile(sessionFile);
					});
					throw error;
				}
			});
		} catch (error) {
			throw fileFailure(what, sessionFile, error);
		}
		manager.flushed = true;
	}
	return startsWithHeader(sessionFile, sessionId);
}

/**
 * Read the sender a peer request names in `sender.sessionFile`: id and cwd from
 * that file's header, then the `parentSession` chain from the headers of the
 * parent files. Any other field of the claim is ignored.
 */
export function verifyPeerSender(claim: unknown): { sender: PeerSender } | { error: string; transient?: true } {
	const sessionFile = claim && typeof claim === "object" ? (claim as { sessionFile?: unknown }).sessionFile : undefined;
	if (typeof sessionFile !== "string" || !sessionFile) return { error: "sender.sessionFile is missing" };
	if (!path.isAbsolute(sessionFile) || !sessionFile.endsWith(".jsonl")) return { error: "sender.sessionFile is not an absolute path of a .jsonl file" };
	// Opened as named: lexical normalization would resolve `..` past a symbolic link differently from the OS.
	const file = sessionFile;
	const own = readSessionHeader(file);
	if ("error" in own) return { error: `the sender session file ${own.detail}`, ...(own.transient ? { transient: true as const } : {}) };

	const parents: PeerSessionLink[] = [];
	const visited = new Set([file]);
	let chainBreak: PeerChainBreak | undefined;
	let next = own.header.parentSession;
	while (next !== undefined) {
		if (next === null || !path.isAbsolute(next)) {
			chainBreak = "unreadable";
			break;
		}
		if (parents.length >= MAX_PEER_PARENT_LINKS) {
			chainBreak = "limit";
			break;
		}
		const parentFile = next;
		if (visited.has(parentFile)) {
			chainBreak = "cycle";
			break;
		}
		visited.add(parentFile);
		const parent = readSessionHeader(parentFile);
		if ("error" in parent) {
			chainBreak = parent.error;
			break;
		}
		parents.push({ sessionId: parent.header.id, sessionFile: parentFile, cwd: parent.header.cwd });
		next = parent.header.parentSession;
	}
	return {
		sender: {
			sessionId: own.header.id,
			sessionFile: file,
			cwd: own.header.cwd,
			parents,
			rootReached: chainBreak === undefined,
			...(chainBreak ? { chainBreak } : {}),
		},
	};
}

function isSessionLink(value: unknown): value is PeerSessionLink {
	if (!value || typeof value !== "object") return false;
	const link = value as Record<string, unknown>;
	return typeof link.sessionId === "string" && typeof link.sessionFile === "string" && typeof link.cwd === "string";
}

export function isPeerSender(value: unknown): value is PeerSender {
	if (!isSessionLink(value)) return false;
	const sender = value as unknown as Record<string, unknown>;
	return Array.isArray(sender.parents) && sender.parents.every(isSessionLink) && typeof sender.rootReached === "boolean";
}

function field(value: string): string {
	if (value.length <= MAX_SENDER_FIELD_CHARS) return value;
	// Count code points, not UTF-16 units, so a value of up to 4096 characters stays whole.
	const chars = Array.from(value);
	return chars.length > MAX_SENDER_FIELD_CHARS ? `${chars.slice(0, MAX_SENDER_FIELD_CHARS).join("")}…` : value;
}

/** Lines naming a verified sender, for the model's text and the card. */
export function peerSenderLines(sender: PeerSender): string[] {
	const lines = [
		`Sender session: ${field(sender.sessionId)}`,
		`Sender file: ${field(sender.sessionFile)}`,
		`Sender cwd: ${field(sender.cwd)}`,
	];
	if (sender.parents.length === 0 && sender.rootReached) {
		lines.push("Parent sessions: none");
		return lines;
	}
	lines.push("Parent sessions, nearest first:");
	for (const parent of sender.parents) lines.push(`- ${field(parent.sessionId)} (file ${field(parent.sessionFile)}, cwd ${field(parent.cwd)})`);
	if (!sender.rootReached) lines.push(`- chain cut: ${sender.chainBreak ?? "unknown"}`);
	return lines;
}
