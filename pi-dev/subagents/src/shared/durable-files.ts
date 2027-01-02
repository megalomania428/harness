/**
 * Operations on state files that processes share, for local file systems of Linux and macOS. Only ENOENT means that a
 * file is missing; any other failure is retried briefly, logged with its path and code, and thrown.
 */
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { waitForFileSystemRetry } from "./file-system-retry.ts";

const RETRYABLE_CODES = new Set(["EACCES", "EBUSY", "EPERM", "EIO", "EAGAIN"]);
/** 85 ms in all: a synchronous wait stops every session of a PI WEB daemon. */
const RETRY_DELAYS_MS: readonly number[] = [10, 25, 50];
/** Cleanup may remove an empty directory between its creation and the write into it; a recreated one is fresh. */
const WRITE_ATTEMPTS = 10;
const NO_HARD_LINK_CODES = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EISDIR"]);
const DAMAGED = "damaged";

/** A failed file operation that is logged already; `code` is the system code or `damaged`. */
export class FileFailure extends Error {
	readonly code: string;

	constructor(message: string, code: string, cause: unknown) {
		super(message, { cause });
		this.name = "FileFailure";
		this.code = code;
	}
}

/** Thrown by an operation of `runFile` that finds the content of its file wrong. */
export class DamagedFile extends Error {
	readonly code = DAMAGED;
}

class NoHardLinks extends Error {
	readonly code: string;

	constructor(code: string, cause: unknown) {
		super("hard links are not supported", { cause });
		this.code = code;
	}
}

const LEFTOVER_RETRY_MS = 5_000;
const MEMORY_KEY = "pi-subagents.durable-files.v1";

/** How a file that is written whole is written. */
export interface WholeFileOptions {
	/** Only the owner may read the file and a directory made for it; otherwise the umask decides. */
	ownerOnly?: boolean;
	/** False for a file whose loss at a power cut costs nothing: it is replaced whole all the same. */
	flush?: boolean;
}

interface FileMemory {
	passes: number;
	/** The next wait of the ladder that the files of one `sharedWaits` block take together. */
	sharedWait?: number;
	/** The code each operation on a file failed with last, until it succeeds or the file is gone. */
	failing: Map<string, string>;
	/** The operations that found their file damaged, until they find it whole or gone. */
	damaged: Set<string>;
	/** Files nobody needs whose removal failed, each with the files to remove once it is gone. */
	leftovers: Map<string, Set<string>>;
	leftoverTimer?: ReturnType<typeof setInterval>;
}

/** One per process: Pi evaluates the extension again on `/reload` and for another cwd. */
function memory(): FileMemory {
	const slot = globalThis as Record<PropertyKey, unknown>;
	const key = Symbol.for(MEMORY_KEY);
	slot[key] ??= { passes: 0, failing: new Map(), damaged: new Set(), leftovers: new Map() } satisfies FileMemory;
	return slot[key] as FileMemory;
}

function failureKey(what: string, file: string): string {
	return `${what}\0${file}`;
}

function forgetFailure(key: string): void {
	memory().failing.delete(key);
	memory().damaged.delete(key);
}

function errorCode(error: unknown): string {
	return (error as NodeJS.ErrnoException | undefined)?.code ?? (error instanceof Error ? error.message : String(error));
}

export function isMissingFile(error: unknown): boolean {
	return errorCode(error) === "ENOENT";
}

export function isDamagedFile(error: unknown): boolean {
	return error instanceof FileFailure && error.code === DAMAGED;
}

/**
 * Run one timed pass. The next pass is the retry of a failure this one meets again: such an operation is tried once,
 * without a wait or another log line, until it succeeds or fails with another code.
 */
export function filePass<T>(run: () => T): T {
	const state = memory();
	state.passes++;
	try {
		return run();
	} finally {
		state.passes--;
	}
}

/**
 * Let all files `run` touches wait one ladder together: a listing of many failing files stops the process for 85 ms
 * in all, not for each file.
 */
export function sharedWaits<T>(run: () => T): T {
	const state = memory();
	const outer = state.sharedWait;
	state.sharedWait ??= 0;
	try {
		return run();
	} finally {
		if (outer === undefined) state.sharedWait = undefined;
	}
}

/** Log a failure to `what` with `file` and return it as an error to throw. */
export function fileFailure(what: string, file: string, error: unknown): FileFailure {
	if (error instanceof FileFailure) return error;
	const code = errorCode(error);
	const where = error instanceof NoHardLinks ? `hard links are not supported by the file system of ${file}` : file;
	const message = `Could not ${what}: ${where} (${error instanceof DamagedFile ? `${code}: ${error.message}` : code})`;
	const key = failureKey(what, file);
	const { passes, failing, damaged } = memory();
	if (error instanceof DamagedFile) {
		// A damaged file stays so: one line says it all, outside a pass too.
		if (!damaged.has(key)) console.error(`[pi-subagents] ${message}`);
		damaged.add(key);
		failing.delete(key);
	} else {
		if (passes === 0 || failing.get(key) !== code) console.error(`[pi-subagents] ${message}`);
		failing.set(key, code);
	}
	return new FileFailure(message, code, error);
}

