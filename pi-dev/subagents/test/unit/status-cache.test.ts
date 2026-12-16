import assert from "node:assert/strict";
import fsDefault, * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { readStatus } from "../../src/shared/utils.ts";

describe("async status cache", () => {
	it("rereads a same-size rewrite of a racy file that keeps every cached stat field", (t) => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-status-cache-racy-"));
		const statusPath = path.join(root, "status.json");
		// A fixed future whole-second mtime within 32-bit time survives utimes exactly and stays racy;
		// the clock is fixed before it, so the case does not depend on the current date.
		const racyMtime = new Date("2038-01-01T00:00:00Z");
		t.mock.method(Date, "now", () => Date.UTC(2030, 0, 1));
		const writeStatus = (state: string) => {
			fs.writeFileSync(statusPath, JSON.stringify({ runId: "racy-status", state, mode: "single", startedAt: 1 }));
			fs.utimesSync(statusPath, racyMtime, racyMtime);
		};
		try {
			writeStatus("running");
			const firstStat = fs.statSync(statusPath);
			assert.equal(readStatus(root)?.state, "running");
			writeStatus("stopped");
			const statSync = fs.statSync;
			// Coarse timestamps can keep ctime and inode too, so only the content tells the rewrite.
			t.mock.method(fsDefault, "statSync", (...args: Parameters<typeof fs.statSync>) =>
				String(args[0]) === statusPath ? firstStat : statSync(...args));
			syncBuiltinESMExports();
			assert.equal(readStatus(root)?.state, "stopped");
		} finally {
			t.mock.restoreAll();
			syncBuiltinESMExports();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("rereads a same-size rewrite of a file modified less than 2 s before the cache fill", (t) => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-status-cache-window-"));
		const statusPath = path.join(root, "status.json");
		// An even-second mtime in the past, exact on filesystems with 2 s timestamps. The cache is filled 1999 ms after it,
		// the last millisecond inside the 2 s window; the clock is 3000 ms after it for the second read, outside the window.
		const windowMtime = new Date(Math.floor(Date.now() / 2000) * 2000 - 60_000);
		let clock = windowMtime.getTime() + 1999;
		t.mock.method(Date, "now", () => clock);
		const writeStatus = (state: string) => {
			fs.writeFileSync(statusPath, JSON.stringify({ runId: "window-status", state, mode: "single", startedAt: 1 }));
			fs.utimesSync(statusPath, windowMtime, windowMtime);
		};
		try {
			writeStatus("running");
			const firstStat = fs.statSync(statusPath);
			assert.equal(readStatus(root)?.state, "running");
			writeStatus("stopped");
			clock = windowMtime.getTime() + 3000;
			const statSync = fs.statSync;
			t.mock.method(fsDefault, "statSync", (...args: Parameters<typeof fs.statSync>) =>
				String(args[0]) === statusPath ? firstStat : statSync(...args));
			syncBuiltinESMExports();
			assert.equal(readStatus(root)?.state, "stopped");
		} finally {
			t.mock.restoreAll();
			syncBuiltinESMExports();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
