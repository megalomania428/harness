import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { afterEach, describe, it } from "node:test";
import { createNativeSupervisorChannel, ensureSupervisorChannelDir, resolvePeerChannelDir, sendPeerRequest } from "../../src/intercom/native-supervisor-channel.ts";
import { ensureSessionFileWritten, MAX_PEER_PARENT_LINKS, peerSenderLines, verifyPeerSender, type PeerSender } from "../../src/intercom/peer-sender.ts";
import { PEER_NOTE_ENTRY_TYPE, PEER_REQUEST_MESSAGE_TYPE, SUPERVISOR_REPLY_ENTRY_TYPE } from "../../src/intercom/supervisor-ui.ts";
import { removeFileEventually, removeLeftoverFiles, reportDamagedFile } from "../../src/shared/durable-files.ts";
import { SUBAGENT_PEER_MESSAGE_EVENT, SUBAGENT_PEER_REPLY_EVENT, SUBAGENT_PEER_REQUEST_EVENT, type SubagentState } from "../../src/shared/types.ts";

const cleanup: string[] = [];

afterEach(() => {
	for (const dir of cleanup.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "peer-sender-"));
	cleanup.push(dir);
	return dir;
}

function writeSession(dir: string, input: { parentSession?: string; header?: string } = {}): { file: string; id: string } {
	const id = randomUUID();
	const file = path.join(dir, `${id}.jsonl`);
	const header = input.header ?? JSON.stringify({
		type: "session",
		version: 3,
		id,
		timestamp: new Date().toISOString(),
		cwd: dir,
		...(input.parentSession ? { parentSession: input.parentSession } : {}),
	});
	fs.writeFileSync(file, `${header}\n${JSON.stringify({ type: "custom", customType: "test", data: {}, id: "e1", parentId: null })}\n`);
	return { file, id };
}

function verified(claim: unknown): PeerSender {
	const result = verifyPeerSender(claim);
	if ("error" in result) assert.fail(result.error);
	return result.sender;
}

function refusal(claim: unknown): string {
	const result = verifyPeerSender(claim);
	if (!("error" in result)) assert.fail("expected a refusal");
	return result.error;
}

function makeState(sessionId: string, ctx: unknown): SubagentState {
	return {
		baseCwd: process.cwd(),
		currentSessionId: sessionId,
		supervisorOwnerSessionId: sessionId,
		asyncJobs: new Map(),
		foregroundControls: new Map(),
		lastForegroundControlId: null,
		cleanupTimers: new Map(),
		lastUiContext: ctx as SubagentState["lastUiContext"],
		poller: null,
		completionSeen: new Map(),
		watcher: null,
		watcherRestartTimer: null,
		resultFileCoalescer: { schedule: () => false, clear: () => {} },
	};
}

interface Tool {
	name: string;
	execute: (id: string, params: unknown) => Promise<{ details?: Record<string, unknown> }>;
}

function receiver(input: { sessionId?: string; sessionFile?: string; appendFails?: boolean; noContext?: boolean; timers?: Pick<typeof globalThis, "setInterval" | "clearInterval" | "setImmediate" | "clearImmediate"> } = {}) {
	const sessionId = input.sessionId ?? `session-${randomUUID()}`;
	const sent: Array<{ message: { customType?: string; content?: string; details?: Record<string, unknown> }; options?: { triggerTurn?: boolean; deliverAs?: string } }> = [];
	const events: Array<{ channel: string; data: Record<string, unknown> }> = [];
	const entries: Array<{ customType: string; data: Record<string, unknown>; fileWritten: boolean }> = [];
	const tools: Tool[] = [];
	const sessionManager = {
		flushed: false,
		getSessionId: () => sessionId,
		getSessionFile: () => input.sessionFile ?? null,
		getEntries: () => [],
		getLeafId: () => (entries.length > 0 ? `entry-${entries.length}` : null),
		// Stands for Pi writing out a session it has not written yet.
		_rewriteFile: () => {
			if (!input.sessionFile) return;
			fs.writeFileSync(input.sessionFile, `${JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd: process.cwd() })}\n`);
		},
	};
	const ctx = { cwd: process.cwd(), hasUI: false, sessionManager };
	const pi = {
		getAllTools: () => tools,
		registerTool: (tool: Tool) => { tools.push(tool); },
		sendMessage: (message: typeof sent[number]["message"], options?: typeof sent[number]["options"]) => { sent.push({ message, options }); },
		appendEntry: (customType: string, data: Record<string, unknown>) => {
			entries.push({ customType, data, fileWritten: input.sessionFile ? fs.existsSync(input.sessionFile) : false });
			// Pi adds an entry to memory before writing it to the session file.
			if (input.appendFails) throw new Error("ENOSPC: no space left on device");
		},
		events: {
			emit: (channel: string, data: Record<string, unknown>) => { events.push({ channel, data }); },
			on: () => () => {},
		},
	};
	const channel = createNativeSupervisorChannel(pi as never, makeState(sessionId, input.noContext ? null : ctx), { platform: "darwin", ...(input.timers ? { timers: input.timers } : {}) });
	return { sessionId, channel, sent, events, entries, tools };
}

/** Timers whose intervals run only when the test calls them. */
function manualTimers() {
	const ticks: Array<() => void> = [];
	const timers = {
		setInterval: (callback: () => void) => {
			ticks.push(callback);
			return { callback, unref: () => {} };
		},
		clearInterval: (handle?: { callback: () => void }) => {
			const index = handle ? ticks.indexOf(handle.callback) : -1;
			if (index >= 0) ticks.splice(index, 1);
		},
		setImmediate,
		clearImmediate,
	};
	return { ticks, timers: timers as never, tick: () => { for (const callback of [...ticks]) callback(); } };
}

/** As in a process that has just started: the memory of the file operations is gone, its timer with it. */
function forgetFileMemory(): void {
	const slot = globalThis as unknown as Record<symbol, { leftoverTimer?: ReturnType<typeof setInterval> } | undefined>;
	const key = Symbol.for("pi-subagents.durable-files.v1");
	clearInterval(slot[key]?.leftoverTimer);
	delete slot[key];
}

function writePeerRequest(input: { to: string; channelOf?: string; sender?: unknown; reason?: "need_decision" | "interview_request" | "progress_update"; extra?: Record<string, unknown> }): { id: string; requestFile: string; replyFile: string } {
	const channelDir = resolvePeerChannelDir(input.channelOf ?? input.to);
	cleanup.push(channelDir);
	ensureSupervisorChannelDir(channelDir);
	const id = randomUUID();
	const reason = input.reason ?? "need_decision";
	const requestFile = path.join(channelDir, "requests", `${id}.json`);
	fs.writeFileSync(requestFile, JSON.stringify({
		type: "subagent.supervisor.request",
		id,
		createdAt: Date.now(),
		reason,
		message: "Please decide",
		expectsReply: reason !== "progress_update",
		orchestratorSessionId: input.to,
		...(input.sender !== undefined ? { sender: input.sender } : {}),
		...input.extra,
	}));
	return { id, requestFile, replyFile: path.join(channelDir, "replies", `${id}.json`) };
}

describe("peer sender verification", () => {
	it("reads the sender and its parent chain from session headers only", () => {
		const dir = tempDir();
		const root = writeSession(dir);
		const parent = writeSession(dir, { parentSession: root.file });
		const fork = writeSession(dir, { parentSession: parent.file });

		const plain = verified({ sessionFile: root.file, sessionId: "claimed-id", cwd: "/claimed" });
		assert.equal(plain.sessionId, root.id);
		assert.equal(plain.cwd, dir);
		assert.deepEqual(plain.parents, []);
		assert.equal(plain.rootReached, true);
		assert.equal(plain.chainBreak, undefined);

		const chained = verified({ sessionFile: fork.file });
		assert.equal(chained.sessionId, fork.id);
		assert.deepEqual(chained.parents, [
			{ sessionId: parent.id, sessionFile: parent.file, cwd: dir },
			{ sessionId: root.id, sessionFile: root.file, cwd: dir },
		]);
		assert.equal(chained.rootReached, true);
	});

	it("keeps a verified sender with a cut chain and names the cut", () => {
		const dir = tempDir();
		const orphan = verified({ sessionFile: writeSession(dir, { parentSession: path.join(dir, "gone.jsonl") }).file });
		assert.deepEqual(orphan.parents, []);
		assert.equal(orphan.rootReached, false);
		assert.equal(orphan.chainBreak, "missing");

		const broken = writeSession(dir, { header: "not json" });
		assert.equal(verified({ sessionFile: writeSession(dir, { parentSession: broken.file }).file }).chainBreak, "unreadable");
		assert.equal(verified({ sessionFile: writeSession(dir, { parentSession: "relative.jsonl" }).file }).chainBreak, "unreadable");
		const badParent = writeSession(dir, { header: JSON.stringify({ type: "session", version: 3, id: "bad-parent", timestamp: "t", cwd: dir, parentSession: 42 }) });
		const badLink = verified({ sessionFile: badParent.file });
		assert.deepEqual([badLink.parents.length, badLink.rootReached, badLink.chainBreak], [0, false, "unreadable"]);

		const a = path.join(dir, "a.jsonl");
		const b = path.join(dir, "b.jsonl");
		fs.writeFileSync(a, `${JSON.stringify({ type: "session", version: 3, id: "a", timestamp: "t", cwd: dir, parentSession: b })}\n`);
		fs.writeFileSync(b, `${JSON.stringify({ type: "session", version: 3, id: "b", timestamp: "t", cwd: dir, parentSession: a })}\n`);
		const cycle = verified({ sessionFile: a });
		assert.deepEqual(cycle.parents.map((link) => link.sessionId), ["b"]);
		assert.equal(cycle.chainBreak, "cycle");

		let last = writeSession(dir);
		for (let i = 0; i < MAX_PEER_PARENT_LINKS + 1; i++) last = writeSession(dir, { parentSession: last.file });
		const long = verified({ sessionFile: writeSession(dir, { parentSession: last.file }).file });
		assert.equal(long.parents.length, MAX_PEER_PARENT_LINKS);
		assert.equal(long.chainBreak, "limit");
		assert.equal(long.rootReached, false);
		let atLimit = writeSession(dir, { header: JSON.stringify({ type: "session", version: 3, id: "bad-tail", timestamp: "t", cwd: dir, parentSession: 42 }) });
		for (let i = 0; i < MAX_PEER_PARENT_LINKS - 1; i++) atLimit = writeSession(dir, { parentSession: atLimit.file });
		const badTail = verified({ sessionFile: writeSession(dir, { parentSession: atLimit.file }).file });
		assert.deepEqual([badTail.parents.length, badTail.rootReached, badTail.chainBreak], [MAX_PEER_PARENT_LINKS, false, "unreadable"]);
	});

	it("reads the files a path with .. after a symbolic link names, as the OS resolves it", () => {
		const dir = tempDir();
		const real = path.join(dir, "archive");
		fs.mkdirSync(path.join(real, "sub"), { recursive: true });
		fs.symlinkSync(path.join(real, "sub"), path.join(dir, "link"));
		// Built by hand: path.join would normalize `link/..` away.
		const viaLink = (file: string) => `${dir}/link/../${path.basename(file)}`;
		const root = writeSession(real);
		const sender = writeSession(real, { parentSession: viaLink(root.file) });

		const named = verified({ sessionFile: viaLink(sender.file) });
		assert.equal(named.sessionId, sender.id);
		assert.equal(named.sessionFile, viaLink(sender.file));
		assert.deepEqual(named.parents, [{ sessionId: root.id, sessionFile: viaLink(root.file), cwd: real }]);
		assert.equal(named.rootReached, true);
	});

	it("bounds every sender field to 4096 characters, counted in code points", () => {
		const exact = "\u{1F600}".repeat(4096);
		const long = `${exact}tail`;
		const sender: PeerSender = { sessionId: long, sessionFile: exact, cwd: long, parents: [{ sessionId: "p", sessionFile: long, cwd: exact }], rootReached: true };
		const lines = peerSenderLines(sender);
		assert.equal(lines[0], `Sender session: ${exact}…`);
		assert.equal(lines[1], `Sender file: ${exact}`);
		assert.equal(lines[2], `Sender cwd: ${exact}…`);
		assert.equal(lines[lines.length - 1], `- p (file ${exact}…, cwd ${exact})`);
	});

	it("refuses a sender without a readable session file header", () => {
		const dir = tempDir();
		const session = writeSession(dir);
		assert.match(refusal(undefined), /sender\.sessionFile is missing/);
		assert.match(refusal("/a/b.jsonl"), /sender\.sessionFile is missing/);
		assert.match(refusal({ sessionId: session.id }), /sender\.sessionFile is missing/);
		assert.match(refusal({ sessionFile: path.relative(process.cwd(), session.file) }), /not an absolute path/);
		assert.match(refusal({ sessionFile: session.file.replace(/\.jsonl$/, ".json") }), /not an absolute path/);
		assert.match(refusal({ sessionFile: path.join(dir, "gone.jsonl") }), /does not exist/);
		const subdir = path.join(dir, "dir.jsonl");
		fs.mkdirSync(subdir);
		assert.match(refusal({ sessionFile: subdir }), /not a regular file/);
		assert.match(refusal({ sessionFile: writeSession(dir, { header: JSON.stringify({ type: "message", id: "x", cwd: dir }) }).file }), /session header/);
		const empty = path.join(dir, "empty.jsonl");
		fs.writeFileSync(empty, "");
		assert.match(refusal({ sessionFile: empty }), /session header/);
	});
});