/** Log once that `file` is damaged where its reader goes on without the damaged part; no `detail` when it is whole. */
export function reportDamagedFile(what: string, file: string, detail: string | undefined): void {
	if (detail === undefined) forgetFailure(failureKey(what, file));
	else fileFailure(what, file, new DamagedFile(detail));
}

/** The wait before the next attempt; throws when there is none, ENOENT as it came. */
function nextDelay(what: string, file: string, error: unknown, delayMs: number | undefined): number {
	if (error instanceof FileFailure) throw error;
	if (isMissingFile(error)) {
		forgetFailure(failureKey(what, file));
		throw error;
	}
	if (delayMs === undefined || !RETRYABLE_CODES.has(errorCode(error))) throw fileFailure(what, file, error);
	return delayMs;
}

/** Run `operation` on `file` with retries; ENOENT comes to the caller as it is, any other failure as `FileFailure`. */
export function runFile<T>(what: string, file: string, operation: () => T): T {
	const key = failureKey(what, file);
	const known = memory().passes > 0 ? memory().failing.get(key) : undefined;
	for (let attempt = 0; ; attempt++) {
		try {
			const result = operation();
			forgetFailure(key);
			return result;
		} catch (error) {
			const state = memory();
			const retryable = RETRYABLE_CODES.has(errorCode(error)) && errorCode(error) !== known;
			const step = retryable && state.sharedWait !== undefined ? state.sharedWait++ : attempt;
			waitForFileSystemRetry(nextDelay(what, file, error, retryable ? RETRY_DELAYS_MS[step] : undefined));
		}
	}
}

/** `runFile` for asynchronous callers: the waits do not block the process. */
export async function runFileAsync<T>(what: string, file: string, operation: () => T): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		try {
			const result = operation();
			forgetFailure(failureKey(what, file));
			return result;
		} catch (error) {
			const delayMs = nextDelay(what, file, error, RETRY_DELAYS_MS[attempt]);
			await new Promise((resolve) => setTimeout(resolve, delayMs));
		}
	}
}

/** Run a step whose failure must not stop the rest; undefined when a file operation failed, which is logged already. */
export function attemptFile<T>(run: () => T): T | undefined {
	try {
		return run();
	} catch (error) {
		if (error instanceof FileFailure) return undefined;
		throw error;
	}
}

function unlessMissing<T>(run: () => T): T | undefined {
	try {
		return run();
	} catch (error) {
		if (!(error instanceof FileFailure) && isMissingFile(error)) return undefined;
		throw error;
	}
}

export function fileMtimeMs(file: string): number | undefined {
	return unlessMissing(() => runFile("check the file", file, () => fs.statSync(file).mtimeMs));
}

export function fileGone(file: string): boolean {
	return fileMtimeMs(file) === undefined;
}

/** `fileGone` for asynchronous callers. */
export async function fileGoneAsync(file: string): Promise<boolean> {
	try {
		await runFileAsync("check the file", file, () => fs.statSync(file));
		return false;
	} catch (error) {
		if (!(error instanceof FileFailure) && isMissingFile(error)) return true;
		throw error;
	}
}

/** The path of `file` without symbolic links, undefined when it is missing. */
export function existingRealPath(file: string): string | undefined {
	return unlessMissing(() => runFile("resolve the path", file, () => fs.realpathSync(file)));
}

/** Remove `file` if it is there. */
export function removeFile(file: string): true {
	runFile("remove the file", file, () => fs.rmSync(file, { force: true }));
	return true;
}

/** Remove `dir` unless it holds something. */
export function removeEmptyDirectory(dir: string): void {
	unlessMissing(() => runFile("remove the directory", dir, () => {
		try {
			fs.rmdirSync(dir);
		} catch (error) {
			if (!["ENOTEMPTY", "EEXIST"].includes(errorCode(error))) throw error;
		}
	}));
}

/**
 * Remove `file`, which nobody needs any more, and then `next`, which must stay while `file` does. A failed removal is
 * tried again on a timer of its own.
 */
export function removeFileEventually(file: string, ...next: string[]): void {
	const state = memory();
	const after = new Set([...(state.leftovers.get(file) ?? []), ...next]);
	if (attemptFile(() => removeFile(file))) {
		state.leftovers.delete(file);
		for (const following of after) removeFileEventually(following);
		return;
	}
	state.leftovers.set(file, after);
	if (state.leftoverTimer) return;
	state.leftoverTimer = setInterval(removeLeftoverFiles, LEFTOVER_RETRY_MS);
	state.leftoverTimer.unref();
}

