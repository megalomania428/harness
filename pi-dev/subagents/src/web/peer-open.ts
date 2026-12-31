/**
 * An independent top-level PI WEB session opened next to the current one. Pi writes a new
 * session out only after its model answers, so the opener entry goes into a ready file.
 */
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { DamagedFile, isDamagedFile, isMissingFile, runFileAsync } from "../shared/durable-files.ts";
import { piWebErrorText, type PiWebDaemon, type PiWebResponse } from "./daemon.ts";
import { allocateWebChildSessionFile, SESSION_VERSION } from "./policy.ts";

export const PEER_OPENER_TYPE = "pi-subagents.peer-opener";

export interface PeerOpenerRecord {
  version: 1;
  sessionId: string;
  sessionFile: string;
  peerSessionId: string;
}

export interface OpenedPeerSession {
  sessionId: string;
  sessionFile: string;
  cwd: string;
}

export interface PeerOpener {
  sessionId: string;
  sessionFile: string;
  /** Writes the opener's file out when Pi has not, or when a failed write cut it. */
  persist(): void;
}

interface SessionTarget {
  cwd: string;
  sessionDir: string;
  registered: boolean;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function sessionTarget(daemon: PiWebDaemon, cwd: string): Promise<SessionTarget> {
  const route = `/sessions/target?cwd=${encodeURIComponent(cwd)}`;
  const response = await daemon.request("GET", route);
  if (response.status !== 200) {
    const reason = piWebErrorText(response);
    throw new Error(`PI WEB could not resolve where a session of ${cwd} goes: ${reason}`);
  }
  const body = response.body as Partial<SessionTarget> | undefined;
  const { sessionDir, registered } = body ?? {};
  if (typeof body?.cwd !== "string" || typeof sessionDir !== "string"
    || !path.isAbsolute(sessionDir) || typeof registered !== "boolean") {
    const fields = "cwd, an absolute sessionDir and registered";
    throw new Error(`PI WEB answered where a session of ${cwd} goes without ${fields}.`);
  }
  return { cwd: body.cwd, sessionDir, registered };
}

/** Atomic, so PI WEB never reads half a file: a parentless header, then the entry. */
function preparePeerSessionFile(input: {
  sessionId: string;
  sessionFile: string;
  timestamp: string;
  cwd: string;
  record: PeerOpenerRecord;
}): void {
  const { sessionId, sessionFile, timestamp, cwd, record } = input;
  const lines = [
    { type: "session", version: SESSION_VERSION, id: sessionId, timestamp, cwd },
    {
      type: "custom",
      customType: PEER_OPENER_TYPE,
      data: record,
      id: randomUUID().slice(0, 8),
      parentId: null,
      timestamp,
    },
  ];
  const content = `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`;
  const sessionDir = path.dirname(sessionFile);
  const name = `.${path.basename(sessionFile)}.${process.pid}.tmp`;
  const temporary = path.join(sessionDir, name);
  fs.mkdirSync(sessionDir, { recursive: true });
  try {
    fs.writeFileSync(temporary, content, { flag: "wx" });
    if (fs.existsSync(sessionFile)) {
      throw new Error(`Peer session file already exists: ${sessionFile}`);
    }
    fs.renameSync(temporary, sessionFile);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

/**
 * Whether the opener's file starts with its own header. A write that failed half way, as on
 * ENOSPC, leaves an empty or cut file that Pi never writes again. Throws when the file
 * cannot be read, so that a whole file is never written over.
 */
async function startsWithOwnHeader(opener: PeerOpener): Promise<boolean> {
  const file = opener.sessionFile;
  try {
    return await runFileAsync("read the session file header", file, () => {
      const fd = fs.openSync(file, "r");
      try {
        const head = Buffer.alloc(65536);
        const size = fs.readSync(fd, head, 0, head.length, 0);
        const line = head.subarray(0, size).toString("utf8").split("\n", 1)[0] ?? "";
        if (!isHeaderOf(line, opener.sessionId)) throw new DamagedFile("no header of its session");
        return true;
      } finally {
        fs.closeSync(fd);
      }
    });
  } catch (error) {
    if (isMissingFile(error) || isDamagedFile(error)) return false;
    throw error;
  }
}

function isHeaderOf(line: string, sessionId: string): boolean {
  try {
    const header = JSON.parse(line) as { type?: unknown; id?: unknown } | null;
    return header?.type === "session" && header.id === sessionId;
  } catch {
    return false;
  }
}

/**
 * Opens a top-level session of the daemon in `cwd` with `message` as its first prompt,
 * without a wrapper. A `/` prompt goes to the command route, which refuses an unknown
 * command.
 */
export async function openWebPeerSession(input: {
  daemon: PiWebDaemon;
  opener: PeerOpener;
  cwd: string;
  message: string;
}): Promise<OpenedPeerSession> {
  const { daemon, opener, message } = input;
  await daemon.runtime();
  const target = await sessionTarget(daemon, input.cwd);
  if (!target.registered) {
    throw new Error(
      `${input.cwd} is not a workspace of a registered PI WEB project, and the browser `
        + "lists sessions of such workspaces only; no peer session was opened.",
    );
  }
  if (!(await startsWithOwnHeader(opener))) opener.persist();
  if (!(await startsWithOwnHeader(opener))) {
    throw new Error(
      `The session file of this session could not be written out (${opener.sessionFile});`
        + " no peer session was opened.",
    );
  }
  const allocation = allocateWebChildSessionFile(target.sessionDir);
  const { sessionId, sessionFile, timestamp } = allocation;
  const record: PeerOpenerRecord = {
    version: 1,
    sessionId: opener.sessionId,
    sessionFile: opener.sessionFile,
    peerSessionId: sessionId,
  };
  preparePeerSessionFile({ sessionId, sessionFile, timestamp, cwd: target.cwd, record });
  const mayOpen = (reason: string): Error => new Error(
    `Peer session ${sessionId} (${sessionFile}) was not confirmed open: ${reason}.`
      + ` It may still open; check the sessions of ${target.cwd} before opening another.`,
  );
  let accepted: PiWebResponse;
  try {
    const request = { cwd: target.cwd, sessionFile };
    accepted = await daemon.request("POST", "/sessions", request);
  } catch (error) {
    // Without an answer PI WEB may still open the file, so it stays for that session.
    throw mayOpen(`PI WEB did not answer: ${errorText(error)}`);
  }
  if (accepted.status >= 400 && accepted.status < 500) {
    // Only an explicit refusal proves PI WEB did not open the file.
    fs.rmSync(sessionFile, { force: true });
    const reason = piWebErrorText(accepted);
    throw new Error(`PI WEB could not open the peer session: ${reason}`);
  }
  if (accepted.status !== 200 && accepted.status !== 201) {
    throw mayOpen(piWebErrorText(accepted));
  }
  const body = accepted.body as { id?: unknown; path?: unknown } | undefined;
  if (body?.id !== sessionId || body?.path !== sessionFile) {
    throw mayOpen(`PI WEB answered with another id or file: ${piWebErrorText(accepted)}`);
  }
  const open = `Peer session ${sessionId} is open in ${target.cwd} (${sessionFile})`;
  const notRun = (reason: string): Error => new Error(
    `${open}, but its first prompt was not run: ${reason}`,
  );
  const unknown = (reason: string): Error => new Error(
    `${open}, but its first prompt may have run: ${reason}.`
      + " Check the session before sending it again.",
  );
  // Pi takes a command only from a leading `/` with a space after its name, while the
  // command route splits on any blank, so a command is sent in the form Pi runs.
  const leading = message.trimStart();
  const command = leading.startsWith("/");
  const text = command ? leading.replace(/^(\/\S+)\s+/, "$1 ") : message;
  const action = command ? "commands/run" : "prompt";
  const route = `/sessions/${encodeURIComponent(sessionId)}/${action}`;
  let prompted: PiWebResponse;
  try {
    prompted = await daemon.request("POST", route, { cwd: target.cwd, text });
  } catch (error) {
    throw unknown(`PI WEB did not answer it: ${errorText(error)}`);
  }
  const result = prompted.body as { type?: unknown } | undefined;
  // A command can fail after it started, so only `unsupported` proves it did not run.
  const refused = command
    ? prompted.status === 200 && result?.type === "unsupported"
    : prompted.status >= 400 && prompted.status < 500;
  if (refused) {
    throw notRun(piWebErrorText(prompted));
  }
  if (prompted.status !== 200 || (command && result?.type !== "done")) {
    throw unknown(piWebErrorText(prompted));
  }
  return { sessionId, sessionFile, cwd: target.cwd };
}
