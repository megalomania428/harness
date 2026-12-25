import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, it } from "node:test";
import { createNativeSupervisorChannel, ensureSupervisorChannelDir, resolvePeerChannelDir } from "../../src/intercom/native-supervisor-channel.ts";
import { MAX_PEER_PARENT_LINKS, peerSenderLines, verifyPeerSender, type PeerSender } from "../../src/intercom/peer-sender.ts";
import { PEER_REQUEST_MESSAGE_TYPE, SUPERVISOR_REPLY_ENTRY_TYPE } from "../../src/intercom/supervisor-ui.ts";
import { SUBAGENT_PEER_REQUEST_EVENT, type SubagentState } from "../../src/shared/types.ts";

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

function receiver() {
	const sessionId = `session-${randomUUID()}`;
	const sent: Array<{ message: { customType?: string; content?: string; details?: Record<string, unknown> }; options?: { triggerTurn?: boolean } }> = [];
	const events: Array<{ channel: string; data: Record<string, unknown> }> = [];
	const entries: Array<{ customType: string; data: Record<string, unknown> }> = [];
	const tools: Tool[] = [];
	const ctx = { cwd: process.cwd(), hasUI: false, sessionManager: { getSessionId: () => sessionId, getSessionFile: () => null, getEntries: () => [] } };
	const pi = {
		getAllTools: () => tools,
		registerTool: (tool: Tool) => { tools.push(tool); },
		sendMessage: (message: typeof sent[number]["message"], options?: { triggerTurn?: boolean }) => { sent.push({ message, options }); },
		appendEntry: (customType: string, data: Record<string, unknown>) => { entries.push({ customType, data }); },
		events: {
			emit: (channel: string, data: Record<string, unknown>) => { events.push({ channel, data }); },
			on: () => () => {},
		},
	};
	const channel = createNativeSupervisorChannel(pi as never, makeState(sessionId, ctx), { platform: "darwin" });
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
			assert.deepEqual(card.options, { triggerTurn: true });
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
			const reply = JSON.parse(fs.readFileSync(waiting.replyFile, "utf-8")) as { message?: string };
			assert.match(reply.message ?? "", /^Request refused: the sender session could not be verified: the sender session file does not exist/);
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
