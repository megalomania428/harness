/**
 * End to end against an isolated instance of the installed, unmodified pi-web,
 * driven through its web process (`/api`) the way the browser drives it: a
 * parent session delegates through the `subagent` tool, the child becomes a
 * PI WEB session listed under the parent with one writer, two children of a
 * waiting `runs.all` workflow run at the same time, `/run` launches from
 * the chat, the browser lists the package's commands and `/subagents-web`
 * diagnoses, steers, follows up, aborts, reconnects and reports without a
 * model turn, an abort from the chat of the orchestrator's running child reaches
 * the orchestrator as the result of its run and the orchestrator continues that
 * idle child with a new turn, Stop in the orchestrator's chat aborts the child
 * it waits for and leaves the child usable, the completion of a child whose
 * result reached a waiting call is recorded in the parent without a new turn,
 * a browser that reconnects to a running child sees the same run
 * continue, a reopened child runs a browser prompt under the agent contract,
 * and a terminal stop locks the child. Asynchronous launches, the default,
 * return before the child ends, list it under the parent at once, wake the
 * parent with a notice that names the child and carries its report, are
 * joined with `yield_to_subsessions` and survive a compaction of the child.
 *
 * Opt-in: PI_SUBAGENTS_PI_WEB_ROOT=<installed @raven428/pi-web package dir>.
 * PI_SUBAGENTS_E2E_PACKAGE=<installed pi-subagents package dir> runs the built
 * package instead of this source tree, and PI_SUBAGENTS_E2E_EXTENSIONS=<paths,...>
 * adds extension files to the profile.
 * Both processes get a fully explicit environment; nothing of the hosting PI
 * WEB instance or the user's profile is inherited.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { it } from "node:test";

const PI_WEB_ROOT = process.env.PI_SUBAGENTS_PI_WEB_ROOT;

interface Api {
	request(method: string, route: string, body?: unknown): Promise<{ status: number; body: unknown }>;
}

function api(port: number): Api {
	return {
		request: (method, route, body) => new Promise((resolve, reject) => {
			const payload = body === undefined ? undefined : JSON.stringify(body);
			const req = http.request({ host: "127.0.0.1", port, method, path: route, headers: payload === undefined ? {} : { "content-type": "application/json" } }, (res) => {
				const chunks: Buffer[] = [];
				res.on("data", (chunk: Buffer) => chunks.push(chunk));
				res.on("end", () => {
					const text = Buffer.concat(chunks).toString("utf8");
					let parsed: unknown = text;
					try { parsed = text ? JSON.parse(text) : undefined; } catch { /* keep text */ }
					resolve({ status: res.statusCode ?? 0, body: parsed });
				});
			});
			req.setTimeout(30000, () => req.destroy(new Error(`${method} ${route} timed out`)));
			req.on("error", reject);
			if (payload !== undefined) req.write(payload);
			req.end();
		}),
	};
}

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = net.createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address() as net.AddressInfo;
			server.close(() => resolve(port));
		});
	});
}

async function waitFor<T>(what: string, probe: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs = 60000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await probe();
		if (value !== undefined && value !== false) return value;
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 200));
	}
}

interface AuditLine {
	model: string;
	event?: string;
	hold?: string;
	lastUser?: string;
	systemPrompt: string;
	tools?: string[];
	content?: unknown;
}

interface EventSocket {
	frames: Array<{ type?: string; eventType?: string; seq?: number; session?: { id?: string; parentSessionPath?: string } }>;
	close(): Promise<void>;
}

/** A browser-like subscription to the session's event stream through the web process. */
async function subscribe(port: number, sessionId: string): Promise<EventSocket> {
	return subscribePath(port, `/api/sessions/${sessionId}/events`);
}

async function subscribePath(port: number, route: string): Promise<EventSocket> {
	const socket = new WebSocket(`ws://127.0.0.1:${port}${route}`);
	const frames: EventSocket["frames"] = [];
	socket.binaryType = "arraybuffer";
	socket.addEventListener("message", (event) => {
		const text = event.data instanceof ArrayBuffer
			? Buffer.from(event.data).toString("utf8") : String(event.data);
		try { frames.push(JSON.parse(text)); } catch { /* not a JSON frame */ }
	});
	await new Promise<void>((resolve, reject) => {
		socket.addEventListener("open", () => resolve(), { once: true });
		socket.addEventListener("error", () => reject(new Error(`WebSocket to ${sessionId} failed`)), { once: true });
	});
	return {
		frames,
		close: () => new Promise((resolve) => {
			socket.addEventListener("close", () => resolve(), { once: true });
			socket.close();
		}),
	};
}