export function removeLeftoverFiles(): void {
	const state = memory();
	filePass(() => {
		for (const file of [...state.leftovers.keys()]) removeFileEventually(file);
	});
	if (state.leftovers.size > 0) return;
	clearInterval(state.leftoverTimer);
	state.leftoverTimer = undefined;
}

export function isLeftoverFile(file: string): boolean {
	return memory().leftovers.has(file);
}

/** The JSON object in `file` as `accept` takes it, undefined when the file is missing; one it turns down is damaged. */
export function readJsonFile<T>(what: string, file: string, accept: (value: Record<string, unknown>) => T | undefined): T | undefined {
	return unlessMissing(() => runFile(what, file, () => {
		const text = fs.readFileSync(file, "utf-8");
		let value: unknown;
		try {
			value = JSON.parse(text);
		} catch {
			throw new DamagedFile("not JSON");
		}
		const accepted = value && typeof value === "object" ? accept(value as Record<string, unknown>) : undefined;
		if (accepted === undefined) throw new DamagedFile("unexpected content");
		return accepted;
	}));
}

function writable(dir: string): boolean {
	try {
		fs.accessSync(dir, fs.constants.W_OK);
		return true;
	} catch (error) {
		if (["EACCES", "EPERM", "EROFS"].includes(errorCode(error))) return false;
		throw error;
	}
}

function syncDirectory(dir: string): void {
	let fd: number;
	try {
		fd = fs.openSync(dir, "r");
	} catch (error) {
		// This process has added nothing to a directory it can neither read nor write.
		if (["EACCES", "EPERM"].includes(errorCode(error)) && !writable(dir)) return;
		throw error;
	}
	try {
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}

/** Flush every directory above `file`; one that fails is logged and does not stop the others. */
function syncDirectoriesAbove(file: string): void {
	let dir = path.dirname(path.resolve(file));
	for (;;) {
		const current = dir;
		attemptFile(() => unlessMissing(() => runFile("flush the directory", current, () => syncDirectory(current))));
		dir = path.dirname(current);
		if (dir === current) return;
	}
}

/** Write `content` into the open file `fd` and close it. */
function writeAndClose(fd: number, content: string | Uint8Array, flush: boolean): void {
	try {
		fs.writeFileSync(fd, content);
		if (flush) fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}

/** Run `write` again while cleanup removes the directory it has just created. */
export function withDirectory<T>(write: () => T): T {
	for (let attempt = 1; ; attempt++) {
		try {
			return write();
		} catch (error) {
			if (!isMissingFile(error) || attempt >= WRITE_ATTEMPTS) throw error;
		}
	}
}

function publish(what: string, file: string, content: string | Uint8Array, options: WholeFileOptions, place: (temp: string) => boolean): boolean {
	const { ownerOnly = false, flush = true } = options;
	const dir = path.dirname(file);
	const temp = path.join(dir, `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`);
	let created = false;
	try {
		const placed = withDirectory(() => runFile(what, file, () => {
			fs.mkdirSync(dir, { recursive: true, ...(ownerOnly ? { mode: 0o700 } : {}) });
			const fd = fs.openSync(temp, "w", ownerOnly ? 0o600 : 0o666);
			created = true;
			writeAndClose(fd, content, flush);
			return place(temp);
		}));
		// Other processes see the file by now, so a directory that could not be flushed undoes nothing.
		if (placed && flush) sharedWaits(() => syncDirectoriesAbove(file));
		return placed;
	} catch (error) {
		// A directory that keeps vanishing fails the write too.
		throw fileFailure(what, file, error);
	} finally {
		if (created) removeFileEventually(temp);
	}
}

/** Write `file` whole, replacing an earlier one: for files with one writer. */
export function replaceWholeFile(what: string, file: string, content: string | Uint8Array, options: WholeFileOptions = {}): void {
	publish(what, file, content, options, (temp) => {
		fs.renameSync(temp, file);
		return true;
	});
}

/** Create `file` whole unless it exists; false when another writer came first. */
export function createWholeFile(what: string, file: string, content: string | Uint8Array, options: WholeFileOptions = {}): boolean {
	return publish(what, file, content, options, (temp) => {
		try {
			// A hard link never replaces an existing file, unlike a rename.
			fs.linkSync(temp, file);
			return true;
		} catch (error) {
			const code = errorCode(error);
			if (code === "EEXIST") return false;
			throw NO_HARD_LINK_CODES.has(code) ? new NoHardLinks(code, error) : error;
		}
	});
}

/** `replaceWholeFile` for a JSON file private to its owner. */
export function writeJsonDurably(what: string, file: string, value: object): void {
	replaceWholeFile(what, file, JSON.stringify(value, null, 2), { ownerOnly: true });
}

/** `createWholeFile` for a JSON file private to its owner. */
export function createJsonDurably(what: string, file: string, value: object): boolean {
	return createWholeFile(what, file, JSON.stringify(value, null, 2), { ownerOnly: true });
}
