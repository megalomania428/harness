import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import type { PiWebDaemon, PiWebResponse } from "../../src/web/daemon.ts";
import { openWebPeerSession, PEER_OPENER_TYPE } from "../../src/web/peer-open.ts";
import type { PeerOpener } from "../../src/web/peer-open.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

interface Call {
  method: string;
  route: string;
  body: unknown;
}

interface Stand {
  workspace: string;
  sessionDir: string;
  openerFile: string;
}

function stand(): Stand {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-peer-open-"));
  roots.push(root);
  const workspace = path.join(root, "work");
  fs.mkdirSync(workspace);
  const openerFile = path.join(root, "opener.jsonl");
  const header = { type: "session", id: "opener-1", cwd: workspace };
  fs.writeFileSync(openerFile, `${JSON.stringify(header)}\n`);
  return { workspace, sessionDir: path.join(root, "sessions"), openerFile };
}

type Answer = (call: Call) => PiWebResponse | undefined;

/** Answers the target of `s`, accepts files and runs prompts unless `answer` does. */
function fakeDaemon(s: Stand, answer: Answer = () => undefined, registered = true) {
  const calls: Call[] = [];
  const target = { cwd: s.workspace, sessionDir: s.sessionDir, registered };
  const daemon: PiWebDaemon = {
    dataDir: "/unused",
    endpoint: { kind: "socket", socketPath: "/unused" },
    request: async (method, route, body) => {
      const call = { method, route, body };
      calls.push(call);
      const answered = answer(call);
      if (answered) return answered;
      if (route.startsWith("/sessions/target?")) return { status: 200, body: target };
      if (route === "/sessions") {
        const file = (body as { sessionFile: string }).sessionFile;
        const id = /_([0-9a-f-]{36})\.jsonl$/.exec(file)?.[1];
        return { status: 200, body: { id, path: file } };
      }
      const done = route.endsWith("/commands/run");
      return { status: 200, body: done ? { type: "done" } : { accepted: true } };
    },
    observe: async () => () => {},
    runtime: async () => ({ runtimeVersion: "", piVersion: "0.85.1", capabilities: [] }),
  };
  return { daemon, calls };
}

function opener(s: Stand): PeerOpener {
  const persist = () => assert.fail("an opener file on disk is not written again");
  return { sessionId: "opener-1", sessionFile: s.openerFile, persist };
}

function openIn(s: Stand, daemon: PiWebDaemon, message = "/p", from = opener(s)) {
  return openWebPeerSession({ daemon, opener: from, cwd: s.workspace, message });
}

function sessionFiles(s: Stand): string[] {
  return fs.existsSync(s.sessionDir) ? fs.readdirSync(s.sessionDir) : [];
}