describe("peer requests on the supervisor channel", () => {
	it("takes a request with a verified sender as a card with a turn and an event, ignoring its own words", async () => {
		const dir = tempDir();
		const origin = writeSession(dir);
		const fork = writeSession(dir, { parentSession: origin.file });
		const { sessionId, channel, sent, events, entries, tools } = receiver();
		const request = writePeerRequest({
			to: sessionId,
			sender: { sessionFile: fork.file, sessionId: "coordinator-claimed" },
			extra: { runId: "run-claimed", agent: "coordinator-claimed", childIndex: 0, childTarget: "coordinator-claimed" },
		});
		try {
			channel.start();
			assert.equal(sent.length, 1);
			const card = sent[0]!;
			assert.equal(card.message.customType, PEER_REQUEST_MESSAGE_TYPE);
			assert.deepEqual(card.options, { triggerTurn: true, deliverAs: "followUp" });
			assert.match(card.message.content ?? "", new RegExp(`Sender session: ${fork.id}`));
			assert.ok((card.message.content ?? "").includes(`- ${origin.id} (file ${origin.file}, cwd ${dir})`));
			assert.doesNotMatch(card.message.content ?? "", /claimed/);
			const peer = card.message.details?.peer as PeerSender;
			assert.equal(peer.sessionId, fork.id);
			assert.deepEqual(peer.parents.map((link) => link.sessionId), [origin.id]);
			assert.equal(card.message.details?.runId, undefined);
			assert.equal(card.message.details?.childTarget, undefined);

			const event = events.find((candidate) => candidate.channel === SUBAGENT_PEER_REQUEST_EVENT);
			assert.ok(event, "the code gets the peer request");
			assert.equal(event.data.requestId, request.id);
			assert.equal(event.data.message, "Please decide");
			assert.equal(event.data.reason, "need_decision");
			assert.equal(event.data.expectsReply, true);
			assert.equal(event.data.expiresAt, undefined);
			assert.equal((event.data.sender as PeerSender).sessionId, fork.id);
			assert.equal(events.some((candidate) => candidate.channel !== SUBAGENT_PEER_REQUEST_EVENT), false);
			assert.equal(channel.pending.has(request.id), true);

			await tools.find((tool) => tool.name === "subagent_supervisor")!.execute("call", { action: "reply", to: fork.id, message: "Go ahead" });
			const reply = JSON.parse(fs.readFileSync(request.replyFile, "utf-8")) as { requestId?: string; message?: string };
			assert.deepEqual([reply.requestId, reply.message], [request.id, "Go ahead"]);
			assert.equal(fs.existsSync(request.requestFile), false);
			const entry = entries.find((candidate) => candidate.customType === SUPERVISOR_REPLY_ENTRY_TYPE);
			assert.deepEqual(entry?.data.peer, { sessionId: fork.id, sessionFile: fork.file });
			assert.throws(() => channel.reply({ runId: "run-claimed", replyTo: request.id, message: "x" }), /No pending supervisor request/);
		} finally {
			channel.dispose();
		}
	});

	it("never takes a peer from a child request, whatever it says", () => {
		const { sessionId, channel, sent, events } = receiver();
		const claimed = { sessionId: "claimed-peer", sessionFile: "/claimed/peer.jsonl", cwd: "/claimed", parents: [], rootReached: true };
		const child = { runId: `run-${randomUUID()}`, agent: "worker", childIndex: 0, peer: claimed };
		const waiting = writePeerRequest({ to: sessionId, extra: child });
		const progress = writePeerRequest({ to: sessionId, reason: "progress_update", extra: child });
		try {
			channel.start();
			assert.equal(events.some((candidate) => candidate.channel === SUBAGENT_PEER_REQUEST_EVENT), false);
			assert.equal(sent.length, 1);
			const card = sent[0]!;
			assert.notEqual(card.message.customType, PEER_REQUEST_MESSAGE_TYPE);
			assert.equal(card.message.details?.peer, undefined);
			assert.equal(card.message.details?.agent, "worker");
			assert.doesNotMatch(card.message.content ?? "", /claimed/);
			assert.equal(channel.pending.get(waiting.id)?.peer, undefined);
			assert.equal(fs.existsSync(progress.requestFile), false);
		} finally {
			channel.dispose();
		}
	});

	it("leaves a request addressed to another session untouched", () => {
		const dir = tempDir();
		const sender = writeSession(dir);
		const { sessionId, channel, sent, events } = receiver();
		const foreign = writePeerRequest({ to: `session-${randomUUID()}`, channelOf: sessionId, sender: { sessionFile: sender.file } });
		try {
			channel.start();
			assert.equal(sent.length, 0);
			assert.equal(events.length, 0);
			assert.equal(fs.existsSync(foreign.requestFile), true);
			assert.equal(fs.existsSync(foreign.replyFile), false);
			assert.equal(channel.hasPendingRequests(), false);
		} finally {
			channel.dispose();
		}
	});

	it("refuses a request whose sender is not verified without showing it to the model or the code", () => {
		const dir = tempDir();
		const { sessionId, channel, sent, events } = receiver();
		const waiting = writePeerRequest({ to: sessionId, sender: { sessionFile: path.join(dir, "gone.jsonl") } });
		const progress = writePeerRequest({ to: sessionId, sender: {}, reason: "progress_update" });
		try {
			channel.start();
			assert.equal(sent.length, 0);
			assert.equal(events.length, 0);
			assert.equal(fs.existsSync(waiting.requestFile), false);
			const reply = JSON.parse(fs.readFileSync(waiting.replyFile, "utf-8")) as { message?: string; refused?: boolean };
			assert.match(reply.message ?? "", /^Request refused: the sender session could not be verified: the sender session file does not exist/);
			assert.equal(reply.refused, true);
			assert.equal(fs.existsSync(progress.requestFile), false);
			assert.equal(fs.existsSync(progress.replyFile), false);
			assert.equal(channel.hasPendingRequests(), false);
		} finally {
			channel.dispose();
		}
	});

	it("gives a verified progress update to the code only", () => {
		const dir = tempDir();
		const sender = writeSession(dir);
		const { sessionId, channel, sent, events } = receiver();
		const progress = writePeerRequest({ to: sessionId, sender: { sessionFile: sender.file }, reason: "progress_update" });
		try {
			channel.start();
			assert.equal(sent.length, 0);
			assert.equal(events.length, 1);
			assert.equal(events[0]!.channel, SUBAGENT_PEER_REQUEST_EVENT);
			assert.equal(events[0]!.data.expectsReply, false);
			assert.equal(events[0]!.data.expiresAt, undefined);
			assert.equal((events[0]!.data.sender as PeerSender).sessionId, sender.id);
			assert.equal(fs.existsSync(progress.requestFile), false);
		} finally {
			channel.dispose();
		}
	});
});

