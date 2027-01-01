/**
 * The PI WEB session daemon that hosts the current process.
 *
 * A session runs inside the daemon process, so the daemon is found through its
 * owner marker: `<data dir>/sessiond-owner.json` names the owning pid and its
 * `/proc` start time. `PI_WEB_SESSION=1` alone is not enough because every
 * process a session spawns inherits it. A process started from pi-web's
 * daemon entry point without a valid marker is a broken daemon, not "outside
 * PI WEB": launches fail there instead of falling back to in-process
 * children nobody can see. The HTTP API is versioned by the capabilities the
 * daemon announces in `/runtime`, so a daemon without the ones this adapter
 * needs is refused.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, WebSocket } from "undici";
import { existingRealPath, FileFailure, filePass, isMissingFile, readJsonFile, runFile } from "../shared/durable-files.ts";

export const PI_WEB_SESSION_ENV = "PI_WEB_SESSION";
export const PI_WEB_OWNER_MARKER = "sessiond-owner.json";
export const PI_WEB_SUPPORTED_PI_VERSION = "0.85.1";
/** Capability of the PI WEB session daemon that accepts ready session files, tracked children, labels and child reports. */
export const PI_WEB_SESSION_FILE_CAPABILITY = "sessions.create.from-file";
/** The first @raven428/pi-web release whose session daemon announces all seven capabilities. */
export const PI_WEB_MINIMUM_RELEASE = "1.202609.0-p025";
/** Capability of the PI WEB session daemon that records a claimed work period of a tracked child. */
export const PI_WEB_SUBSESSION_CLAIM_CAPABILITY = "subsessions.claim";
/** Capability of the PI WEB session daemon that keeps the history a ready file brings, such as a fork of the parent, apart from the child's own. */
export const PI_WEB_SESSION_HISTORY_CAPABILITY = "sessions.create.from-file.history";
/** Capability of the PI WEB session daemon whose prompt route starts a run of an idle session only or answers 409. */
export const PI_WEB_PROMPT_IDLE_ONLY_CAPABILITY = "sessions.prompt.idle-only";
/** Capability of the PI WEB session daemon that renames a tracked child by a label entry of its parent. */
export const PI_WEB_SUBSESSION_LABEL_CAPABILITY = "subsessions.label";
/** Capability of the PI WEB session daemon whose quiet links of tracked children never wake their parent. */
export const PI_WEB_SUBSESSION_QUIET_CAPABILITY = "subsessions.quiet";
/** Capability of the PI WEB session daemon that names the session directory of a cwd and whether the browser lists its sessions. */
export const PI_WEB_SESSION_TARGET_CAPABILITY = "sessions.target";
const REQUEST_TIMEOUT_MS = 30_000;

export type PiWebEndpoint = { kind: "socket"; socketPath: string } | { kind: "tcp"; host: string; port: number };

export interface PiWebResponse {
	status: number;
	body: unknown;
}

export interface PiWebRuntimeInfo {
	runtimeVersion: string;
	piVersion: string;
	capabilities: string[];
}

export interface PiWebDaemon {
	readonly dataDir: string;
	readonly endpoint: PiWebEndpoint;
	request(method: "GET" | "POST", route: string, body?: unknown, timeoutMs?: number): Promise<PiWebResponse>;
	/** Observe transport availability; uncorrelated session errors never reject a turn. */
	observe(sessionId: string): Promise<() => void>;
	/** Observe the child's events; every (re)connection also reports its queue snapshot, which the route scopes by `cwd`. */
	observe(sessionId: string, onEvent: (event: Record<string, unknown>) => void, cwd: string): Promise<() => void>;
	/** Health and runtime check, cached after the first success. */
	runtime(): Promise<PiWebRuntimeInfo>;
}

interface OwnerMarker {
	pid: number;
	processStartTime?: string;
	endpoint: string;
}