describe("opening a PI WEB peer session", () => {
  it("writes a file with the opener entry and runs a / prompt as a command", async () => {
    const s = stand();
    const { daemon, calls } = fakeDaemon(s);
    const message = "/probe one two";
    const opened = await openIn(s, daemon, message);
    assert.equal(opened.cwd, s.workspace);
    assert.equal(path.dirname(opened.sessionFile), s.sessionDir);
    const lines = fs.readFileSync(opened.sessionFile, "utf8").trim().split("\n");
    const [header, entry] = lines.map((line) => JSON.parse(line));
    assert.equal(header.type, "session");
    assert.equal(header.id, opened.sessionId);
    assert.equal(header.cwd, s.workspace);
    assert.equal("parentSession" in header, false);
    assert.equal(entry.type, "custom");
    assert.equal(entry.customType, PEER_OPENER_TYPE);
    const record = { sessionId: "opener-1", sessionFile: s.openerFile };
    const peerSessionId = opened.sessionId;
    assert.deepEqual(entry.data, { version: 1, ...record, peerSessionId });
    assert.deepEqual(calls.map((call) => `${call.method} ${call.route}`), [
      `GET /sessions/target?cwd=${encodeURIComponent(s.workspace)}`,
      "POST /sessions",
      `POST /sessions/${opened.sessionId}/commands/run`,
    ]);
    const sessionFile = opened.sessionFile;
    assert.deepEqual(calls[1]!.body, { cwd: s.workspace, sessionFile });
    assert.deepEqual(calls[2]!.body, { cwd: s.workspace, text: message });
  });

  it("writes out an unwritten opener file and sends a plain prompt as is", async () => {
    const s = stand();
    const later = path.join(path.dirname(s.openerFile), "later.jsonl");
    let persisted = 0;
    const persist = () => {
      persisted += 1;
      fs.writeFileSync(later, `${JSON.stringify({ type: "session", id: "opener-1" })}\n`);
    };
    const { daemon, calls } = fakeDaemon(s);
    const from = { sessionId: "opener-1", sessionFile: later, persist };
    const opened = await openIn(s, daemon, "  hello", from);
    assert.equal(persisted, 1);
    assert.equal(calls[2]!.route, `/sessions/${opened.sessionId}/prompt`);
    assert.deepEqual(calls[2]!.body, { cwd: s.workspace, text: "  hello" });
  });

  it("writes nothing outside registered workspaces or without an opener", async () => {
    const s = stand();
    const outside = fakeDaemon(s, () => undefined, false);
    await assert.rejects(openIn(s, outside.daemon), /not a workspace of a registered/);
    assert.equal(outside.calls.length, 1);
    const unwritten = fakeDaemon(s);
    const missingFile = path.join(s.workspace, "missing.jsonl");
    const missing = { sessionId: "opener-1", sessionFile: missingFile, persist() {} };
    const unwrittenOpen = openIn(s, unwritten.daemon, "/p", missing);
    await assert.rejects(unwrittenOpen, /could not be written out/);
    assert.equal(unwritten.calls.length, 1);
    assert.deepEqual(sessionFiles(s), []);
  });

  it("writes out again an opener file a failed write left empty, cut or foreign", async () => {
    const s = stand();
    const header = `${JSON.stringify({ type: "session", id: "opener-1" })}\n`;
    for (const left of ["", "{\"type\":\"sess", `${JSON.stringify({ type: "session", id: "other" })}\n`]) {
      fs.writeFileSync(s.openerFile, left);
      let persisted = 0;
      const persist = () => {
        persisted += 1;
        fs.writeFileSync(s.openerFile, header);
      };
      await openIn(s, fakeDaemon(s).daemon, "/p", { sessionId: "opener-1", sessionFile: s.openerFile, persist });
      assert.equal(persisted, 1);
    }
    fs.writeFileSync(s.openerFile, "");
    const failed = fakeDaemon(s);
    const before = sessionFiles(s).length;
    const stuck = { sessionId: "opener-1", sessionFile: s.openerFile, persist() {} };
    await assert.rejects(openIn(s, failed.daemon, "/p", stuck), /could not be written out/);
    assert.equal(failed.calls.length, 1);
    assert.equal(sessionFiles(s).length, before);
  });

  it("removes a refused file and keeps a peer whose command is unknown", async () => {
    const s = stand();
    const error = { error: "sessionFile belongs to another cwd" };
    const refused = fakeDaemon(s, (call) => (call.route === "/sessions"
      ? { status: 400, body: error } : undefined));
    const refusal = /could not open the peer session: sessionFile belongs to another cwd/;
    await assert.rejects(openIn(s, refused.daemon), refusal);
    assert.deepEqual(sessionFiles(s), []);
    const unsupported = { type: "unsupported", message: "Unknown command: /nope" };
    const unknown = fakeDaemon(s, (call) => (call.route.endsWith("/commands/run")
      ? { status: 200, body: unsupported } : undefined));
    const failure = await openIn(s, unknown.daemon, "/nope")
      .then(() => undefined, (rejected: Error) => rejected);
    const [file] = sessionFiles(s);
    assert.ok(file);
    const id = file.slice(-42, -6);
    const tail = "not run: Unknown command: /nope$";
    const expected = new RegExp(`Peer session ${id} is open .*${tail}`);
    assert.match(failure?.message ?? "", expected);
    assert.equal(unknown.calls.some((call) => call.route.endsWith("/prompt")), false);
  });

  it("runs a command after leading blanks with one space after its name", async () => {
    const s = stand();
    const { daemon, calls } = fakeDaemon(s);
    await openIn(s, daemon, " \n/rpc\tpeerOpener\nnext line");
    const run = calls.at(-1);
    assert.match(run?.route ?? "", /\/commands\/run$/);
    const text = "/rpc peerOpener\nnext line";
    assert.deepEqual(run?.body, { cwd: s.workspace, text });
  });

  it("says an unanswered opening or prompt may have gone through", async () => {
    const s = stand();
    const lost = (suffix: string) => fakeDaemon(s, (call) => {
      if (call.route.endsWith(suffix)) throw new Error("socket hang up");
      return undefined;
    }).daemon;
    const opening = /not confirmed open: PI WEB did not answer: socket hang up\. It may/;
    await assert.rejects(openIn(s, lost("/sessions"), "hi"), opening);
    assert.equal(sessionFiles(s).length, 1);
    const prompt = /, but its first prompt may have run: PI WEB did not answer it/;
    await assert.rejects(openIn(s, lost("/prompt"), "hi"), prompt);
    await assert.rejects(openIn(s, lost("/commands/run"), "/probe"), prompt);
    const failed = fakeDaemon(s, (call) => (call.route.endsWith("/commands/run")
      ? { status: 400, body: { error: "probe failed halfway" } } : undefined)).daemon;
    const started = /, but its first prompt may have run: .*probe failed halfway/;
    await assert.rejects(openIn(s, failed, "/probe"), started);
    assert.equal(sessionFiles(s).length, 4);
    const other = fakeDaemon(s, (call) => (call.route === "/sessions"
      ? { status: 200, body: { id: "other" } } : undefined)).daemon;
    const mismatch = /not confirmed open: PI WEB answered with another id or file/;
    await assert.rejects(openIn(s, other, "hi"), mismatch);
    assert.equal(sessionFiles(s).length, 5);
  });
});
