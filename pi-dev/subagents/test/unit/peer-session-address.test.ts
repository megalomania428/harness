import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import fsDefault from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it, mock } from "node:test";
import {
	cleanupExpiredPeerAddresses,
	readPeerSessionAddress,
	removePeerSessionAddress,
	resolvePeerAddressDir,
	resolvePeerChannelDir,
	writePeerSessionAddress,
} from "../../src/intercom/native-supervisor-channel.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const createdDirs: string[] = [];

function address(sessionId: string, cwd = "/work/project") {
	return { sessionId, cwd, sessionFile: path.join(cwd, `${sessionId}.jsonl`), dataDir: "/data/pi-web" };
}

function addressDirOf(sessionId: string): string {
	const dir = resolvePeerAddressDir(sessionId);
	createdDirs.push(dir, resolvePeerChannelDir(sessionId));
	return dir;
}

function addressFiles(dir: string): string[] {
	return fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.startsWith("address-")).sort() : [];
}

function age(file: string, ageMs: number): void {
	const timestamp = new Date(Date.now() - ageMs);
	fs.utimesSync(file, timestamp, timestamp);
}

/** Replaces one synchronous fs method for the module under test until the returned function restores it. */
function breakFs<K extends "mkdirSync" | "readdirSync" | "readFileSync" | "statSync">(method: K, replacement: (...args: unknown[]) => unknown): () => void {
	const replaced = mock.method(fsDefault, method, replacement as never);
	syncBuiltinESMExports();
	return () => {
		replaced.mock.restore();
		syncBuiltinESMExports();
	};
}