/** Same rule as pi-web: a configured data dir resolves against the daemon cwd, otherwise `~/.pi-web`. */
export function piWebDataDir(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string {
	const configured = env.PI_WEB_DATA_DIR;
	if (configured === undefined || configured === "") return path.join(os.homedir(), ".pi-web");
	return path.resolve(cwd, configured);
}

/** Field 22 of `/proc/<pid>/stat`, exactly as pi-web records it in the owner marker. */
export function readProcessStartTime(pid: number): string | undefined {
	const file = `/proc/${String(pid)}/stat`;
	let stat: string;
	try {
		stat = runFile("read the start time of the process", file, () => {
			try {
				return fs.readFileSync(file, "utf8");
			} catch (error) {
				// The process ended between the open and the read.
				if ((error as NodeJS.ErrnoException).code === "ESRCH") return "";
				throw error;
			}
		});
	} catch (error) {
		// No such process, or no /proc as on macOS.
		if (isMissingFile(error)) return undefined;
		throw error;
	}
	const closeParen = stat.lastIndexOf(")");
	if (closeParen === -1) return undefined;
	return stat.slice(closeParen + 2).split(" ")[19];
}

/** The marker, undefined when there is none; throws when it is damaged or cannot be read. */
function readOwnerMarker(dataDir: string): OwnerMarker | undefined {
	return readJsonFile("read the PI WEB owner marker", path.join(dataDir, PI_WEB_OWNER_MARKER), ownerMarkerOf);
}

function ownerMarkerOf(record: Record<string, unknown>): OwnerMarker | undefined {
	if (typeof record.pid !== "number" || typeof record.endpoint !== "string") return undefined;
	if (record.processStartTime !== undefined && typeof record.processStartTime !== "string") return undefined;
	return { pid: record.pid, endpoint: record.endpoint, ...(typeof record.processStartTime === "string" ? { processStartTime: record.processStartTime } : {}) };
}

/** The listener the daemon selected, by the same environment rules the daemon used. */
export function piWebEndpoint(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): { endpoint: PiWebEndpoint; description: string } {
	const port = env.PI_WEB_SESSIOND_PORT;
	if (port !== undefined && port !== "") {
		const host = env.PI_WEB_SESSIOND_HOST ?? "127.0.0.1";
		const description = `${host}:${port}`;
		const parsed = Number(port);
		if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) {
			throw new Error(`PI WEB session daemon port '${port}' is not addressable from an extension; configure a fixed PI_WEB_SESSIOND_PORT or use the unix socket.`);
		}
		return { endpoint: { kind: "tcp", host, port: parsed }, description };
	}
	const configured = env.PI_WEB_SESSIOND_SOCKET;
	const description = configured ?? path.join(piWebDataDir(env, cwd), "sessiond.sock");
	return { endpoint: { kind: "socket", socketPath: path.resolve(cwd, description) }, description };
}

function httpRequest(endpoint: PiWebEndpoint, method: string, route: string, body: unknown, timeoutMs: number): Promise<PiWebResponse> {
	return new Promise((resolve, reject) => {
		const payload = body === undefined ? undefined : JSON.stringify(body);
		const request = http.request({
			...(endpoint.kind === "socket" ? { socketPath: endpoint.socketPath } : { host: endpoint.host, port: endpoint.port }),
			method,
			path: route,
			headers: payload === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
		}, (response) => {
			const chunks: Buffer[] = [];
			response.on("data", (chunk: Buffer) => chunks.push(chunk));
			response.on("end", () => {
				const text = Buffer.concat(chunks).toString("utf8");
				let parsed: unknown = text;
				try {
					parsed = text ? JSON.parse(text) : undefined;
				} catch {
					// Keep the raw text for the error message.
				}
				resolve({ status: response.statusCode ?? 0, body: parsed });
			});
			response.on("error", reject);
		});
		request.setTimeout(timeoutMs, () => request.destroy(new Error(`PI WEB session daemon request ${method} ${route} timed out after ${timeoutMs}ms`)));
		request.on("error", reject);
		if (payload !== undefined) request.write(payload);
		request.end();
	});
}

export function piWebErrorText(response: PiWebResponse): string {
	const body = response.body;
	if (body && typeof body === "object") {
		const record = body as Record<string, unknown>;
		if (typeof record.error === "string") return record.error;
		if (typeof record.message === "string") return record.message;
	}
	return typeof body === "string" && body ? body : `HTTP ${response.status}`;
}