describe("peer code messages and notes", () => {
	it("gives a message of a peer's code to the code only, with the verified sender", () => {
		const dir = tempDir();
		const sender = writeSession(dir);
		const { sessionId, channel, sent, events, entries } = receiver();
		cleanup.push(resolvePeerChannelDir(sessionId));
		const requestId = sendPeerRequest({ to: sessionId, senderFile: sender.file, message: "Build is green", delivery: { kind: "message", data: { build: 42 } } });
		try {
			channel.start();
			assert.equal(sent.length, 0);
			assert.equal(entries.length, 0);
			assert.equal(events.length, 1);
			const event = events[0]!;
			assert.equal(event.channel, SUBAGENT_PEER_MESSAGE_EVENT);
			assert.deepEqual([event.data.requestId, event.data.kind, event.data.message], [requestId, "message", "Build is green"]);
			assert.deepEqual(event.data.data, { build: 42 });
			assert.equal(event.data.entryId, undefined);
			assert.equal((event.data.sender as PeerSender).sessionId, sender.id);
			assert.equal(fs.existsSync(path.join(resolvePeerChannelDir(sessionId), "requests", `${requestId}.json`)), false);
		} finally {
			channel.dispose();
		}
	});

	it("records a peer note outside the model's context after writing out the receiver's session file", () => {
		const dir = tempDir();
		const sender = writeSession(dir);
		const sessionFile = path.join(dir, "receiver.jsonl");
		const { sessionId, channel, sent, events, entries } = receiver({ sessionFile });
		cleanup.push(resolvePeerChannelDir(sessionId));
		const requestId = sendPeerRequest({ to: sessionId, senderFile: sender.file, message: "Deploy finished", delivery: { kind: "note", level: "warning", details: "3 hosts" } });
		try {
			channel.start();
			assert.equal(sent.length, 0);
			assert.equal(entries.length, 1);
			const entry = entries[0]!;
			assert.equal(entry.customType, PEER_NOTE_ENTRY_TYPE);
			assert.equal(entry.fileWritten, true, "the receiver's session file is written out before the note");
			assert.equal(entry.data.version, 1);
			assert.equal(entry.data.requestId, requestId);
			assert.deepEqual(entry.data.notice, {
				text: "Deploy finished",
				level: "warning",
				details: `${peerSenderLines(verified({ sessionFile: sender.file })).join("\n")}\n\n3 hosts`,
			});
			assert.equal((entry.data.sender as PeerSender).sessionId, sender.id);
			assert.equal(events.length, 1);
			const event = events[0]!;
			assert.equal(event.channel, SUBAGENT_PEER_MESSAGE_EVENT);
			assert.deepEqual([event.data.requestId, event.data.kind, event.data.message, event.data.entryId], [requestId, "note", "Deploy finished", "entry-1"]);
			assert.equal((event.data.sender as PeerSender).sessionId, sender.id);
		} finally {
			channel.dispose();
		}
	});

	it("gives a peer's messages and notes to the code in the order they were sent", () => {
		const dir = tempDir();
		const sender = writeSession(dir);
		const { sessionId, channel, events, entries } = receiver({ sessionFile: path.join(dir, "receiver.jsonl") });
		cleanup.push(resolvePeerChannelDir(sessionId));
		// One poll takes them all at once.
		const sentIds = Array.from({ length: 20 }, (_, index) => sendPeerRequest({
			to: sessionId,
			senderFile: sender.file,
			message: `Step ${index}`,
			delivery: index % 2 === 0 ? { kind: "message" } : { kind: "note", level: "info" },
		}));
		try {
			channel.start();
			assert.deepEqual(events.map((event) => event.data.requestId), sentIds);
			assert.deepEqual(entries.map((entry) => entry.data.requestId), sentIds.filter((_, index) => index % 2 === 1));
		} finally {
			channel.dispose();
		}
	});

	it("never delivers a code message of a child request or of an unverified sender", () => {
		const { sessionId, channel, events, entries } = receiver();
		const child = writePeerRequest({
			to: sessionId,
			reason: "progress_update",
			extra: { runId: `run-${randomUUID()}`, agent: "worker", childIndex: 0, peerDelivery: { kind: "note", level: "info" } },
		});
		const unverified = writePeerRequest({ to: sessionId, reason: "progress_update", sender: { sessionFile: "/nowhere/gone.jsonl" }, extra: { peerDelivery: { kind: "message" } } });
		try {
			channel.start();
			assert.equal(entries.length, 0);
			assert.equal(events.length, 0);
			assert.equal(fs.existsSync(child.requestFile), false);
			assert.equal(fs.existsSync(unverified.requestFile), false);
		} finally {
			channel.dispose();
		}
	});

	it("keeps the entry id of a note Pi added to memory before failing to write it", () => {
		const dir = tempDir();
		const sender = writeSession(dir);
		const { sessionId, channel, events, entries } = receiver({ sessionFile: path.join(dir, "receiver.jsonl"), appendFails: true });
		cleanup.push(resolvePeerChannelDir(sessionId));
		const requestId = sendPeerRequest({ to: sessionId, senderFile: sender.file, message: "Disk is full", delivery: { kind: "note", level: "error" } });
		try {
			channel.start();
			assert.equal(entries.length, 1);
			assert.equal(events.length, 1);
			assert.deepEqual([events[0]!.data.requestId, events[0]!.data.kind, events[0]!.data.entryId], [requestId, "note", "entry-1"]);
		} finally {
			channel.dispose();
		}
	});

	it("records a note in memory and still emits it when the receiver has no session context", (t) => {
		const errors = t.mock.method(console, "error", () => {});
		const dir = tempDir();
		const sender = writeSession(dir);
		const { sessionId, channel, events, entries } = receiver({ sessionFile: path.join(dir, "receiver.jsonl"), noContext: true });
		cleanup.push(resolvePeerChannelDir(sessionId));
		const requestId = sendPeerRequest({ to: sessionId, senderFile: sender.file, message: "No context", delivery: { kind: "note", level: "info" } });
		try {
			channel.start();
			assert.equal(entries.length, 1);
			assert.equal(entries[0]!.fileWritten, false);
			assert.equal(events.length, 1);
			assert.deepEqual([events[0]!.data.requestId, events[0]!.data.kind, events[0]!.data.entryId], [requestId, "note", undefined]);
			assert.ok(errors.mock.calls.length > 0, "the missing session context is reported");
		} finally {
			channel.dispose();
		}
	});

	it("rewrites a file left by an earlier failed write-out of an unflushed session", () => {
		const sessionFile = path.join(tempDir(), "left.jsonl");
		const header = JSON.stringify({ type: "session", version: 3, id: "left-1", timestamp: new Date().toISOString(), cwd: process.cwd() });
		fs.writeFileSync(sessionFile, `${header}\n`);
		let rewrites = 0;
		const manager = {
			flushed: false,
			_rewriteFile: () => {
				rewrites++;
				fs.writeFileSync(sessionFile, `${header}\n{"type":"custom"}\n`);
			},
		};
		assert.equal(ensureSessionFileWritten(manager, sessionFile, "left-1"), true);
		assert.equal(rewrites, 1);
		assert.equal(manager.flushed, true);
	});

	it("keeps a file of another session when the write-out cannot open it", () => {
		const sessionFile = path.join(tempDir(), "foreign.jsonl");
		const foreign = `${JSON.stringify({ type: "session", version: 3, id: "other-1", timestamp: new Date().toISOString(), cwd: process.cwd() })}\n`;
		fs.writeFileSync(sessionFile, foreign);
		const manager = {
			flushed: false,
			_rewriteFile: () => {
				throw new Error("EACCES: permission denied");
			},
		};
		assert.throws(() => ensureSessionFileWritten(manager, sessionFile, "mine-1"), /EACCES/);
		assert.equal(fs.readFileSync(sessionFile, "utf-8"), foreign);
		assert.equal(manager.flushed, false);
	});

	it("removes a session file cut by a failed write-out, so Pi can still create it", () => {
		const sessionFile = path.join(tempDir(), "cut.jsonl");
		const manager = {
			flushed: false,
			_rewriteFile: () => {
				fs.writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: "cut-1", timestamp: new Date().toISOString(), cwd: process.cwd() })}\n`);
				throw new Error("ENOSPC: no space left on device");
			},
		};
		assert.throws(() => ensureSessionFileWritten(manager, sessionFile, "cut-1"), /ENOSPC/);
		assert.equal(fs.existsSync(sessionFile), false);
		assert.equal(manager.flushed, false);
	});

	it("refuses a peer request over 64 KiB without writing it", () => {
		const to = `session-${randomUUID()}`;
		assert.throws(
			() => sendPeerRequest({ to, senderFile: "/sessions/sender.jsonl", message: "x".repeat(70 * 1024), delivery: { kind: "message" } }),
			/Peer request is too large/,
		);
		assert.equal(fs.existsSync(resolvePeerChannelDir(to)), false);
	});

	it("measures a peer request as its file is written, nested data included", () => {
		const to = `session-${randomUUID()}`;
		// About 53 KiB with tab indents, about 77 KiB as written with two-space indents.
		const data = Array.from({ length: 2400 }, () => ({ k: 1 }));
		assert.throws(
			() => sendPeerRequest({
				to,
				senderFile: "/sessions/sender.jsonl",
				message: "x",
				delivery: { kind: "message", data },
			}),
			/Peer request is too large/,
		);
		assert.equal(fs.existsSync(resolvePeerChannelDir(to)), false);
	});
});

describe("peer questions to a model", () => {
	it("gives the reply of a peer's model to the asking code once, refusals included", async () => {
		const dir = tempDir();
		const sender = writeSession(dir);
		const ticks: Array<() => void> = [];
		let stopped = 0;
		const timers = {
			setInterval: (callback: () => void) => {
				ticks.push(callback);
				return { unref: () => {} };
			},
			clearInterval: () => { stopped++; },
			setImmediate,
			clearImmediate,
		};
		const asker = receiver({ timers: timers as never });
		const target = receiver();
		const channelDir = resolvePeerChannelDir(target.sessionId);
		cleanup.push(channelDir);
		const interview = { questions: [{ id: "q1", question: "A or B?" }] };
		const answer = "```json\n{\"q1\":\"A\"}\n```";
		cleanup.push(resolvePeerChannelDir(asker.sessionId));
		const requestId = asker.channel.askPeer({ to: target.sessionId, senderFile: sender.file, senderId: asker.sessionId, message: "Pick one", ask: { reason: "interview_request", interview } });
		const refusedId = asker.channel.askPeer({ to: target.sessionId, senderFile: path.join(dir, "gone.jsonl"), senderId: asker.sessionId, message: "Decide", ask: { reason: "need_decision" } });
		const replyFile = path.join(channelDir, "replies", `${requestId}.json`);
		const refusedFile = path.join(channelDir, "replies", `${refusedId}.json`);
		try {
			assert.equal(ticks.length, 1, "one poller serves every question");
			ticks[0]!();
			assert.equal(asker.events.length, 0, "no event before a reply");
			assert.equal(stopped, 0, "the poller keeps running while a question waits");

			target.channel.start();
			assert.equal(target.sent.length, 1);
			assert.deepEqual(target.sent[0]!.options, { triggerTurn: true, deliverAs: "followUp" });
			assert.deepEqual(target.sent[0]!.message.details?.interview, interview);
			await target.tools.find((tool) => tool.name === "subagent_supervisor")!.execute("call", { action: "reply", replyTo: requestId, message: answer });
			assert.equal(fs.existsSync(replyFile), true);
			assert.equal(fs.existsSync(refusedFile), true);

			ticks[0]!();
			const replies = () => asker.events.filter((event) => event.channel === SUBAGENT_PEER_REPLY_EVENT);
			assert.equal(replies().length, 2);
			assert.deepEqual(replies().find((event) => event.data.requestId === requestId)?.data, {
				requestId,
				to: target.sessionId,
				reason: "interview_request",
				status: "replied",
				message: answer,
				structuredReply: { q1: "A" },
			});
			const refusal = replies().find((event) => event.data.requestId === refusedId)?.data;
			assert.equal(refusal?.status, "refused");
			assert.equal(refusal?.reason, "need_decision");
			assert.match(String(refusal?.message), /^Request refused: the sender session could not be verified/);
			assert.equal("structuredReply" in (refusal ?? {}), false);
			assert.equal(fs.existsSync(replyFile), false);
			assert.equal(fs.existsSync(refusedFile), false);
			assert.equal(stopped, 1, "the poller stops once no question waits");

			ticks[0]!();
			assert.equal(replies().length, 2, "each reply comes once");
			assert.equal(target.events.some((event) => event.channel === SUBAGENT_PEER_REPLY_EVENT), false, "only the asking code gets the reply");
		} finally {
			asker.channel.dispose();
			target.channel.dispose();
		}
	});

	it("shows a question card Pi dropped from its queue once again without a turn, and not a shown one", () => {
		const dir = tempDir();
		const sender = writeSession(dir);
		const target = receiver();
		cleanup.push(resolvePeerChannelDir(target.sessionId));
		sendPeerRequest({ to: target.sessionId, senderFile: sender.file, message: "Decide", ask: { reason: "need_decision" } });
		sendPeerRequest({ to: target.sessionId, senderFile: sender.file, message: "Pick", ask: { reason: "need_decision" } });
		try {
			target.channel.start();
			assert.equal(target.sent.length, 2);
			const [dropped, shown] = target.sent;
			target.channel.peerCardShown({ role: "custom", ...shown!.message });
			target.channel.resendLostPeerCards();
			assert.equal(target.sent.length, 3, "only the card Pi did not show comes again");
			assert.deepEqual(target.sent[2]!.message, dropped!.message);
			assert.deepEqual(target.sent[2]!.options, { triggerTurn: false });
			target.channel.resendLostPeerCards();
			assert.equal(target.sent.length, 3, "a card comes again only once");
		} finally {
			target.channel.dispose();
		}
	});
});

