import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, it } from "node:test";
import { createNativeSupervisorChannel, ensureSupervisorChannelDir, resolvePeerChannelDir, sendPeerRequest } from "../../src/intercom/native-supervisor-channel.ts";
import { ensureSessionFileWritten, MAX_PEER_PARENT_LINKS, peerSenderLines, verifyPeerSender, type PeerSender } from "../../src/intercom/peer-sender.ts";
import { PEER_NOTE_ENTRY_TYPE, PEER_REQUEST_MESSAGE_TYPE, SUPERVISOR_REPLY_ENTRY_TYPE } from "../../src/intercom/supervisor-ui.ts";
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

function receiver(input: { sessionFile?: string; appendFails?: boolean; noContext?: boolean; timers?: Pick<typeof globalThis, "setInterval" | "clearInterval" | "setImmediate" | "clearImmediate"> } = {}) {
	const sessionId = `session-${randomUUID()}`;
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
		const requestId = asker.channel.askPeer({ to: target.sessionId, senderFile: sender.file, message: "Pick one", ask: { reason: "interview_request", interview } });
		const refusedId = asker.channel.askPeer({ to: target.sessionId, senderFile: path.join(dir, "gone.jsonl"), message: "Decide", ask: { reason: "need_decision" } });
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