function createDaemon(dataDir: string, endpoint: PiWebEndpoint): PiWebDaemon {
	let runtimeInfo: Promise<PiWebRuntimeInfo> | undefined;
	const daemon: PiWebDaemon = {
		dataDir,
		endpoint,
		request: (method, route, body, timeoutMs = REQUEST_TIMEOUT_MS) => httpRequest(endpoint, method, route, body, timeoutMs),
		async observe(sessionId: string, onEvent?: (event: Record<string, unknown>) => void, cwd?: string) {
			const dispatcher = new Agent(endpoint.kind === "socket"
				? { connect: { socketPath: endpoint.socketPath } } : {});
			const host = endpoint.kind === "socket" ? "localhost"
				: `${endpoint.host.includes(":") ? `[${endpoint.host}]` : endpoint.host}:${endpoint.port}`;
			let closed = false;
			let socket: WebSocket | undefined;
			let retry: ReturnType<typeof setTimeout> | undefined;
			const connect = (): Promise<void> => new Promise((resolve, reject) => {
				const next = new WebSocket(`ws://${host}/sessions/${encodeURIComponent(sessionId)}/events`, { dispatcher });
				socket = next;
				const timer = setTimeout(() => {
					next.close();
					reject(new Error("PI WEB child event subscription timed out"));
				}, REQUEST_TIMEOUT_MS);
				next.addEventListener("open", () => {
					clearTimeout(timer);
					resolve();
					if (!onEvent) return;
					// The endpoint only subscribes: it does not send a join snapshot.
					void daemon.request("GET", `/sessions/${encodeURIComponent(sessionId)}/status?cwd=${encodeURIComponent(cwd ?? "")}`).then((response) => {
						if (closed || socket !== next) return;
						if (response.status !== 200) throw new Error(piWebErrorText(response));
						onEvent({ type: "status.update", status: response.body });
					}).catch(() => { next.close(); });
				}, { once: true });
				next.addEventListener("error", () => {
					clearTimeout(timer);
					reject(new Error("PI WEB child event subscription failed"));
				}, { once: true });
				// session.error has no request id or operation source, even for shell
				// failures. Outcomes come only from the in-process companion registry.
				next.addEventListener("message", (message) => {
					if (!onEvent || closed) return;
					try { onEvent(JSON.parse(String(message.data))); }
					catch { /* malformed transport frames carry no queue evidence */ }
				});
				next.addEventListener("close", () => {
					if (socket === next) socket = undefined;
					clearTimeout(timer);
					reject(new Error("PI WEB child event subscription closed before opening"));
					if (!closed) {
						onEvent?.({ type: "pi_subagents_observation_interrupted" });
						retry = setTimeout(() => { void connect().catch(() => undefined); }, 200);
						retry.unref?.();
					}
				});
			});
			const dispose = () => {
				closed = true;
				if (retry) clearTimeout(retry);
				socket?.close();
				void dispatcher.destroy();
			};
			try {
				await connect();
				return dispose;
			} catch (error) {
				dispose();
				throw error;
			}
		},
		runtime() {
			runtimeInfo ??= (async () => {
				const health = await daemon.request("GET", "/health");
				const version = (health.body as { version?: { runtimeVersion?: unknown; piVersion?: unknown } } | undefined)?.version;
				if (health.status !== 200 || (health.body as { ok?: unknown } | undefined)?.ok !== true) {
					throw new Error(`PI WEB session daemon is not healthy: ${piWebErrorText(health)}`);
				}
				const runtimeVersion = typeof version?.runtimeVersion === "string" ? version.runtimeVersion : "";
				const piVersion = typeof version?.piVersion === "string" ? version.piVersion : "";
				if (piVersion !== PI_WEB_SUPPORTED_PI_VERSION) {
					throw new Error(`PI WEB runs Pi ${piVersion || "(unknown)"}; pi-subagents PI WEB hosting requires Pi ${PI_WEB_SUPPORTED_PI_VERSION}.`);
				}
				const runtime = await daemon.request("GET", "/runtime");
				const capabilities = (runtime.body as { capabilities?: unknown } | undefined)?.capabilities;
				const announced = Array.isArray(capabilities) ? capabilities.filter((value): value is string => typeof value === "string") : [];
				if (!announced.includes(PI_WEB_SESSION_FILE_CAPABILITY)) {
					throw new Error(`PI WEB ${runtimeVersion || "(unknown version)"} does not accept ready session files (${PI_WEB_SESSION_FILE_CAPABILITY}); pi-subagents PI WEB hosting requires @raven428/pi-web ${PI_WEB_MINIMUM_RELEASE} or later.`);
				}
				if (!announced.includes(PI_WEB_SUBSESSION_CLAIM_CAPABILITY)) {
					throw new Error(`PI WEB ${runtimeVersion || "(unknown version)"} cannot record a claimed work period of a child (${PI_WEB_SUBSESSION_CLAIM_CAPABILITY}); pi-subagents PI WEB hosting requires @raven428/pi-web ${PI_WEB_MINIMUM_RELEASE} or later.`);
				}
				if (!announced.includes(PI_WEB_SESSION_HISTORY_CAPABILITY)) {
					throw new Error(`PI WEB ${runtimeVersion || "(unknown version)"} does not keep the history of a ready session file apart from the child's own (${PI_WEB_SESSION_HISTORY_CAPABILITY}); pi-subagents PI WEB hosting requires @raven428/pi-web ${PI_WEB_MINIMUM_RELEASE} or later.`);
				}
				if (!announced.includes(PI_WEB_PROMPT_IDLE_ONLY_CAPABILITY)) {
					throw new Error(`PI WEB ${runtimeVersion || "(unknown version)"} cannot start a run of an idle session only (${PI_WEB_PROMPT_IDLE_ONLY_CAPABILITY}); pi-subagents PI WEB hosting requires @raven428/pi-web ${PI_WEB_MINIMUM_RELEASE} or later.`);
				}
				if (!announced.includes(PI_WEB_SUBSESSION_LABEL_CAPABILITY)) {
					throw new Error(`PI WEB ${runtimeVersion || "(unknown version)"} cannot rename a tracked child (${PI_WEB_SUBSESSION_LABEL_CAPABILITY}); pi-subagents PI WEB hosting requires @raven428/pi-web ${PI_WEB_MINIMUM_RELEASE} or later.`);
				}
				if (!announced.includes(PI_WEB_SUBSESSION_QUIET_CAPABILITY)) {
					throw new Error(`PI WEB ${runtimeVersion || "(unknown version)"} cannot keep a tracked child from waking its parent (${PI_WEB_SUBSESSION_QUIET_CAPABILITY}); pi-subagents PI WEB hosting requires @raven428/pi-web ${PI_WEB_MINIMUM_RELEASE} or later.`);
				}
				if (!announced.includes(PI_WEB_SESSION_TARGET_CAPABILITY)) {
					throw new Error(`PI WEB ${runtimeVersion || "(unknown version)"} cannot name the session directory of a cwd (${PI_WEB_SESSION_TARGET_CAPABILITY}); pi-subagents PI WEB hosting requires @raven428/pi-web ${PI_WEB_MINIMUM_RELEASE} or later.`);
				}
				return { runtimeVersion, piVersion, capabilities: announced };
			})();
			runtimeInfo.catch(() => { runtimeInfo = undefined; });
			return runtimeInfo;
		},
	};
	return daemon;
}