describe("pending peer requests", () => {
	const peerReplies = (events: Array<{ channel: string; data: Record<string, unknown> }>) =>
		events.filter((event) => event.channel === SUBAGENT_PEER_REPLY_EVENT);
	const replyTool = (tools: Tool[]) => tools.find((tool) => tool.name === "subagent_supervisor")!;
	/** Make `fs[name]` throw `code` for the paths `fails` picks, in every module, until the returned restore runs. */
	const failFs = (name: "rmSync" | "linkSync" | "mkdirSync" | "readFileSync" | "openSync" | "readdirSync", code: string, fails: (file: string) => boolean) => {
		const object = (fs as unknown as { default: Record<string, (...args: unknown[]) => unknown> }).default;
		const original = object[name];
		object[name] = (...args: unknown[]) => {
			if (fails(String(args[0]))) throw Object.assign(new Error(`${code}: ${name} failed`), { code });
			return original(...args);
		};
		syncBuiltinESMExports();
		return () => {
			object[name] = original;
			syncBuiltinESMExports();
		};
	};
	/** Timers that honour clearInterval, so that a stopped outbox poller no longer ticks. */
	/** Make a stat of the paths `fails` picks fail with EIO, `fs.existsSync` included, in every module, until the returned restore runs. */
	/** Make `fs[name]` throw `code` on a descriptor of `file` opened meanwhile, in every module, until the returned restore runs. */
	const failOpened = (name: "readSync" | "fstatSync", code: string, file: string) => {
		const object = (fs as unknown as { default: Record<string, (...args: unknown[]) => unknown> }).default;
		const { openSync, closeSync } = object;
		const original = object[name];
		const fds = new Set<unknown>();
		object.openSync = (...args: unknown[]) => {
			const fd = openSync(...args);
			if (String(args[0]) === file) fds.add(fd);
			return fd;
		};
		object.closeSync = (...args: unknown[]) => {
			fds.delete(args[0]);
			return closeSync(...args);
		};
		object[name] = (...args: unknown[]) => {
			if (fds.has(args[0])) throw Object.assign(new Error(`${code}: ${name} failed`), { code });
			return original(...args);
		};
		syncBuiltinESMExports();
		return () => {
			object.openSync = openSync;
			object.closeSync = closeSync;
			object[name] = original;
			syncBuiltinESMExports();
		};
	};
	const failStat = (fails: (file: string) => boolean) => {
		const object = (fs as unknown as { default: Record<string, (...args: unknown[]) => unknown> }).default;
		const { existsSync, statSync } = object;
		object.existsSync = (...args: unknown[]) => (fails(String(args[0])) ? false : existsSync(...args));
		object.statSync = (...args: unknown[]) => {
			if (fails(String(args[0]))) throw Object.assign(new Error("EIO: i/o error, stat"), { code: "EIO" });
			return statSync(...args);
		};
		syncBuiltinESMExports();
		return () => {
			object.existsSync = existsSync;
			object.statSync = statSync;
			syncBuiltinESMExports();
		};
	};
	const liveTimers = () => {
		const live = new Set<() => void>();
		const timers = {
			setInterval: (callback: () => void) => {
				live.add(callback);
				return { callback, unref: () => {} };
			},
			clearInterval: (handle?: { callback: () => void }) => {
				if (handle) live.delete(handle.callback);
			},
			setImmediate,
			clearImmediate,
		};
		return { timers: timers as never, tick: () => { for (const callback of [...live]) callback(); } };
	};

	it("turns away a reply to a question its sender cancelled, and the sender gets no event", async () => {
		const dir = tempDir();
		const sender = writeSession(dir);
		const clock = manualTimers();
		const asker = receiver({ timers: clock.timers });
		const target = receiver();
		cleanup.push(resolvePeerChannelDir(asker.sessionId), resolvePeerChannelDir(target.sessionId));
		const requestId = asker.channel.askPeer({ to: target.sessionId, senderFile: sender.file, senderId: asker.sessionId, message: "Decide", ask: { reason: "need_decision" } });
		const channelDir = resolvePeerChannelDir(target.sessionId);
		try {
			target.channel.start();
			assert.equal(target.channel.pending.has(requestId), true);
			assert.deepEqual(asker.channel.peerPending(asker.sessionId).map((entry) => [entry.requestId, entry.to, entry.kind, entry.reason]), [[requestId, target.sessionId, "ask", "need_decision"]]);
			assert.equal(asker.channel.cancelPeer(asker.sessionId, requestId), "cancelled");
			assert.deepEqual(asker.channel.peerPending(asker.sessionId), []);

			await assert.rejects(replyTool(target.tools).execute("call", { action: "reply", replyTo: requestId, message: "Too late" }), /its sender cancelled it/);
			assert.equal(target.channel.pending.has(requestId), false);
			assert.equal(fs.existsSync(path.join(channelDir, "replies", `${requestId}.json`)), false, "the receiver removes the marker");
			assert.equal(fs.existsSync(path.join(channelDir, "requests", `${requestId}.json`)), false);
			await assert.rejects(replyTool(target.tools).execute("call", { action: "reply", replyTo: requestId, message: "Again" }), /its sender cancelled it/);

			clock.tick();
			assert.equal(peerReplies(asker.events).length, 0, "a cancelled question has no event");
			assert.equal(asker.channel.cancelPeer(asker.sessionId, requestId), "not-found");
		} finally {
			asker.channel.dispose();
			target.channel.dispose();
		}
	});

	it("lets a reply that came first win over a cancellation, and still gives it to the code", async () => {
		const dir = tempDir();
		const sender = writeSession(dir);
		const clock = manualTimers();
		const asker = receiver({ timers: clock.timers });
		const target = receiver();
		cleanup.push(resolvePeerChannelDir(asker.sessionId), resolvePeerChannelDir(target.sessionId));
		const requestId = asker.channel.askPeer({ to: target.sessionId, senderFile: sender.file, senderId: asker.sessionId, message: "Decide", ask: { reason: "need_decision" } });
		try {
			target.channel.start();
			await replyTool(target.tools).execute("call", { action: "reply", replyTo: requestId, message: "Done" });
			assert.equal(asker.channel.cancelPeer(asker.sessionId, requestId), "answered");
			clock.tick();
			assert.deepEqual(peerReplies(asker.events).map((event) => [event.data.requestId, event.data.status, event.data.message]), [[requestId, "replied", "Done"]]);
			assert.deepEqual(asker.channel.peerPending(asker.sessionId), []);
			assert.equal(asker.channel.cancelPeer(asker.sessionId, requestId), "answered", "a question that left the outbox is still known");
		} finally {
			asker.channel.dispose();
			target.channel.dispose();
		}
	});

	it("ends a question at its expiry with status expired once, and turns a later reply away", async () => {
		const dir = tempDir();
		const sender = writeSession(dir);
		const clock = manualTimers();
		const asker = receiver({ timers: clock.timers });
		const target = receiver();
		cleanup.push(resolvePeerChannelDir(asker.sessionId), resolvePeerChannelDir(target.sessionId));
		const requestId = asker.channel.askPeer({ to: target.sessionId, senderFile: sender.file, senderId: asker.sessionId, message: "Decide", ttlMs: 200, ask: { reason: "need_decision" } });
		try {
			target.channel.start();
			assert.equal(target.channel.pending.has(requestId), true);
			await new Promise((resolve) => setTimeout(resolve, 250));
			assert.equal(asker.channel.cancelPeer(asker.sessionId, requestId), "expired", "the expiry wins over a later cancellation");
			clock.tick();
			assert.deepEqual(peerReplies(asker.events).map((event) => [event.data.requestId, event.data.reason, event.data.status]), [[requestId, "need_decision", "expired"]]);
			assert.deepEqual(asker.channel.peerPending(asker.sessionId), []);

			await assert.rejects(replyTool(target.tools).execute("call", { action: "reply", replyTo: requestId, message: "Too late" }), /it expired/);
			clock.tick();
			assert.equal(peerReplies(asker.events).length, 1, "the expiry comes once");
			assert.equal(asker.channel.cancelPeer(asker.sessionId, requestId), "expired");
		} finally {
			asker.channel.dispose();
			target.channel.dispose();
		}
	});

	it("never delivers a message cancelled before its receiver took it, and turns away the cancellation of one it took", () => {
		const dir = tempDir();
		const sender = writeSession(dir);
		const clock = manualTimers();
		const asker = receiver({ timers: clock.timers });
		const target = receiver();
		cleanup.push(resolvePeerChannelDir(asker.sessionId), resolvePeerChannelDir(target.sessionId));
		const send = (message: string) => asker.channel.askPeer({ to: target.sessionId, senderFile: sender.file, senderId: asker.sessionId, message, delivery: { kind: "message" } });
		const cancelledId = send("cancelled");
		const takenId = send("taken");
		try {
			assert.equal(asker.channel.cancelPeer(asker.sessionId, cancelledId), "cancelled");
			target.channel.start();
			const delivered = target.events.filter((event) => event.channel === SUBAGENT_PEER_MESSAGE_EVENT).map((event) => event.data.requestId);
			assert.deepEqual(delivered, [takenId]);
			assert.deepEqual(fs.readdirSync(path.join(resolvePeerChannelDir(target.sessionId), "requests")), [], "the taken file goes after delivery");
			assert.equal(asker.channel.cancelPeer(asker.sessionId, takenId), "taken");
			clock.tick();
			assert.deepEqual(asker.channel.peerPending(asker.sessionId), []);
			assert.equal(asker.channel.cancelPeer(asker.sessionId, takenId), "taken", "a request that left the outbox is still known");
			assert.equal(asker.channel.cancelPeer(asker.sessionId, cancelledId), "not-found");
		} finally {
			asker.channel.dispose();
			target.channel.dispose();
		}
	});

	it("delivers again a message whose receiver died while delivering it, even past its expiry", async () => {
		const dir = tempDir();
		const sender = writeSession(dir);
		const target = receiver();
		cleanup.push(resolvePeerChannelDir(target.sessionId));
		const requestId = sendPeerRequest({ to: target.sessionId, senderFile: sender.file, message: "again", ttlMs: 1, delivery: { kind: "message" } });
		const requestsDir = path.join(resolvePeerChannelDir(target.sessionId), "requests");
		// As if a runtime took the file before its expiry and died before the delivery.
		fs.renameSync(path.join(requestsDir, `${requestId}.json`), path.join(requestsDir, `.taking-${requestId}.json`));
		await new Promise((resolve) => setTimeout(resolve, 10));
		try {
			target.channel.start();
			assert.deepEqual(target.events.filter((event) => event.channel === SUBAGENT_PEER_MESSAGE_EVENT).map((event) => event.data.requestId), [requestId]);
			assert.deepEqual(fs.readdirSync(requestsDir), []);
		} finally {
			target.channel.dispose();
		}
	});

	it("takes a message on a later poll when renaming its file failed", () => {
		const dir = tempDir();
		const sender = writeSession(dir);
		const target = receiver();
		cleanup.push(resolvePeerChannelDir(target.sessionId));
		const requestId = sendPeerRequest({ to: target.sessionId, senderFile: sender.file, message: "later", delivery: { kind: "message" } });
		const requestsDir = path.join(resolvePeerChannelDir(target.sessionId), "requests");
		// A directory in the way makes the rename fail with EISDIR.
		const blocker = path.join(requestsDir, `.taking-${requestId}.json`);
		fs.mkdirSync(blocker);
		const delivered = () => target.events.filter((event) => event.channel === SUBAGENT_PEER_MESSAGE_EVENT).map((event) => event.data.requestId);
		try {
			target.channel.start();
			assert.deepEqual(delivered(), []);
			assert.equal(fs.existsSync(path.join(requestsDir, `${requestId}.json`)), true);
			fs.rmdirSync(blocker);
			// The receiver is polled when asked for its pending requests: on darwin it runs no timer of its own.
			target.channel.hasPendingRequests();
			assert.deepEqual(delivered(), [requestId]);
			assert.deepEqual(fs.readdirSync(requestsDir), []);
		} finally {
			target.channel.dispose();
		}
	});

	it("removes on a later poll a delivered message whose file could not go, without delivering it again", () => {
		const dir = tempDir();
		const sender = writeSession(dir);
		const target = receiver();
		cleanup.push(resolvePeerChannelDir(target.sessionId));
		const requestId = sendPeerRequest({ to: target.sessionId, senderFile: sender.file, message: "once", delivery: { kind: "message" } });
		const requestsDir = path.join(resolvePeerChannelDir(target.sessionId), "requests");
		const taking = path.join(requestsDir, `.taking-${requestId}.json`);
		let content = "";
		const push = target.events.push.bind(target.events);
		target.events.push = (...items) => {
			target.events.push = push;
			// A directory in place of the taken file makes its removal after the delivery fail.
			content = fs.readFileSync(taking, "utf-8");
			fs.rmSync(taking);
			fs.mkdirSync(taking);
			return push(...items);
		};
		const delivered = () => target.events.filter((event) => event.channel === SUBAGENT_PEER_MESSAGE_EVENT).map((event) => event.data.requestId);
		try {
			target.channel.start();
			assert.deepEqual(delivered(), [requestId]);
			assert.equal(fs.statSync(taking).isDirectory(), true);
			fs.rmdirSync(taking);
			fs.writeFileSync(taking, content);
			// The receiver is polled when asked for its pending requests: on darwin it runs no timer of its own.
			target.channel.hasPendingRequests();
			assert.deepEqual(delivered(), [requestId]);
			assert.deepEqual(fs.readdirSync(requestsDir), []);
		} finally {
			target.channel.dispose();
		}
	});

	it("counts a message whose listener threw as delivered and goes on with the next", () => {
		const dir = tempDir();
		const sender = writeSession(dir);
		const target = receiver();
		cleanup.push(resolvePeerChannelDir(target.sessionId));
		const ids = [
			sendPeerRequest({ to: target.sessionId, senderFile: sender.file, message: "first", delivery: { kind: "message" } }),
			sendPeerRequest({ to: target.sessionId, senderFile: sender.file, message: "second", delivery: { kind: "message" } }),
		];
		const requestsDir = path.join(resolvePeerChannelDir(target.sessionId), "requests");
		const push = target.events.push.bind(target.events);
		target.events.push = () => {
			target.events.push = push;
			throw new Error("listener failed");
		};
		try {
			target.channel.start();
			// Whichever of the two came first met the failing listener; the other still came.
			const delivered = target.events.filter((event) => event.channel === SUBAGENT_PEER_MESSAGE_EVENT).map((event) => event.data.requestId);
			assert.equal(delivered.length, 1);
			assert.ok(ids.includes(delivered[0] as string));
			assert.deepEqual(fs.readdirSync(requestsDir), []);
		} finally {
			target.channel.dispose();
		}
	});

	it("removes old expired peer requests but keeps old ones written without expiresAt", () => {
		const owner = `session-${randomUUID()}`;
		const lasting = writePeerRequest({ to: owner, sender: { sessionFile: "/nowhere.jsonl" }, reason: "progress_update" });
		const expired = writePeerRequest({ to: owner, sender: { sessionFile: "/nowhere.jsonl" }, reason: "progress_update", extra: { expiresAt: Date.now() - 40 * 24 * 60 * 60 * 1000 } });
		const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
		fs.utimesSync(lasting.requestFile, old, old);
		fs.utimesSync(expired.requestFile, old, old);
		// The first poll of a root runtime cleans the channel root.
		const watcher = receiver();
		cleanup.push(resolvePeerChannelDir(watcher.sessionId));
		try {
			watcher.channel.start();
			assert.equal(fs.existsSync(expired.requestFile), false);
			assert.equal(fs.existsSync(lasting.requestFile), true);
		} finally {
			watcher.channel.dispose();
		}
	});

	it("ends at once a question whose request file is gone without a reply", () => {
		const dir = tempDir();
		const sender = writeSession(dir);
		const clock = manualTimers();
		const asker = receiver({ timers: clock.timers });
		const to = `session-${randomUUID()}`;
		cleanup.push(resolvePeerChannelDir(asker.sessionId), resolvePeerChannelDir(to));
		const requestId = asker.channel.askPeer({ to, senderFile: sender.file, senderId: asker.sessionId, message: "Decide", ask: { reason: "need_decision" } });
		try {
			// As if the sender died after its outbox entry and before the request file.
			fs.rmSync(path.join(resolvePeerChannelDir(to), "requests", `${requestId}.json`));
			clock.tick();
			assert.deepEqual(peerReplies(asker.events).map((event) => [event.data.requestId, event.data.status]), [[requestId, "expired"]]);
			assert.deepEqual(asker.channel.peerPending(asker.sessionId), []);
		} finally {
			asker.channel.dispose();
		}
	});

	it("gives a reply that came while the asking runtime was gone to the next runtime of the session", async () => {
		const dir = tempDir();
		const sender = writeSession(dir);
		const asker = receiver({ timers: manualTimers().timers });
		const target = receiver();
		cleanup.push(resolvePeerChannelDir(asker.sessionId), resolvePeerChannelDir(target.sessionId));
		const requestId = asker.channel.askPeer({ to: target.sessionId, senderFile: sender.file, senderId: asker.sessionId, message: "Pick", ask: { reason: "interview_request" } });
		asker.channel.dispose();
		const clock = manualTimers();
		const reloaded = receiver({ sessionId: asker.sessionId, timers: clock.timers });
		try {
			target.channel.start();
			await replyTool(target.tools).execute("call", { action: "reply", replyTo: requestId, message: "{\"pick\":\"A\"}" });
			reloaded.channel.start();
			assert.ok(clock.ticks.length > 0, "the next runtime follows the outbox it found");
			clock.tick();
			assert.deepEqual(peerReplies(reloaded.events).map((event) => event.data), [{
				requestId,
				to: target.sessionId,
				reason: "interview_request",
				status: "replied",
				message: "{\"pick\":\"A\"}",
				structuredReply: { pick: "A" },
			}]);
			assert.equal(fs.existsSync(path.join(resolvePeerChannelDir(target.sessionId), "replies", `${requestId}.json`)), false);
			assert.deepEqual(reloaded.channel.peerPending(asker.sessionId), []);
		} finally {
			reloaded.channel.dispose();
			target.channel.dispose();
		}
	});

	it("keeps following the outbox through a failed read, and peerPending follows requests queued elsewhere", () => {
		const dir = tempDir();
		const sender = writeSession(dir);
		// Timers that honour clearInterval, so that a stopped outbox poller no longer ticks.
		const live = new Set<() => void>();
		const timers = {
			setInterval: (callback: () => void) => {
				live.add(callback);
				return { callback, unref: () => {} };
			},
			clearInterval: (handle?: { callback: () => void }) => {
				if (handle) live.delete(handle.callback);
			},
			setImmediate,
			clearImmediate,
		};
		const tick = () => {
			for (const callback of [...live]) callback();
		};
		const asker = receiver({ timers: timers as never });
		const to = `session-${randomUUID()}`;
		cleanup.push(resolvePeerChannelDir(asker.sessionId), resolvePeerChannelDir(to));
		const outboxDir = path.join(resolvePeerChannelDir(asker.sessionId), "outbox");
		const idle = live.size;
		try {
			const requestId = asker.channel.askPeer({ to, senderFile: sender.file, senderId: asker.sessionId, message: "Decide", ask: { reason: "need_decision" } });
			assert.equal(live.size, idle + 1, "the outbox is followed");
			// A file in place of the outbox makes its read fail with ENOTDIR.
			fs.renameSync(outboxDir, `${outboxDir}.away`);
			fs.writeFileSync(outboxDir, "");
			tick();
			assert.equal(live.size, idle + 1, "a failed read does not end the following");
			fs.rmSync(outboxDir);
			fs.renameSync(`${outboxDir}.away`, outboxDir);
			// An entry that cannot be read keeps it followed as well.
			const unreadable = path.join(outboxDir, "unreadable.json");
			fs.writeFileSync(unreadable, "{");
			assert.equal(asker.channel.cancelPeer(asker.sessionId, requestId), "cancelled");
			tick();
			assert.equal(live.size, idle + 1, "an unreadable entry does not end the following");
			fs.rmSync(unreadable);
			tick();
			assert.equal(live.size, idle, "an empty outbox ends the following");
			// A request another runtime of the session queued meanwhile.
			sendPeerRequest({ to, senderFile: sender.file, senderId: asker.sessionId, message: "Later", delivery: { kind: "message" } });
			assert.equal(asker.channel.peerPending(asker.sessionId).length, 1);
			assert.equal(live.size, idle + 1, "peerPending follows it from now on");
		} finally {
			asker.channel.dispose();
		}
	});

	it("keeps the marker of a cancelled question while its request cannot go, also for the next runtime", async () => {
		const dir = tempDir();
		const sender = writeSession(dir);
		const asker = receiver({ timers: manualTimers().timers });
		const target = receiver();
		cleanup.push(resolvePeerChannelDir(asker.sessionId), resolvePeerChannelDir(target.sessionId));
		const channelDir = resolvePeerChannelDir(target.sessionId);
		const requestId = asker.channel.askPeer({ to: target.sessionId, senderFile: sender.file, senderId: asker.sessionId, message: "Decide", ask: { reason: "need_decision" } });
		const requestFile = path.join(channelDir, "requests", `${requestId}.json`);
		const markerFile = path.join(channelDir, "replies", `${requestId}.json`);
		// As if requests/ of the receiver had turned read-only.
		let restore = failFs("rmSync", "EACCES", (file) => file.startsWith(path.join(channelDir, "requests")));
		let reloaded: ReturnType<typeof receiver> | undefined;
		try {
			assert.equal(asker.channel.cancelPeer(asker.sessionId, requestId), "cancelled");
			target.channel.start();
			assert.equal(target.channel.pending.has(requestId), false, "a cancelled question is not shown");
			assert.equal(fs.existsSync(markerFile), true, "the marker stays while the request does");
			await assert.rejects(replyTool(target.tools).execute("call", { action: "reply", replyTo: requestId, message: "Late" }), /its sender cancelled it/);
			target.channel.dispose();
			reloaded = receiver({ sessionId: target.sessionId });
			reloaded.channel.start();
			assert.equal(reloaded.channel.pending.has(requestId), false, "nor by the next runtime");
			await assert.rejects(replyTool(reloaded.tools).execute("call", { action: "reply", replyTo: requestId, message: "Late" }), /its sender cancelled it/);
			restore();
			restore = () => {};
			reloaded.channel.hasPendingRequests();
			assert.equal(fs.existsSync(requestFile), false);
			assert.equal(fs.existsSync(markerFile), false, "both go once the request can");
		} finally {
			restore();
			asker.channel.dispose();
			(reloaded ?? target).channel.dispose();
		}
	});

	it("keeps the requests to a peer whose channel cannot be read for now", () => {
		const dir = tempDir();
		const sender = writeSession(dir);
		const clock = manualTimers();
		const asker = receiver({ timers: clock.timers });
		const to = `session-${randomUUID()}`;
		cleanup.push(resolvePeerChannelDir(asker.sessionId), resolvePeerChannelDir(to));
		const askId = asker.channel.askPeer({ to, senderFile: sender.file, senderId: asker.sessionId, message: "Decide", ask: { reason: "need_decision" } });
		const messageId = sendPeerRequest({ to, senderFile: sender.file, senderId: asker.sessionId, message: "Note", delivery: { kind: "message" } });
		const requestsDir = path.join(resolvePeerChannelDir(to), "requests");
		try {
			// A file in place of requests/ makes a stat of a request in it fail with ENOTDIR.
			fs.renameSync(requestsDir, `${requestsDir}.away`);
			fs.writeFileSync(requestsDir, "");
			clock.tick();
			assert.equal(peerReplies(asker.events).length, 0, "the question does not expire early");
			assert.deepEqual(asker.channel.peerPending(asker.sessionId).map((entry) => entry.requestId), [askId, messageId], "the message is not taken as delivered");
			fs.rmSync(requestsDir);
			fs.renameSync(`${requestsDir}.away`, requestsDir);
			clock.tick();
			assert.deepEqual(asker.channel.peerPending(asker.sessionId).map((entry) => entry.requestId), [askId, messageId]);
		} finally {
			asker.channel.dispose();
		}
	});

	it("follows the outbox at start, on peerPending and on cancelPeer while an entry cannot be read for now", async () => {
		const dir = tempDir();
		const sender = writeSession(dir);
		const sessionId = `session-${randomUUID()}`;
		const target = receiver();
		cleanup.push(resolvePeerChannelDir(sessionId), resolvePeerChannelDir(target.sessionId));
		const outboxDir = path.join(resolvePeerChannelDir(sessionId), "outbox");
		// Each question comes from another runtime of the session.
		const ask = (message: string) => sendPeerRequest({ to: target.sessionId, senderFile: sender.file, senderId: sessionId, message, ask: { reason: "need_decision" } });
		const hide = (requestId: string) => {
			const file = path.join(outboxDir, `${requestId}.json`);
			const entry = fs.readFileSync(file, "utf-8");
			fs.writeFileSync(file, "{");
			return () => fs.writeFileSync(file, entry);
		};
		const answer = async (requestId: string, message: string) => {
			target.channel.hasPendingRequests();
			await replyTool(target.tools).execute("call", { action: "reply", replyTo: requestId, message });
		};
		const clock = liveTimers();
		const asker = receiver({ sessionId, timers: clock.timers });
		const statuses = () => peerReplies(asker.events).map((event) => [event.data.requestId, event.data.status]);
		try {
			target.channel.start();
			const firstId = ask("One");
			const showFirst = hide(firstId);
			asker.channel.start();
			showFirst();
			await answer(firstId, "A");
			clock.tick();
			assert.deepEqual(statuses(), [[firstId, "replied"]], "start follows an outbox with an entry it cannot read");

			const secondId = ask("Two");
			const showSecond = hide(secondId);
			const unreadable: Array<{ file: string; error: string }> = [];
			assert.deepEqual(asker.channel.peerPending(sessionId, unreadable), []);
			const hidden = path.join(outboxDir, `${secondId}.json`);
			assert.deepEqual(unreadable, [{ file: hidden, error: `Could not read the pending peer request: ${hidden} (damaged: not JSON)` }]);
			showSecond();
			await answer(secondId, "B");
			clock.tick();
			assert.deepEqual(statuses(), [[firstId, "replied"], [secondId, "replied"]], "so does peerPending");

			const thirdId = ask("Three");
			await answer(thirdId, "C");
			assert.equal(asker.channel.cancelPeer(sessionId, thirdId), "answered");
			clock.tick();
			assert.deepEqual(statuses(), [[firstId, "replied"], [secondId, "replied"], [thirdId, "replied"]], "and cancelPeer of an answered question");
		} finally {
			asker.channel.dispose();
			target.channel.dispose();
		}
	});

	it("gives each reply once when the code asks for its pending requests while it handles one", async () => {
		const dir = tempDir();
		const sender = writeSession(dir);
		const clock = manualTimers();
		const asker = receiver({ timers: clock.timers });
		const target = receiver();
		cleanup.push(resolvePeerChannelDir(asker.sessionId), resolvePeerChannelDir(target.sessionId));
		const firstId = asker.channel.askPeer({ to: target.sessionId, senderFile: sender.file, senderId: asker.sessionId, message: "One", ask: { reason: "need_decision" } });
		const secondId = asker.channel.askPeer({ to: target.sessionId, senderFile: sender.file, senderId: asker.sessionId, message: "Two", ask: { reason: "need_decision" } });
		try {
			target.channel.start();
			await replyTool(target.tools).execute("call", { action: "reply", replyTo: firstId, message: "A" });
			await replyTool(target.tools).execute("call", { action: "reply", replyTo: secondId, message: "B" });
			// A listener that asks for the pending requests as the first reply comes.
			const push = asker.events.push.bind(asker.events);
			let asked = false;
			asker.events.push = (...items: typeof asker.events) => {
				const count = push(...items);
				if (!asked) {
					asked = true;
					asker.channel.peerPending(asker.sessionId);
				}
				return count;
			};
			clock.tick();
			clock.tick();
			assert.deepEqual(peerReplies(asker.events).map((event) => [event.data.requestId, event.data.status, event.data.message]), [[firstId, "replied", "A"], [secondId, "replied", "B"]]);
			assert.deepEqual(asker.channel.peerPending(asker.sessionId), []);
		} finally {
			asker.channel.dispose();
			target.channel.dispose();
		}
	});

	it("gives no event for a question whose outbox entry outlived its cancellation", () => {
		const dir = tempDir();
		const sender = writeSession(dir);
		const clock = manualTimers();
		const asker = receiver({ timers: clock.timers });
		const target = receiver();
		cleanup.push(resolvePeerChannelDir(asker.sessionId), resolvePeerChannelDir(target.sessionId));
		const requestId = asker.channel.askPeer({ to: target.sessionId, senderFile: sender.file, senderId: asker.sessionId, message: "Decide", ask: { reason: "need_decision" } });
		const entryFile = path.join(resolvePeerChannelDir(asker.sessionId), "outbox", `${requestId}.json`);
		const restore = failFs("rmSync", "EIO", (file) => file === entryFile);
		try {
			target.channel.start();
			assert.equal(asker.channel.cancelPeer(asker.sessionId, requestId), "cancelled");
			assert.equal(asker.channel.cancelPeer(asker.sessionId, requestId), "not-found", "a repeated cancellation finds nothing");
			restore();
			assert.equal(fs.existsSync(entryFile), true, "the entry outlived the cancellation");
			target.channel.hasPendingRequests();
			assert.equal(fs.existsSync(path.join(resolvePeerChannelDir(target.sessionId), "replies", `${requestId}.json`)), false, "the receiver removed the marker");
			clock.tick();
			assert.equal(peerReplies(asker.events).length, 0, "a cancelled question has no event");
			removeLeftoverFiles();
			assert.equal(fs.existsSync(entryFile), false);
			assert.deepEqual(asker.channel.peerPending(asker.sessionId), []);
		} finally {
			restore();
			asker.channel.dispose();
			target.channel.dispose();
		}
	});

	it("fails to end a question where the file system has no hard links, naming the path, and keeps it pending", async () => {
		const dir = tempDir();
		const sender = writeSession(dir);
		const clock = manualTimers();
		const asker = receiver({ timers: clock.timers });
		const target = receiver();
		cleanup.push(resolvePeerChannelDir(asker.sessionId), resolvePeerChannelDir(target.sessionId));
		const channelDir = resolvePeerChannelDir(target.sessionId);
		const restore = failFs("linkSync", "EISDIR", (file) => file.startsWith(channelDir));
		try {
			const answeredId = asker.channel.askPeer({ to: target.sessionId, senderFile: sender.file, senderId: asker.sessionId, message: "One", ask: { reason: "need_decision" } });
			const cancelledId = asker.channel.askPeer({ to: target.sessionId, senderFile: sender.file, senderId: asker.sessionId, message: "Two", ask: { reason: "need_decision" } });
			target.channel.start();
			const unsupported = /hard links are not supported by the file system of .*replies.* \(EISDIR\)/;
			await assert.rejects(replyTool(target.tools).execute("call", { action: "reply", replyTo: answeredId, message: "Done" }), unsupported);
			assert.throws(() => asker.channel.cancelPeer(asker.sessionId, cancelledId), unsupported);
			clock.tick();
			assert.deepEqual(peerReplies(asker.events), []);
			assert.deepEqual(asker.channel.peerPending(asker.sessionId).map((entry) => entry.requestId), [answeredId, cancelledId]);
			assert.deepEqual(fs.readdirSync(path.join(channelDir, "replies")), [], "no temporary file stays");
			restore();
			await replyTool(target.tools).execute("call", { action: "reply", replyTo: answeredId, message: "Done" });
			assert.equal(asker.channel.cancelPeer(asker.sessionId, cancelledId), "cancelled");
			clock.tick();
			assert.deepEqual(peerReplies(asker.events).map((event) => [event.data.requestId, event.data.status, event.data.message]), [[answeredId, "replied", "Done"]]);
			await assert.rejects(replyTool(target.tools).execute("call", { action: "reply", replyTo: cancelledId, message: "Late" }), /its sender cancelled it/);
		} finally {
			restore();
			asker.channel.dispose();
			target.channel.dispose();
		}
	});

	it("keeps a shown question while a stat of its file fails, and takes its reply once it can", async () => {
		const dir = tempDir();
		const sender = writeSession(dir);
		const clock = manualTimers();
		const asker = receiver({ timers: clock.timers });
		const target = receiver();
		cleanup.push(resolvePeerChannelDir(asker.sessionId), resolvePeerChannelDir(target.sessionId));
		const requestId = asker.channel.askPeer({ to: target.sessionId, senderFile: sender.file, senderId: asker.sessionId, message: "Decide", ask: { reason: "need_decision" } });
		const requestFile = path.join(resolvePeerChannelDir(target.sessionId), "requests", `${requestId}.json`);
		let restore = () => {};
		try {
			target.channel.start();
			assert.equal(target.channel.pending.has(requestId), true);
			restore = failStat((file) => file === requestFile);
			target.channel.hasPendingRequests();
			assert.equal(target.channel.pending.has(requestId), true, "a failed stat does not drop the question");
			restore();
			await replyTool(target.tools).execute("call", { action: "reply", replyTo: requestId, message: "Done" });
			clock.tick();
			assert.deepEqual(peerReplies(asker.events).map((event) => [event.data.requestId, event.data.status]), [[requestId, "replied"]]);
		} finally {
			restore();
			asker.channel.dispose();
			target.channel.dispose();
		}
	});

	it("delivers a message its receiver died taking, also when the first stat of its file fails", () => {
		const dir = tempDir();
		const sender = writeSession(dir);
		const target = receiver();
		cleanup.push(resolvePeerChannelDir(target.sessionId));
		const requestId = sendPeerRequest({ to: target.sessionId, senderFile: sender.file, message: "again", delivery: { kind: "message" } });
		const requestsDir = path.join(resolvePeerChannelDir(target.sessionId), "requests");
		const taking = path.join(requestsDir, `.taking-${requestId}.json`);
		// As if a runtime took the file and died before the delivery.
		fs.renameSync(path.join(requestsDir, `${requestId}.json`), taking);
		let restore = failStat((file) => file === taking);
		try {
			target.channel.start();
			restore();
			restore = () => {};
			target.channel.hasPendingRequests();
			assert.deepEqual(target.events.filter((event) => event.channel === SUBAGENT_PEER_MESSAGE_EVENT).map((event) => event.data.requestId), [requestId]);
			assert.deepEqual(fs.readdirSync(requestsDir), []);
		} finally {
			restore();
			target.channel.dispose();
		}
	});

	it("follows at start an outbox whose stat fails for now", async () => {
		const dir = tempDir();
		const sender = writeSession(dir);
		const sessionId = `session-${randomUUID()}`;
		const target = receiver();
		cleanup.push(resolvePeerChannelDir(sessionId), resolvePeerChannelDir(target.sessionId));
		const requestId = sendPeerRequest({ to: target.sessionId, senderFile: sender.file, senderId: sessionId, message: "Decide", ask: { reason: "need_decision" } });
		const outboxDir = path.join(resolvePeerChannelDir(sessionId), "outbox");
		const clock = manualTimers();
		const asker = receiver({ sessionId, timers: clock.timers });
		let restore = failStat((file) => file === outboxDir);
		try {
			asker.channel.start();
			restore();
			restore = () => {};
			assert.ok(clock.ticks.length > 0, "start follows the outbox");
			target.channel.start();
			await replyTool(target.tools).execute("call", { action: "reply", replyTo: requestId, message: "Done" });
			clock.tick();
			assert.deepEqual(peerReplies(asker.events).map((event) => [event.data.requestId, event.data.status]), [[requestId, "replied"]]);
		} finally {
			restore();
			asker.channel.dispose();
			target.channel.dispose();
		}
	});

	it("fails a cancellation while the outbox entry cannot be read for now, rather than finding nothing", () => {
		const dir = tempDir();
		const sender = writeSession(dir);
		const clock = manualTimers();
		const asker = receiver({ timers: clock.timers });
		const target = receiver();
		cleanup.push(resolvePeerChannelDir(asker.sessionId), resolvePeerChannelDir(target.sessionId));
		const requestId = asker.channel.askPeer({ to: target.sessionId, senderFile: sender.file, senderId: asker.sessionId, message: "Decide", ask: { reason: "need_decision" } });
		const entryFile = path.join(resolvePeerChannelDir(asker.sessionId), "outbox", `${requestId}.json`);
		let restore = failFs("readFileSync", "EIO", (file) => file === entryFile);
		try {
			assert.throws(() => asker.channel.cancelPeer(asker.sessionId, requestId), (error: Error) => error.message === `Could not read the pending peer request: ${entryFile} (EIO)`);
			restore();
			restore = () => {};
			assert.equal(asker.channel.cancelPeer(asker.sessionId, requestId), "cancelled", "the request was still there to cancel");
		} finally {
			restore();
			asker.channel.dispose();
			target.channel.dispose();
		}
	});

	it("keeps a question with a damaged reply until its expiry, whose event names the file", (t) => {
		const errors = t.mock.method(console, "error", () => {});
		const dir = tempDir();
		const sender = writeSession(dir);
		const clock = manualTimers();
		const asker = receiver({ timers: clock.timers });
		const to = `session-${randomUUID()}`;
		cleanup.push(resolvePeerChannelDir(asker.sessionId), resolvePeerChannelDir(to));
		const requestId = asker.channel.askPeer({ to, senderFile: sender.file, senderId: asker.sessionId, message: "Decide", ask: { reason: "need_decision" } });
		const replyFile = path.join(resolvePeerChannelDir(to), "replies", `${requestId}.json`);
		const entryFile = path.join(resolvePeerChannelDir(asker.sessionId), "outbox", `${requestId}.json`);
		fs.writeFileSync(replyFile, "{");
		try {
			clock.tick();
			clock.tick();
			assert.deepEqual(peerReplies(asker.events), []);
			const damaged = `[pi-subagents] Could not read the peer reply: ${replyFile} (damaged: not JSON)`;
			assert.deepEqual(errors.mock.calls.map((call) => call.arguments[0]), [damaged], "the rounds log it once");
			const restore = failFs("readFileSync", "EIO", (file) => file === replyFile);
			try {
				clock.tick();
			} finally {
				restore();
			}
			clock.tick();
			assert.deepEqual(errors.mock.calls.map((call) => call.arguments[0]), [damaged, `[pi-subagents] Could not read the peer reply: ${replyFile} (EIO)`], "a failure between does not log the damage again");
			assert.deepEqual(asker.channel.peerPending(asker.sessionId).map((entry) => entry.requestId), [requestId]);
			assert.throws(() => asker.channel.cancelPeer(asker.sessionId, requestId), /\(damaged: not JSON\)/);
			const entry = JSON.parse(fs.readFileSync(entryFile, "utf-8")) as Record<string, unknown>;
			fs.writeFileSync(entryFile, JSON.stringify({ ...entry, expiresAt: Date.now() - 1 }));
			clock.tick();
			const [event] = peerReplies(asker.events);
			assert.deepEqual([event?.data.requestId, event?.data.status, event?.data.message], [requestId, "expired", `The request expired; its reply file is damaged: ${replyFile}`]);
			assert.deepEqual([fs.existsSync(entryFile), fs.existsSync(replyFile)], [false, true], "only the damaged file stays");
		} finally {
			asker.channel.dispose();
		}
	});

	it("does not repeat at start the retries and the line of an outbox that keeps failing to be read", async (t) => {
		const errors = t.mock.method(console, "error", () => {});
		const dir = tempDir();
		const sender = writeSession(dir);
		const sessionId = `session-${randomUUID()}`;
		const target = receiver();
		cleanup.push(resolvePeerChannelDir(sessionId), resolvePeerChannelDir(target.sessionId));
		const outboxDir = path.join(resolvePeerChannelDir(sessionId), "outbox");
		const asker = receiver({ sessionId, timers: manualTimers().timers });
		const clock = manualTimers();
		const reloaded = receiver({ sessionId, timers: clock.timers });
		let restore = () => {};
		try {
			const requestId = asker.channel.askPeer({ to: target.sessionId, senderFile: sender.file, senderId: sessionId, message: "Decide", ask: { reason: "need_decision" } });
			let attempts = 0;
			restore = failFs("readdirSync", "EIO", (file) => file === outboxDir && ++attempts > 0);
			asker.channel.dispose();
			reloaded.channel.start();
			clock.tick();
			clock.tick();
			assert.equal(attempts, 7, "the cleanup of the first pass retries, then the start and each tick try once");
			assert.deepEqual(errors.mock.calls.map((call) => call.arguments[0]), [`[pi-subagents] Could not read the directory: ${outboxDir} (EIO)`]);
			restore();
			restore = () => {};
			target.channel.start();
			await replyTool(target.tools).execute("call", { action: "reply", replyTo: requestId, message: "Done" });
			clock.tick();
			assert.deepEqual(peerReplies(reloaded.events).map((event) => [event.data.requestId, event.data.status]), [[requestId, "replied"]]);
		} finally {
			restore();
			asker.channel.dispose();
			reloaded.channel.dispose();
			target.channel.dispose();
		}
	});

	it("tries a removal that keeps failing once a round and logs it once, then removes the file", (t) => {
		const errors = t.mock.method(console, "error", () => {});
		const dir = tempDir();
		const sender = writeSession(dir);
		const asker = receiver({ timers: manualTimers().timers });
		const to = `session-${randomUUID()}`;
		cleanup.push(resolvePeerChannelDir(asker.sessionId), resolvePeerChannelDir(to));
		const requestId = asker.channel.askPeer({ to, senderFile: sender.file, senderId: asker.sessionId, message: "Decide", ask: { reason: "need_decision" } });
		const requestFile = path.join(resolvePeerChannelDir(to), "requests", `${requestId}.json`);
		let attempts = 0;
		const fails = (file: string) => file === requestFile && ++attempts > 0;
		let restore = failFs("rmSync", "EBUSY", fails);
		try {
			assert.equal(asker.channel.cancelPeer(asker.sessionId, requestId), "cancelled", "the cancellation stands");
			assert.equal(attempts, 4, "the cancellation itself retries");
			removeLeftoverFiles();
			removeLeftoverFiles();
			assert.equal(attempts, 6, "a later round tries once");
			restore();
			restore = failFs("rmSync", "EACCES", fails);
			removeLeftoverFiles();
			assert.equal(attempts, 10, "another code is a new failure with its own retries");
			assert.deepEqual(errors.mock.calls.map((call) => call.arguments[0]), ["EBUSY", "EACCES"].map((code) => `[pi-subagents] Could not remove the file: ${requestFile} (${code})`));
			restore();
			restore = () => {};
			removeLeftoverFiles();
			assert.equal(fs.existsSync(requestFile), false);
		} finally {
			restore();
			asker.channel.dispose();
		}
	});

	it("delivers a message its receiver died taking once the sender file can be read again", () => {
		const dir = tempDir();
		const sender = writeSession(dir);
		const target = receiver();
		cleanup.push(resolvePeerChannelDir(target.sessionId));
		const requestId = sendPeerRequest({ to: target.sessionId, senderFile: sender.file, message: "again", delivery: { kind: "message" } });
		const requestsDir = path.join(resolvePeerChannelDir(target.sessionId), "requests");
		const taking = path.join(requestsDir, `.taking-${requestId}.json`);
		// As if a runtime took the file and died before the delivery.
		fs.renameSync(path.join(requestsDir, `${requestId}.json`), taking);
		const delivered = () => target.events.filter((event) => event.channel === SUBAGENT_PEER_MESSAGE_EVENT).map((event) => event.data.requestId);
		let restore = failFs("openSync", "EIO", (file) => file === sender.file);
		try {
			target.channel.start();
			assert.deepEqual(delivered(), []);
			assert.equal(fs.existsSync(taking), true, "a sender file that cannot be read for now keeps the message");
			restore();
			restore = () => {};
			target.channel.hasPendingRequests();
			assert.deepEqual(delivered(), [requestId]);
			assert.deepEqual(fs.readdirSync(requestsDir), []);
		} finally {
			restore();
			target.channel.dispose();
		}
	});

	it("keeps a question whose sender file cannot be opened for now, rather than refusing it", () => {
		const dir = tempDir();
		const sender = writeSession(dir);
		const clock = manualTimers();
		const asker = receiver({ timers: clock.timers });
		const target = receiver();
		cleanup.push(resolvePeerChannelDir(asker.sessionId), resolvePeerChannelDir(target.sessionId));
		const requestId = asker.channel.askPeer({ to: target.sessionId, senderFile: sender.file, senderId: asker.sessionId, message: "Decide", ask: { reason: "need_decision" } });
		let restore = failFs("openSync", "EMFILE", (file) => file === sender.file);
		try {
			target.channel.start();
			assert.equal(target.channel.pending.has(requestId), false);
			clock.tick();
			assert.deepEqual(peerReplies(asker.events), [], "the question is not refused");
			restore();
			restore = () => {};
			target.channel.hasPendingRequests();
			assert.equal(target.channel.pending.has(requestId), true);
		} finally {
			restore();
			asker.channel.dispose();
			target.channel.dispose();
		}
	});

	for (const name of ["readSync", "fstatSync"] as const) {
		it(`keeps a question whose opened sender file fails ${name} for now, rather than refusing it`, () => {
			const dir = tempDir();
			const sender = writeSession(dir);
			const clock = manualTimers();
			const asker = receiver({ timers: clock.timers });
			const target = receiver();
			cleanup.push(resolvePeerChannelDir(asker.sessionId), resolvePeerChannelDir(target.sessionId));
			const requestId = asker.channel.askPeer({ to: target.sessionId, senderFile: sender.file, senderId: asker.sessionId, message: "Decide", ask: { reason: "need_decision" } });
			let restore = failOpened(name, "EIO", sender.file);
			try {
				target.channel.start();
				assert.equal(target.channel.pending.has(requestId), false, name);
				clock.tick();
				assert.deepEqual(peerReplies(asker.events), [], `the question is not refused when ${name} fails`);
				restore();
				restore = () => {};
				target.channel.hasPendingRequests();
				assert.equal(target.channel.pending.has(requestId), true, name);
			} finally {
				restore();
				asker.channel.dispose();
				target.channel.dispose();
			}
		});
	}

	it("shares failures, damage, leftovers and their timer with a second copy of the module", async (t) => {
		forgetFileMemory();
		const specifier = new URL("../../src/shared/durable-files.ts?copy", import.meta.url).href;
		const copy = await import(specifier) as typeof import("../../src/shared/durable-files.ts");
		const errors = t.mock.method(console, "error", () => {});
		const intervals = t.mock.method(globalThis, "setInterval");
		const dir = tempDir();
		const [left, other, broken] = ["left.json", "other.json", "broken.json"].map((name) => path.join(dir, name)) as [string, string, string];
		fs.writeFileSync(left, "{}");
		fs.writeFileSync(other, "{}");
		let restore = failFs("rmSync", "EBUSY", (file) => file === left || file === other);
		try {
			removeFileEventually(left);
			reportDamagedFile("read the file", broken, "not JSON");
			assert.equal(copy.isLeftoverFile(left), true);
			copy.removeLeftoverFiles();
			copy.reportDamagedFile("read the file", broken, "not JSON");
			copy.removeFileEventually(other);
			assert.equal(intervals.mock.callCount(), 1, "one timer for the process");
			assert.deepEqual(errors.mock.calls.map((call) => call.arguments[0]), [
				`[pi-subagents] Could not remove the file: ${left} (EBUSY)`,
				`[pi-subagents] Could not read the file: ${broken} (damaged: not JSON)`,
				`[pi-subagents] Could not remove the file: ${other} (EBUSY)`,
			]);
			restore();
			restore = () => {};
			copy.removeLeftoverFiles();
			assert.deepEqual(fs.readdirSync(dir), []);
		} finally {
			restore();
		}
	});

	it("does not take again an answered question or a delivered message whose file cannot go", async () => {
		const dir = tempDir();
		const sender = writeSession(dir);
		const clock = manualTimers();
		const asker = receiver({ timers: clock.timers });
		const target = receiver();
		cleanup.push(resolvePeerChannelDir(asker.sessionId), resolvePeerChannelDir(target.sessionId));
		const requestsDir = path.join(resolvePeerChannelDir(target.sessionId), "requests");
		const requestId = asker.channel.askPeer({ to: target.sessionId, senderFile: sender.file, senderId: asker.sessionId, message: "Decide", ask: { reason: "need_decision" } });
		sendPeerRequest({ to: target.sessionId, senderFile: sender.file, message: "once", delivery: { kind: "message" } });
		const restore = failFs("rmSync", "EBUSY", (file) => file.startsWith(`${requestsDir}${path.sep}`));
		let next: ReturnType<typeof receiver> | undefined;
		try {
			target.channel.start();
			await replyTool(target.tools).execute("call", { action: "reply", replyTo: requestId, message: "Done" });
			clock.tick();
			assert.equal(peerReplies(asker.events).length, 1, "the sender took the reply and removed its file");
			target.channel.dispose();
			next = receiver({ sessionId: target.sessionId });
			next.channel.start();
			assert.deepEqual([next.sent.length, next.events.length, next.channel.pending.size], [0, 0, 0]);
		} finally {
			restore();
			removeLeftoverFiles();
			asker.channel.dispose();
			(next ?? target).channel.dispose();
		}
	});

	it("keeps the reply while the outbox entry stays, so a restarted process repeats the same event", async () => {
		const dir = tempDir();
		const sender = writeSession(dir);
		const clock = manualTimers();
		const asker = receiver({ timers: clock.timers });
		const target = receiver();
		cleanup.push(resolvePeerChannelDir(asker.sessionId), resolvePeerChannelDir(target.sessionId));
		const requestId = asker.channel.askPeer({ to: target.sessionId, senderFile: sender.file, senderId: asker.sessionId, message: "Decide", ask: { reason: "need_decision" } });
		const entryFile = path.join(resolvePeerChannelDir(asker.sessionId), "outbox", `${requestId}.json`);
		const replyFile = path.join(resolvePeerChannelDir(target.sessionId), "replies", `${requestId}.json`);
		const restore = failFs("rmSync", "EBUSY", (file) => file === entryFile);
		const again = manualTimers();
		let restarted: ReturnType<typeof receiver> | undefined;
		try {
			target.channel.start();
			await replyTool(target.tools).execute("call", { action: "reply", replyTo: requestId, message: "Done" });
			clock.tick();
			assert.equal(fs.existsSync(replyFile), true, "the reply stays while the entry does");
			asker.channel.dispose();
			forgetFileMemory();
			restore();
			restarted = receiver({ sessionId: asker.sessionId, timers: again.timers });
			restarted.channel.start();
			again.tick();
			const outcome = (events: typeof asker.events) => peerReplies(events).map((event) => [event.data.status, event.data.message]);
			assert.deepEqual(outcome(restarted.events), outcome(asker.events));
			assert.deepEqual(outcome(restarted.events), [["replied", "Done"]]);
			assert.deepEqual([fs.existsSync(entryFile), fs.existsSync(replyFile)], [false, false]);
		} finally {
			restore();
			target.channel.dispose();
			(restarted ?? asker).channel.dispose();
		}
	});

	it("removes a request under a marker and then the marker without polls", () => {
		const dir = tempDir();
		const sender = writeSession(dir);
		const asker = receiver({ timers: manualTimers().timers });
		const target = receiver();
		cleanup.push(resolvePeerChannelDir(asker.sessionId), resolvePeerChannelDir(target.sessionId));
		const channelDir = resolvePeerChannelDir(target.sessionId);
		const requestId = asker.channel.askPeer({ to: target.sessionId, senderFile: sender.file, senderId: asker.sessionId, message: "Decide", ask: { reason: "need_decision" } });
		const requestFile = path.join(channelDir, "requests", `${requestId}.json`);
		const markerFile = path.join(channelDir, "replies", `${requestId}.json`);
		let restore = failFs("rmSync", "EACCES", (file) => file === requestFile);
		try {
			assert.equal(asker.channel.cancelPeer(asker.sessionId, requestId), "cancelled");
			// The receiver is another process.
			forgetFileMemory();
			target.channel.start();
			target.channel.dispose();
			removeLeftoverFiles();
			assert.deepEqual([fs.existsSync(requestFile), fs.existsSync(markerFile)], [true, true]);
			restore();
			restore = () => {};
			removeLeftoverFiles();
			assert.deepEqual([fs.existsSync(requestFile), fs.existsSync(markerFile)], [false, false]);
		} finally {
			restore();
			asker.channel.dispose();
			target.channel.dispose();
		}
	});

	it("creates the channel of a peer again when cleanup removes it meanwhile", (t) => {
		const errors = t.mock.method(console, "error", () => {});
		const dir = tempDir();
		const sender = writeSession(dir);
		const to = `session-${randomUUID()}`;
		const channelDir = resolvePeerChannelDir(to);
		cleanup.push(channelDir);
		let failed = false;
		const restore = failFs("mkdirSync", "ENOENT", (file) => file === path.join(channelDir, "replies") && !failed && (failed = true));
		try {
			const requestId = sendPeerRequest({ to, senderFile: sender.file, message: "Hello", delivery: { kind: "message" } });
			assert.equal(failed, true);
			assert.deepEqual(fs.readdirSync(path.join(channelDir, "requests")), [`${requestId}.json`]);
			assert.equal(fs.existsSync(path.join(channelDir, "replies")), true);
			assert.equal(errors.mock.callCount(), 0);
		} finally {
			restore();
		}
	});

	it("retries and logs once in one peerPending an outbox or an entry that cannot be read", (t) => {
		const errors = t.mock.method(console, "error", () => {});
		const dir = tempDir();
		const sender = writeSession(dir);
		const asker = receiver({ timers: manualTimers().timers });
		const to = `session-${randomUUID()}`;
		cleanup.push(resolvePeerChannelDir(asker.sessionId), resolvePeerChannelDir(to));
		const requestId = asker.channel.askPeer({ to, senderFile: sender.file, senderId: asker.sessionId, message: "Decide", ask: { reason: "need_decision" } });
		const outboxDir = path.join(resolvePeerChannelDir(asker.sessionId), "outbox");
		const entryFile = path.join(outboxDir, `${requestId}.json`);
		const lines = () => errors.mock.calls.map((call) => call.arguments[0]);
		let attempts = 0;
		let restore = failFs("readdirSync", "EIO", (file) => file === outboxDir && ++attempts > 0);
		try {
			assert.throws(() => asker.channel.peerPending(asker.sessionId), /Could not read the directory/);
			assert.equal(attempts, 5, "one round of retries, then one attempt");
			assert.deepEqual(lines(), [`[pi-subagents] Could not read the directory: ${outboxDir} (EIO)`]);
			restore();
			errors.mock.resetCalls();
			attempts = 0;
			restore = failFs("readFileSync", "EIO", (file) => file === entryFile && ++attempts > 0);
			const unreadable: Array<{ file: string; error: string }> = [];
			assert.deepEqual(asker.channel.peerPending(asker.sessionId, unreadable), []);
			assert.deepEqual(unreadable.map((item) => item.file), [entryFile]);
			assert.equal(attempts, 5);
			assert.deepEqual(lines(), [`[pi-subagents] Could not read the pending peer request: ${entryFile} (EIO)`]);
		} finally {
			restore();
			asker.channel.dispose();
		}
	});

	it("names once the file of a sender with a wrong header, whose messages it drops", (t) => {
		const errors = t.mock.method(console, "error", () => {});
		const dir = tempDir();
		const sender = writeSession(dir, { header: "not json" });
		const target = receiver();
		cleanup.push(resolvePeerChannelDir(target.sessionId));
		const send = () => sendPeerRequest({ to: target.sessionId, senderFile: sender.file, message: "Hello", delivery: { kind: "message" } });
		try {
			send();
			target.channel.start();
			send();
			target.channel.hasPendingRequests();
			assert.equal(target.events.length, 0);
			assert.deepEqual(fs.readdirSync(path.join(resolvePeerChannelDir(target.sessionId), "requests")), []);
			const lines = () => errors.mock.calls.map((call) => call.arguments[0]);
			const line = `[pi-subagents] Could not read the session file header: ${sender.file} (damaged: does not start with a session header)`;
			assert.deepEqual(lines(), [line]);
			const broken = fs.readFileSync(sender.file);
			fs.copyFileSync(writeSession(dir).file, sender.file);
			send();
			target.channel.hasPendingRequests();
			assert.equal(target.events.length, 1);
			assert.deepEqual(lines(), [line]);
			fs.writeFileSync(sender.file, broken);
			send();
			target.channel.hasPendingRequests();
			assert.equal(target.events.length, 1);
			assert.deepEqual(fs.readdirSync(path.join(resolvePeerChannelDir(target.sessionId), "requests")), []);
			assert.deepEqual(lines(), [line, line]);
		} finally {
			target.channel.dispose();
		}
	});
});