afterEach(() => {
	for (const dir of createdDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("peer session address", () => {
	it("reads the latest address a session recorded and keeps only that one", async () => {
		const sessionId = `session-${randomUUID()}`;
		const dir = addressDirOf(sessionId);
		writePeerSessionAddress(address(sessionId, "/work/first"));
		await new Promise((resolve) => setTimeout(resolve, 5));
		writePeerSessionAddress(address(sessionId, "/work/second"));

		assert.deepEqual(readPeerSessionAddress(sessionId), address(sessionId, "/work/second"));
		assert.equal(addressFiles(dir).length, 1, "a new start drops the older address");
		assert.equal(fs.existsSync(resolvePeerChannelDir(sessionId)), false, "an address adds no channel for every runtime to poll");
		assert.equal(readPeerSessionAddress(`session-${randomUUID()}`), undefined, "a session that recorded nothing has no address");
	});

	it("does not use an address its session has not renewed for 31 days", () => {
		const sessionId = `session-${randomUUID()}`;
		const dir = addressDirOf(sessionId);
		writePeerSessionAddress(address(sessionId));
		age(path.join(dir, addressFiles(dir)[0]!), 32 * DAY_MS);

		assert.equal(readPeerSessionAddress(sessionId), undefined);
	});

	it("drops only the addresses that name the session", () => {
		const sessionId = `session-${randomUUID()}`;
		const dir = addressDirOf(sessionId);
		writePeerSessionAddress(address(sessionId));
		// An address of another session in this directory, as one whose id sanitizes to the same name would leave.
		const foreign = path.join(dir, `address-1-${process.pid}.json`);
		fs.writeFileSync(foreign, JSON.stringify(address(`${sessionId}-other`)));

		removePeerSessionAddress(sessionId);

		assert.deepEqual(addressFiles(dir), [path.basename(foreign)]);
		assert.equal(readPeerSessionAddress(sessionId), undefined, "an address naming another session is not used");
	});

	it("logs an address it cannot read or that is damaged and has no address then", () => {
		const sessionId = `session-${randomUUID()}`;
		const dir = addressDirOf(sessionId);
		writePeerSessionAddress(address(sessionId));
		for (const method of ["readdirSync", "statSync", "readFileSync"] as const) {
			const real = fsDefault[method] as unknown as (...args: unknown[]) => unknown;
			const restore = breakFs(method, (target, ...rest) => {
				if (String(target).startsWith(dir)) throw Object.assign(new Error(`EIO: i/o error, ${method} '${String(target)}'`), { code: "EIO" });
				return real(target, ...rest);
			});
			const logged = mock.method(console, "error", () => {});
			try {
				assert.equal(readPeerSessionAddress(sessionId), undefined, method);
				assert.equal(logged.mock.callCount(), 1, `a failing ${method} is logged`);
				const line = String(logged.mock.calls[0]!.arguments[0]);
				assert.ok(line.startsWith("[pi-subagents] Could not ") && line.includes(dir) && line.endsWith("(EIO)"), line);
			} finally {
				logged.mock.restore();
				restore();
			}
		}
		assert.deepEqual(readPeerSessionAddress(sessionId), address(sessionId), "the address is read again once storage works");
		fs.writeFileSync(path.join(dir, addressFiles(dir)[0]!), "{");
		const logged = mock.method(console, "error", () => {});
		try {
			assert.equal(readPeerSessionAddress(sessionId), undefined, "a damaged address is not used");
			assert.equal(logged.mock.callCount(), 1, "a damaged address is logged");
			assert.match(String(logged.mock.calls[0]!.arguments[0]), /address-\d+-\d+\.json \(damaged: not JSON\)$/);
		} finally {
			logged.mock.restore();
		}
	});

	it("fails when it cannot check the addresses of the session, and not when there are none", () => {
		const sessionId = `session-${randomUUID()}`;
		const dir = addressDirOf(sessionId);
		assert.doesNotThrow(() => removePeerSessionAddress(sessionId), "a session that recorded nothing has nothing to drop");
		writePeerSessionAddress(address(sessionId));
		for (const method of ["readdirSync", "readFileSync"] as const) {
			const real = fsDefault[method] as unknown as (...args: unknown[]) => unknown;
			const restore = breakFs(method, (target, ...rest) => {
				if (String(target).startsWith(dir)) throw Object.assign(new Error(`EIO: i/o error, ${method} '${String(target)}'`), { code: "EIO" });
				return real(target, ...rest);
			});
			try {
				assert.throws(() => removePeerSessionAddress(sessionId), /EIO/, `a failing ${method} is reported`);
			} finally {
				restore();
			}
		}
		assert.deepEqual(readPeerSessionAddress(sessionId), address(sessionId), "nothing unchecked is dropped");
	});

	it("writes the address when cleanup removes the old empty directory at any step of the write", () => {
		for (const step of ["mkdir", "write"] as const) {
			const sessionId = `session-${randomUUID()}`;
			const dir = addressDirOf(sessionId);
			fs.mkdirSync(dir, { recursive: true });
			const real = fsDefault.mkdirSync as unknown as (...args: unknown[]) => unknown;
			let raced = false;
			const restore = breakFs("mkdirSync", (target, ...rest) => {
				if (raced || String(target) !== dir) return real(target, ...rest);
				raced = true;
				// Cleanup removes the empty directory after mkdir found it in place.
				fs.rmdirSync(dir);
				if (step === "mkdir") throw Object.assign(new Error(`ENOENT: no such file or directory, mkdir '${dir}'`), { code: "ENOENT" });
				return undefined;
			});
			try {
				writePeerSessionAddress(address(sessionId));
			} finally {
				restore();
			}
			assert.equal(raced, true, step);
			assert.deepEqual(readPeerSessionAddress(sessionId), address(sessionId), step);
		}
	});

	it("keeps a fresh address, removes an expired one and never the newer one, then its empty directory", () => {
		const fresh = `session-${randomUUID()}`;
		const expired = `session-${randomUUID()}`;
		const renewed = `session-${randomUUID()}`;
		const freshDir = addressDirOf(fresh);
		const expiredDir = addressDirOf(expired);
		const renewedDir = addressDirOf(renewed);
		writePeerSessionAddress(address(fresh));
		writePeerSessionAddress(address(expired));
		age(path.join(expiredDir, addressFiles(expiredDir)[0]!), 32 * DAY_MS);
		// An old address and the one its session wrote since, as when cleanup and a start meet.
		fs.mkdirSync(renewedDir, { recursive: true });
		const old = path.join(renewedDir, `address-1-${process.pid}.json`);
		fs.writeFileSync(old, JSON.stringify(address(renewed, "/work/old")));
		age(old, 32 * DAY_MS);
		fs.writeFileSync(path.join(renewedDir, `address-${Date.now()}-${process.pid}.json`), JSON.stringify(address(renewed, "/work/new")));
		for (const dir of [freshDir, expiredDir, renewedDir]) age(dir, 32 * DAY_MS);

		cleanupExpiredPeerAddresses();

		assert.equal(addressFiles(freshDir).length, 1, "a fresh address stays");
		assert.deepEqual(addressFiles(expiredDir), [], "an expired address goes");
		assert.equal(addressFiles(renewedDir).length, 1, "only the expired address of a renewed session goes");
		assert.deepEqual(readPeerSessionAddress(renewed), address(renewed, "/work/new"));

		cleanupExpiredPeerAddresses(Date.now() + 2 * 60 * 1000);

		assert.equal(fs.existsSync(expiredDir), false, "the directory an expired address left empty goes once it is stale");
		assert.equal(addressFiles(freshDir).length, 1, "a fresh address still stays");
	});

	it("drops the address an earlier PI WEB run left when the session starts outside PI WEB", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "peer-address-terminal-"));
		const script = String.raw`
			const channel = await import("./src/intercom/native-supervisor-channel.ts");
			const { default: registerSubagentExtension } = await import("./src/extension/index.ts");
			const handlers = new Map();
			const pi = new Proxy({
				events: { on() { return () => {}; }, emit() {} },
				on(name, handler) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
				registerTool() {}, registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {}, sendMessage() {}, getSessionName() {},
			}, { get(target, property) { return property in target ? target[property] : () => undefined; } });
			const sessionFile = process.env.TEST_SESSION_FILE;
			const ctx = {
				cwd: process.cwd(), hasUI: false, model: undefined,
				ui: { setWidget() {}, theme: { fg(_name, text) { return text; }, bg(_name, text) { return text; }, bold(text) { return text; } } },
				sessionManager: { getSessionId() { return "terminal-session"; }, getSessionFile() { return sessionFile; }, getEntries() { return []; } },
				modelRegistry: { getAvailable() { return []; } },
			};
			const recorded = (sessionId) => ({ sessionId, cwd: process.cwd(), sessionFile, dataDir: "/data/pi-web" });
			channel.writePeerSessionAddress(recorded("terminal-session"));
			channel.writePeerSessionAddress(recorded("other-session"));
			registerSubagentExtension(pi);
			for (const handler of handlers.get("session_start") ?? []) await handler({ reason: "startup" }, ctx);
			const result = { own: channel.readPeerSessionAddress("terminal-session") ?? null, other: channel.readPeerSessionAddress("other-session")?.sessionId ?? null };
			for (const handler of handlers.get("session_shutdown") ?? []) await handler({ reason: "quit" }, ctx);
			process.stdout.write(JSON.stringify(result));
		`;
		try {
			const sessionFile = path.join(root, "terminal-session.jsonl");
			fs.writeFileSync(sessionFile, "");
			const env: NodeJS.ProcessEnv = { ...process.env, PI_SUBAGENTS_TEMP_ROOT: path.join(root, "temp"), TEST_SESSION_FILE: sessionFile };
			delete env.PI_SUBAGENT_CHILD;
			delete env.PI_WEB_SESSION;
			const result = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", script], { cwd: process.cwd(), encoding: "utf-8", env });
			assert.equal(result.status, 0, result.stderr);
			assert.deepEqual(JSON.parse(result.stdout), { own: null, other: "other-session" });
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