interface ListedSession {
	id: string;
	path: string;
	parentSessionPath?: string;
	name?: string;
}

it("hosts subagent children as PI WEB sessions of an unmodified pi-web", {
	skip: !PI_WEB_ROOT && "Requires PI_SUBAGENTS_PI_WEB_ROOT (installed @raven428/pi-web package directory)",
	timeout: 300000,
}, async () => {
	const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-web-e2e-"));
	const home = path.join(root, "home");
	const agentDir = path.join(root, "agent");
	const dataDir = path.join(root, "data");
	const sessionDir = path.join(root, "sessions");
	const work = path.join(root, "work");
	const socketPath = path.join(dataDir, "sessiond.sock");
	const audit = path.join(root, "audit.jsonl");
	const ledgerDir = path.join(agentDir, "pi-subagents", "web-children");
	for (const dir of [home, agentDir, dataDir, sessionDir, work, path.join(agentDir, "agents")]) fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(work, "fixture.txt"), "fixture content");
	fs.writeFileSync(path.join(root, "web-config.json"), "{}\n");
	fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({
		defaultProvider: "web-fixture",
		defaultModel: "parent",
		compaction: { enabled: true, keepRecentTokens: 1 },
		retry: { enabled: false },
		...(process.env.PI_SUBAGENTS_E2E_PACKAGE ? { packages: [process.env.PI_SUBAGENTS_E2E_PACKAGE] } : {}),
		extensions: [
			...(process.env.PI_SUBAGENTS_E2E_PACKAGE ? [] : [path.join(repoRoot, "index.ts")]),
			path.join(repoRoot, "test", "fixtures", "web-hosting-provider.ts"),
			path.join(repoRoot, "test", "fixtures", "web-compact-continuation.ts"),
			...(process.env.PI_SUBAGENTS_E2E_EXTENSIONS?.split(",").filter(Boolean) ?? []),
		],
	}));
	// PI WEB accepts a tracked child only in a registered project.
	fs.writeFileSync(path.join(dataDir, "projects.json"), JSON.stringify({ projects: [{ id: randomUUID(), name: "work", path: fs.realpathSync(work), createdAt: new Date().toISOString() }] }));
	fs.writeFileSync(path.join(agentDir, "agents", "web-open.md"), [
		"---", "name: web-open", "description: PI WEB hosting fixture worker without a tool list", "model: web-fixture/worker",
		"inheritGlobalContext: false", "inheritProjectContext: false", "inheritSkills: false", "---",
		"You are the open web worker. Answer with the fixture marker.",
	].join("\n"));
	fs.writeFileSync(path.join(agentDir, "agents", "web-worker.md"), [
		"---", "name: web-worker", "description: PI WEB hosting fixture worker", "model: web-fixture/worker", "tools: read",
		"inheritGlobalContext: false", "inheritProjectContext: false", "inheritSkills: false", "---",
		"You are the web worker. Answer with the fixture marker.",
	].join("\n"));
	// Without this the daemon auto-installs the shipped Relays package into the profile at startup.
	fs.writeFileSync(path.join(dataDir, "pi-package-dismissals.json"), JSON.stringify({ dismissals: [{ profileDir: agentDir, packageId: "@jmfederico/pi-relay", dismissedAt: new Date().toISOString() }] }));
	const port = await freePort();
	const env: NodeJS.ProcessEnv = {
		PATH: process.env.PATH,
		HOME: home,
		USERPROFILE: home,
		XDG_CONFIG_HOME: path.join(root, "config"),
		XDG_CACHE_HOME: path.join(root, "cache"),
		TMPDIR: os.tmpdir(),
		PI_WEB_CONFIG: path.join(root, "web-config.json"),
		PI_WEB_DATA_DIR: dataDir,
		PI_WEB_PROJECTS_FILE: path.join(dataDir, "projects.json"),
		PI_WEB_SESSIOND_SOCKET: socketPath,
		PI_WEB_HOST: "127.0.0.1",
		PI_WEB_PORT: String(port),
		PI_CODING_AGENT_DIR: agentDir,
		PI_CODING_AGENT_SESSION_DIR: sessionDir,
		PI_OFFLINE: "1",
		PI_TELEMETRY: "0",
		PI_SUBAGENTS_WEB_AUDIT: audit,
	};
	const log = fs.openSync(path.join(root, "pi-web.log"), "a");
	const processes: ChildProcess[] = [];
	const web = api(port);
	const auditLines = (): AuditLine[] => fs.existsSync(audit) ? fs.readFileSync(audit, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as AuditLine) : [];
	const answers = (model: string) => auditLines().filter((line) => line.model === model && line.event === undefined);
	const holds = () => auditLines().filter((line) => line.event === "hold");
	const release = (hold: string) => fs.writeFileSync(`${audit}.release-${hold}`, "");
	const ledgerOf = (id: string) => JSON.parse(fs.readFileSync(path.join(ledgerDir, `${id}.json`), "utf8")) as { state: string; mode?: string; agent: string; runId: string; terminated?: unknown; lastTurn?: { outcome: string } };
	const sessions = async (): Promise<ListedSession[]> => (await web.request("GET", `/api/sessions?cwd=${encodeURIComponent(work)}`)).body as ListedSession[];
	const statusOf = async (id: string) => (await web.request("GET", `/api/sessions/${id}/status?cwd=${encodeURIComponent(work)}`)).body as { isStreaming?: boolean };
	try {
		const daemon = spawn(process.execPath, [path.join(PI_WEB_ROOT!, "dist", "server", "sessiond.js")], { cwd: work, env, stdio: ["ignore", log, log] });
		processes.push(daemon);
		const server = spawn(process.execPath, [path.join(PI_WEB_ROOT!, "dist", "server", "index.js")], { cwd: work, env, stdio: ["ignore", log, log] });
		processes.push(server);
		await waitFor("the isolated web process and session daemon", async () => {
			for (const child of processes) {
				if (child.exitCode !== null) throw new Error(`pi-web exited: ${fs.readFileSync(path.join(root, "pi-web.log"), "utf8").slice(-4000)}`);
			}
			try { return (await web.request("GET", "/api/sessiond/health")).status === 200 || undefined; } catch { return undefined; }
		}, 30000);

		const parentId = randomUUID();
		const parentTimestamp = new Date().toISOString();
		const parentFile = path.join(sessionDir, `${parentTimestamp.replace(/[:.]/g, "-")}_${parentId}.jsonl`);
		fs.writeFileSync(parentFile, `${JSON.stringify({ type: "session", version: 3, id: parentId, timestamp: parentTimestamp, cwd: work })}\n`);
		const prompt = (id: string, text: string) => web.request("POST", `/api/sessions/${id}/prompt`, { cwd: work, text });
		const slash = async (text: string) => {
			const response = await web.request("POST", `/api/sessions/${parentId}/commands/run`, { cwd: work, text });
			assert.ok(response.status >= 200 && response.status < 300, JSON.stringify(response.body));
		};
		const parentText = () => fs.readFileSync(parentFile, "utf8");
		const parentEntries = () => parentText().trim().split("\n").map((line) => JSON.parse(line) as { type: string; customType?: string; content?: string; details?: { sessionId?: string } });
		const completionsOf = (id: string) => parentEntries().filter((entry) => entry.customType === "subsession.completion" && entry.details?.sessionId === id);
		const childrenOfParent = async () => (await sessions()).filter((session) => session.parentSessionPath === parentFile);

		// Launch through the subagent tool: the child is a PI WEB session under the parent.
		assert.equal((await prompt(parentId, "Delegate the fixture task")).status, 200);
		const parentDone = await waitFor("the parent to finish", () => answers("parent").find((line) => JSON.stringify(line.content).includes("PARENT_DONE")));
		assert.ok(JSON.stringify(parentDone.content).includes("WORKER_DONE"), JSON.stringify(parentDone.content));
		const worker = answers("worker")[0]!;
		assert.deepEqual(worker.tools, ["contact_supervisor", "read"]);
		assert.ok(worker.systemPrompt.includes("You are the web worker."));
		assert.ok(worker.systemPrompt.includes("<pi_web_session_environment>"), "PI WEB's environment facts stay after the agent prompt");
		const [first] = await childrenOfParent();
		assert.ok(first, `child listed under the parent: ${JSON.stringify(await sessions())}`);
		assert.match(first.name ?? "", /web-worker/);
		assert.equal(ledgerOf(first.id).mode, "async", "every child is a tracked child");
		// The call that waited got the result; PI WEB records the end of the child's work period in the parent without a new turn.
		const parentTurnsAfterFirst = answers("parent").length;
		const firstCompletion = await waitFor("the completion of the waiting child in the parent", () => completionsOf(first.id)[0], 30000);
		assert.equal(firstCompletion.content, `Subsession ${first.id} (${ledgerOf(first.id).agent}, pi-subagents run ${ledgerOf(first.id).runId}) stopped working (idle). Its result was returned to the call that awaited it; if that result was lost, read it with check_subsession.`);
		await new Promise((resolve) => setTimeout(resolve, 1500));
		assert.equal(answers("parent").length, parentTurnsAfterFirst, "the parent got no new turn from the completion of a waiting child");
		assert.equal(ledgerOf(first.id).state, "settled");
		assert.equal(ledgerOf(first.id).lastTurn?.outcome, "completed");
		// One writer: PI WEB wrote the child file, which holds exactly one header and one entry chain.
		const entries = fs.readFileSync(first.path, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { type: string; id: string; parentId?: string | null });
		assert.equal(entries.filter((entry) => entry.type === "session").length, 1);
		const ids = new Set<string>();
		for (const entry of entries.slice(1)) {
			assert.ok(!ids.has(entry.id), "entry ids are unique");
			assert.ok(entry.parentId === null || ids.has(entry.parentId!), "every entry continues the chain");
			ids.add(entry.id);
		}

		// The browser lists the package's commands, and doctor answers without a model turn.
		const commands = (await web.request("GET", `/api/sessions/${parentId}/commands?cwd=${encodeURIComponent(work)}`)).body as Array<{ name: string; description?: string; source: string }>;
		for (const name of ["subagents-web", "run", "subagents", "subagents-fleet", "subagents-stop"]) {
			const command = commands.find((entry) => entry.name === name);
			assert.ok(command && command.source === "extension" && command.description, `${name} is listed: ${JSON.stringify(commands.map((entry) => entry.name))}`);
		}
		const callsBeforeDoctor = auditLines().length;
		await slash("/subagents-web doctor");
		await waitFor("the doctor report in the parent session", () => parentText().includes("Pi 0.85.1: supported") || undefined, 30000);
		assert.equal(auditLines().length, callsBeforeDoctor, "doctor does not wake the parent model");

		// Two children of a foreground runs.all workflow run at the same time.
		assert.equal((await prompt(parentId, "PARALLEL delegate")).status, 200);
		await waitFor("both parallel children to hold at the same time", () => {
			const held = new Set(holds().map((line) => line.hold));
			return (held.has("a") && held.has("b")) || undefined;
		}, 90000);
		release("a");
		release("b");
		await waitFor("the parent to report the workflow", () => answers("parent").filter((line) => JSON.stringify(line.content).includes("PARENT_DONE")).length >= 2 || undefined, 90000);
		const parallelChildren = (await childrenOfParent()).filter((session) => session.id !== first.id);
		assert.equal(parallelChildren.length, 2, JSON.stringify(parallelChildren));
		for (const child of parallelChildren) assert.equal(ledgerOf(child.id).lastTurn?.outcome, "completed");
		for (const line of holds()) assert.ok(line.systemPrompt.includes("You are the web worker."));

		// The browser aborts the orchestrator's running child from the child's own
		// chat: the orchestrator gets the aborted run as its tool result and goes on.
		assert.equal((await prompt(parentId, "HOLDTASK delegate")).status, 200);
		await waitFor("the orchestrated child to hold", () => holds().some((line) => line.hold === "o") || undefined, 90000);
		const orchestrated = await waitFor("the orchestrated child under the parent", async () => (await childrenOfParent()).find((session) => session.id !== first.id && !parallelChildren.some((child) => child.id === session.id)));
		assert.equal((await web.request("POST", `/api/sessions/${orchestrated.id}/abort`, { cwd: work })).status, 200);
		const afterAbort = await waitFor("the parent to finish after the abort", () => answers("parent").filter((line) => JSON.stringify(line.content).includes("PARENT_DONE"))[2], 90000);
		assert.ok(!JSON.stringify(afterAbort.content).includes("WORKER_DONE"), JSON.stringify(afterAbort.content));
		assert.equal(ledgerOf(orchestrated.id).lastTurn?.outcome, "aborted");
		assert.equal(holds().filter((line) => line.hold === "o").length, 1, "the aborted child was not started again");
		// The orchestrator continues the aborted, idle child with a new turn in its own session; like every child it
		// works on its own and its completion notice wakes the parent.
		const noticesOf = () => answers("parent").filter((line) => JSON.stringify(line.content).includes("PARENT_NOTIFIED"));
		// A turn that starts within a second of the earlier one would join its work period, and its claim.
		await waitFor("the end of the work period of the aborted child", () => completionsOf(orchestrated.id)[0], 30000);
		assert.equal((await prompt(parentId, `CONTINUE#${orchestrated.id}`)).status, 200);
		const continuedDone = await waitFor("the parent to report the continuation", () => answers("parent").filter((line) => JSON.stringify(line.content).includes("PARENT_DONE"))[3], 90000);
		assert.match(JSON.stringify(continuedDone.content), /Started a new turn of asynchronous PI WEB child/);
		const continuedTurn = await waitFor("the continued turn of the child", () => answers("worker").find((line) => line.lastUser?.includes("CONTINUED turn")), 90000);
		assert.ok(continuedTurn.systemPrompt.includes("You are the web worker."), "the continuation runs under the agent contract");
		assert.deepEqual(continuedTurn.tools, ["contact_supervisor", "read"]);
		await waitFor("the completion notice of the continued child to wake the parent", () => noticesOf()[0], 90000);
		assert.match(JSON.stringify(noticesOf()[0]!.content), /WORKER_DONE for CONTINUED turn/);
		assert.equal(ledgerOf(orchestrated.id).lastTurn?.outcome, "completed");
		assert.equal((await childrenOfParent()).filter((session) => session.id === orchestrated.id).length, 1, "no new child session");
		// Aborting the orchestrator's own turn interrupts its running foreground child.
		const parentCallsBeforeHold = answers("parent").length;
		assert.equal((await prompt(parentId, "HOLDPARENT delegate")).status, 200);
		await waitFor("the child of the held orchestrator turn to hold", () => holds().some((line) => line.hold === "p") || undefined, 90000);
		const interrupted = await waitFor("the child of the held orchestrator turn", async () => (await childrenOfParent()).find((session) => ![first.id, orchestrated.id, ...parallelChildren.map((child) => child.id)].includes(session.id)));
		assert.equal((await web.request("POST", `/api/sessions/${parentId}/abort`, { cwd: work })).status, 200);
		await waitFor("the interrupted child outcome", () => ledgerOf(interrupted.id).lastTurn?.outcome === "aborted" || undefined, 90000);
		await waitFor("the orchestrator to stop working", async () => (await statusOf(parentId)).isStreaming === false || undefined);
		await waitFor("the interrupted child to be idle", async () => (await statusOf(interrupted.id)).isStreaming === false || undefined);
		assert.equal(ledgerOf(interrupted.id).terminated, undefined, "an interrupt is not a terminal stop");
		assert.ok(!answers("worker").some((line) => line.lastUser?.includes("HOLD#p") && JSON.stringify(line.content).includes("WORKER_DONE")), "the interrupted task never finished");
		assert.equal(answers("parent").length, parentCallsBeforeHold + 1, "the aborted orchestrator turn was not continued");

		// /run launches from the chat without a parent model turn and shows the result there.
		const parentCalls = answers("parent").length;
		await slash("/run web-worker Do the slash task");
		await waitFor("the /run result in the parent session", () => parentText().split("\n").some((line) => line.includes("WORKER_DONE") && line.includes("Do the slash task") && !line.includes("PARENT_DONE")) || undefined, 90000);
		assert.equal(answers("parent").length, parentCalls);
		const known = new Set([first.id, orchestrated.id, interrupted.id, ...parallelChildren.map((child) => child.id)]);
		const slashChild = await waitFor("the /run child under the parent", async () => (await childrenOfParent()).find((session) => !known.has(session.id)));

		// follow-up starts a new turn of an idle child; steer reaches the running turn.
		await slash(`/subagents-web follow-up ${slashChild.id} HOLD#s follow-up turn`);
		await waitFor("the follow-up turn to hold", () => holds().some((line) => line.hold === "s") || undefined);
		assert.equal((await statusOf(slashChild.id)).isStreaming, true);
		// The browser drops and reopens the child while it works: the same run goes
		// on, nothing is started again and the reconnected browser sees it settle.
		const snapshotOf = async () => (await web.request("GET", `/api/sessions/${slashChild.id}/stream-snapshot?cwd=${encodeURIComponent(work)}`)).body as { seq: number; messagePage: { total: number } };
		const activeSessions = async () => ((await web.request("GET", "/api/sessiond/health")).body as { activeSessions: number }).activeSessions;
		const dropped = await subscribe(port, slashChild.id);
		const beforeReconnect = await snapshotOf();
		const activeBefore = await activeSessions();
		await dropped.close();
		const reconnected = await subscribe(port, slashChild.id);
		const afterReconnect = await snapshotOf();
		assert.equal(afterReconnect.messagePage.total, beforeReconnect.messagePage.total);
		assert.ok(afterReconnect.seq >= beforeReconnect.seq);
		assert.equal(await activeSessions(), activeBefore, "reconnecting opens no runtime");
		assert.equal((await statusOf(slashChild.id)).isStreaming, true);
		await slash(`/subagents-web steer ${slashChild.id} STEERED please`);
		await waitFor("the steer to be queued", () => parentText().includes(`Queued steer for child ${slashChild.id}`) || undefined);
		release("s");
		const steered = await waitFor("the steered request of the child", () => answers("worker").find((line) => line.lastUser?.includes("STEERED please")));
		assert.ok(steered.systemPrompt.includes("You are the web worker."));
		await waitFor("the follow-up outcome", () => ledgerOf(slashChild.id).lastTurn?.outcome === "completed" || undefined);
		await waitFor("the reconnected browser to see the run settle", () => reconnected.frames.some((frame) => frame.eventType === "agent_settled") || undefined, 30000);
		await reconnected.close();
		assert.equal(holds().filter((line) => line.hold === "s").length, 1, "the held run was never started again");
		const slashChildUsers = fs.readFileSync(slashChild.path, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { type: string; message?: { role?: string; content?: unknown } })
			.filter((entry) => entry.type === "message" && entry.message?.role === "user" && JSON.stringify(entry.message.content).includes("HOLD#s follow-up turn"));
		assert.equal(slashChildUsers.length, 1, "the follow-up prompt reached the child once");

		// abort ends the running turn as aborted; the child stays usable.
		await slash(`/subagents-web follow-up ${slashChild.id} HOLD#x abort me`);
		await waitFor("the turn to abort to hold", () => holds().some((line) => line.hold === "x") || undefined);
		await slash(`/subagents-web abort ${slashChild.id}`);
		await waitFor("the aborted outcome", () => ledgerOf(slashChild.id).lastTurn?.outcome === "aborted" || undefined);
		// The /run child was continued at once, without waiting for the end of the period of its returned result: the claim of that call was released first, so the end of the continued work wakes the parent with the report.
		const continuedNotice = await waitFor("the completion notice of the continued /run child to wake the parent", () => noticesOf().find((line) => JSON.stringify(line.content).includes(`Subsession ${slashChild.id}`)), 90000);
		assert.match(JSON.stringify(continuedNotice.content), /--- SUBSESSION REPORT: [0-9a-f-]+ ---/);
		assert.doesNotMatch(JSON.stringify(continuedNotice.content), /Its result was returned/);
		// The follow-up and abort turns may have ended in two periods; the parent is told of both before the checks below count notices.
		await new Promise((resolve) => setTimeout(resolve, 2500));

		// Reconnect: PI WEB closes the runtime, the reopened child restores its contract without the launching run.
		assert.equal((await web.request("POST", `/api/sessions/${first.id}/stop`, { cwd: work })).status, 200);
		await slash(`/subagents-web reconnect ${first.id}`);
		await waitFor("the reconnect status", () => parentText().includes("contract restored") || undefined);
		const workerCalls = answers("worker").length;
		assert.equal((await prompt(first.id, "CALL_READ from the browser")).status, 200);
		const browserDone = await waitFor("the browser turn of the child", () => answers("worker").slice(workerCalls).find((line) => JSON.stringify(line.content).includes("WORKER_DONE")));
		assert.ok(JSON.stringify(browserDone.content).includes("fixture content"));
		assert.ok(browserDone.systemPrompt.includes("You are the web worker."));

		// Slash management runs without a model turn.
		const callsBeforeSlash = auditLines().length;
		await slash("/subagents-web status");
		await waitFor("the status text in the parent session", () => parentText().includes(`${first.id} web-worker`) || undefined, 30000);
		assert.equal(auditLines().length, callsBeforeSlash);

		// Terminal stop locks the child for every later prompt.
		await slash(`/subagents-web stop ${first.id}`);
		await waitFor("the tombstone", () => ledgerOf(first.id).terminated || undefined, 30000);
		const callsAfterStop = auditLines().length;
		assert.equal((await prompt(first.id, "CALL_READ after stop")).status, 200);
		await waitFor("the stopped child to settle back to idle", async () => (await statusOf(first.id)).isStreaming === false || undefined);
		await new Promise((resolve) => setTimeout(resolve, 1000));
		// The child is a tracked child, so the end of its browser turn may wake the parent; the stopped child itself never runs.
		const addedAfterStop = auditLines().slice(callsAfterStop).filter((line) => line.model === "worker").map((line) => ({
			model: line.model,
			lastUser: line.lastUser,
			content: JSON.stringify(line.content)?.slice(0, 1000),
		}));
		assert.deepEqual(addedAfterStop, [],
			`a stopped child never calls the model again: ${JSON.stringify(addedAfterStop)}`);

		// The children whose calls waited for them never woke the parent: their completions are recorded without a new turn.
		const waitedFor = [first.id, ...parallelChildren.map((child) => child.id), interrupted.id, slashChild.id];
		for (const id of waitedFor) await waitFor(`the completion of ${id} in the parent`, () => completionsOf(id)[0], 30000);
		for (const id of [first.id, ...parallelChildren.map((child) => child.id)]) {
			assert.ok(String(completionsOf(id)[0]!.content).includes("Its result was returned to the call that awaited it"), `the first completion of ${id} is the short notice`);
		}
		const stopped = String(completionsOf(interrupted.id)[0]!.content);
		assert.match(stopped, /--- SUBSESSION REPORT: [0-9a-f-]+ ---/, "the completion of the child stopped by the parent's Stop carries its report");
		assert.doesNotMatch(stopped, /Its result was returned/);

		// An asynchronous launch (the default) returns before the child ends and lists the child at once.
		const globalEvents = await subscribePath(port, "/api/sessions/events");
		const withheld = ["subagent", "bg_wait", "subagent_supervisor", "spawn_session", "spawn_subsession", "list_subsessions", "check_subsession", "read_subsession", "yield_to_subsessions"];
		// Notices of earlier turns of tracked children woke the parent already.
		const noticesBefore = noticesOf().length;
		const notices = () => noticesOf().slice(noticesBefore);
		const knownBefore = new Set((await childrenOfParent()).map((session) => session.id));
		assert.equal((await prompt(parentId, "ASYNCSTART delegate")).status, 200);
		const asyncStarted = await waitFor("the parent to report the asynchronous start", () => answers("parent").find((line) => JSON.stringify(line.content).includes("PARENT_ASYNC")));
		assert.match(JSON.stringify(asyncStarted.content), /Started asynchronous PI WEB child/);
		assert.ok(holds().some((line) => line.hold === "async1") || await waitFor("the asynchronous child to hold", () => holds().some((line) => line.hold === "async1") || undefined), "the child still works when the tool returned");
		const asyncChild = await waitFor("the asynchronous child under the parent", async () => (await childrenOfParent()).find((session) => !knownBefore.has(session.id)));
		assert.ok(globalEvents.frames.some((frame) => frame.type === "session.created" && frame.session?.id === asyncChild.id && frame.session.parentSessionPath === parentFile), "session.created named the child with its parent");
		assert.equal(ledgerOf(asyncChild.id).mode, "async");
		const held = holds().find((line) => line.hold === "async1")!;
		assert.ok(held.systemPrompt.includes("You are the open web worker."));
		assert.equal(notices().length, 0, "the parent is not woken while the child works");
		release("async1");
		const notified = await waitFor("the completion notice to wake the parent", () => notices()[0], 90000);
		const notice = JSON.stringify(notified.content);
		assert.match(notice, /Subsession [0-9a-f-]+ \(web-open, pi-subagents run [0-9a-f-]+\) stopped working/);
		assert.match(notice, /--- SUBSESSION REPORT: [0-9a-f-]+ ---/);
		assert.match(notice, /Duration: [0-9.]+s, tool calls: \d+/);
		assert.match(notice, /Acceptance: /);
		assert.equal(completionsOf(asyncChild.id).length, 1);
		const asyncWorker = answers("worker").find((line) => line.lastUser?.includes("asynchronous task") && !line.lastUser.includes("HOLD#async2"))!;
		for (const name of withheld) assert.ok(!asyncWorker.tools?.includes(name), `${name} is withheld from a child`);
		assert.ok(asyncWorker.tools?.includes("compact_fixture") && asyncWorker.tools.includes("contact_supervisor"), `a child without a tool list gets the tools of the profile: ${JSON.stringify(asyncWorker.tools)}`);

		// yield_to_subsessions joins the asynchronous child: the run ends and the notice wakes the parent.
		const parentCallsBeforeYield = answers("parent").length;
		assert.equal((await prompt(parentId, "ASYNCYIELD delegate")).status, 200);
		await waitFor("the asynchronous child to hold for the join", () => holds().some((line) => line.hold === "async2") || undefined, 90000);
		await waitFor("the parent to end its run in the yield", () => parentText().includes("Ending this run; completion notices will wake you.") || undefined, 90000);
		assert.equal(answers("parent").length, parentCallsBeforeYield + 2, "the parent launched and yielded, nothing else");
		release("async2");
		await waitFor("the second completion notice", () => notices().length >= 2 || undefined, 90000);

		// compact_context-like compaction in the child: the request is carried into the continuation turn
		// and the parent hears of the child once, after that turn.
		const compactKnown = new Set((await childrenOfParent()).map((session) => session.id));
		assert.equal((await prompt(parentId, "COMPACTASYNC delegate")).status, 200);
		await waitFor("the notice of the compacting child", () => notices().length >= 3 || undefined, 90000);
		await new Promise((resolve) => setTimeout(resolve, 2500));
		assert.equal(notices().length, 3, "one notice for the whole work period of the compacting child");
		const compacting = (await childrenOfParent()).find((session) => !compactKnown.has(session.id))!;
		assert.ok(JSON.stringify(notices()[2]!.content).includes("WORKER_DONE for Compaction continuation"), "the notice carries the answer of the continuation turn");
		const compactTurns = answers("worker").filter((line) => line.lastUser?.includes("COMPACT#c") || line.lastUser?.includes("Compaction continuation"));
		assert.ok(compactTurns.length >= 2);
		assert.equal(compactTurns[0]!.systemPrompt, compactTurns.at(-1)!.systemPrompt, "the agent prompt is the same before and after the compaction");
		assert.match(compactTurns.at(-1)!.lastUser ?? "", /Compaction continuation: the context was compacted/, "the compaction really ran");
		assert.equal(ledgerOf(compacting.id).lastTurn?.outcome, "completed");
		const compactingEntries = fs.readFileSync(compacting.path, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { type: string; customType?: string; data?: { text?: string } });
		const reportIndexes = compactingEntries.flatMap((entry, index) => entry.customType === "pi-web.subsession.report" ? [index] : []);
		const continuationIndex = compactingEntries.findIndex((entry) => entry.customType === "compact-fixture");
		assert.ok(reportIndexes.length >= 2 && continuationIndex !== -1 && reportIndexes.at(-1)! > continuationIndex, "the turn after the compaction wrote the last report of the work period");
		assert.ok(globalEvents.frames.some((frame) => frame.session?.id === compacting.id));
		await globalEvents.close();
	} finally {
		for (const child of processes) {
			if (child.exitCode === null) {
				child.kill("SIGTERM");
				await new Promise((resolve) => { child.once("exit", resolve); setTimeout(resolve, 10000).unref(); });
			}
		}
		fs.closeSync(log);
		fs.rmSync(root, { recursive: true, force: true });
	}
});