let detected: { key: string; daemon: PiWebDaemon | undefined } | undefined;

/** True when `entry` resolves to `dist/server/sessiond.js` of an installed pi-web package. */
export function isPiWebSessiondEntrypoint(entry: string | undefined = process.argv[1]): boolean {
	if (!entry) return false;
	const real = existingRealPath(entry);
	if (real === undefined) return false;
	const server = path.dirname(real);
	const dist = path.dirname(server);
	if (path.basename(real) !== "sessiond.js" || path.basename(server) !== "server" || path.basename(dist) !== "dist") return false;
	const manifest = readJsonFile("read the package manifest", path.join(path.dirname(dist), "package.json"), (value) => value);
	return typeof manifest?.name === "string" && /(?:^|\/)pi-web$/.test(manifest.name);
}

/**
 * The daemon that owns this process, or undefined outside PI WEB (including
 * processes merely spawned from a PI WEB session). Throws inside a pi-web
 * daemon process whose owner marker does not name it.
 */
export function detectPiWebDaemon(env: NodeJS.ProcessEnv = process.env, entry: string | undefined = process.argv[1]): PiWebDaemon | undefined {
	if (env[PI_WEB_SESSION_ENV] !== "1") return undefined;
	// A pass: every tool call asks several times, so a file that keeps failing waits and is logged once.
	return filePass(() => detectOwnDaemon(env, entry));
}

function detectOwnDaemon(env: NodeJS.ProcessEnv, entry: string | undefined): PiWebDaemon | undefined {
	const dataDir = piWebDataDir(env);
	let marker: OwnerMarker | undefined;
	let problem = "";
	try {
		marker = readOwnerMarker(dataDir);
	} catch (error) {
		if (!(error instanceof FileFailure)) throw error;
		problem = ` (${error.message})`;
	}
	const owned = marker !== undefined && marker.pid === process.pid
		&& (marker.processStartTime === undefined || marker.processStartTime === readProcessStartTime(process.pid));
	if (!marker || !owned) {
		if (isPiWebSessiondEntrypoint(entry)) {
			throw new Error(`This process is a PI WEB session daemon, but its owner marker ${path.join(dataDir, PI_WEB_OWNER_MARKER)} is missing, unreadable or names another process${problem}; pi-subagents does not run children in-process here.`);
		}
		return undefined;
	}
	const key = `${dataDir}\0${marker.endpoint}`;
	if (detected?.key === key) return detected.daemon;
	const { endpoint, description } = piWebEndpoint(env);
	if (description !== marker.endpoint) {
		throw new Error(`PI WEB owner marker endpoint '${marker.endpoint}' does not match this process environment ('${description}').`);
	}
	detected = { key, daemon: createDaemon(dataDir, endpoint) };
	return detected.daemon;
}

/** Testing hook: forget the cached daemon so a test can point the process at another one. */
export function resetPiWebDaemonDetection(): void {
	detected = undefined;
}

/** Exposed for contract tests that drive the adapter against a scripted daemon. */
export function createPiWebDaemonForTest(dataDir: string, endpoint: PiWebEndpoint): PiWebDaemon {
	return createDaemon(dataDir, endpoint);
}
