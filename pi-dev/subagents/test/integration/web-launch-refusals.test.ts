import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { it } from "node:test";

const project = fileURLToPath(new URL("../../", import.meta.url));
for (const mode of ["external-cli", "external-job", "workflow-async"]) {
	const external = mode.startsWith("external");
	it(`reports the actual PI WEB launch refusal (${mode})`, () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "web-refusal-"));
		try {
			const config = path.join(root, "agent", "extensions", "subagent");
			fs.mkdirSync(config, { recursive: true });
			fs.writeFileSync(path.join(config, "config.json"), JSON.stringify({ asyncByDefault: true }));
			const calls = mode === "workflow-async"
				? `[{ workflowScript: "return runs.run('step', { agent: 'refusal-fixture', task: 'Work' })", async: true }]`
				: `[undefined, false, true].map((value) => ({ agent: "refusal-fixture", task: "Work", ...(value === undefined ? {} : { async: value }) }))`;
			const expected = mode === "workflow-async"
				? "/PI WEB hosting runs workflowScript in the foreground only; not supported here: async workflowScript \\(pass async:false\\)\\./"
				: "/external-(cli|job).*cannot run inside PI WEB/";
			const script = `
				import assert from "node:assert/strict";
				import fs from "node:fs";
				import path from "node:path";
				import register from "./index.ts";
				import { registerAgent } from "./src/api/agents.ts";
				import { readProcessStartTime } from "./src/web/daemon.ts";
				const root = process.env.PI_WEB_DATA_DIR;
				fs.writeFileSync(path.join(root, "sessiond-owner.json"), JSON.stringify({ pid: process.pid, processStartTime: readProcessStartTime(process.pid), endpoint: path.join(root, "unused.sock") }));
				let tool;
				const pi = new Proxy({ events: { on() { return () => {}; }, emit() {} }, registerTool(value) { if (value.name === "subagent") tool = value; } }, { get(target, key) { return key in target ? target[key] : () => undefined; } });
				register(pi);
				registerAgent({ pi, name: "refusal-fixture", definition: { description: "Fixture", systemPrompt: "Work", ${!external ? "" : mode === "external-cli" ? 'runner: { type: "external-cli", command: "never-executed" },' : 'runner: { type: "external-job", provider: "fixture" },'} } });
				const parent = path.join(root, "parent.jsonl");
				fs.writeFileSync(parent, "");
				const ctx = { cwd: root, hasUI: false, ui: { setToolsExpanded() {}, setWidget() {} }, sessionManager: { getSessionFile() { return parent; }, getSessionId() { return "parent"; }, getEntries() { return []; } }, modelRegistry: { getAvailable() { return []; } } };
				for (const [index, params] of ${calls}.entries()) {
					await assert.rejects(tool.execute("refusal-" + index, params, new AbortController().signal, undefined, ctx), (error) => {
						assert.match(error.message, ${expected});
						assert.doesNotMatch(error.message, /Omit async|pass async:true/);
						return true;
					});
				}
			`;
			execFileSync(process.execPath, ["--experimental-strip-types", "--import", "./test/support/register-loader.mjs", "--input-type=module", "--eval", script], {
				cwd: project,
				env: { ...process.env, PI_WEB_SESSION: "1", PI_WEB_DATA_DIR: root, PI_WEB_SESSIOND_SOCKET: path.join(root, "unused.sock"), PI_WEB_SESSIOND_PORT: "", PI_CODING_AGENT_DIR: path.join(root, "agent"), PI_SUBAGENT_DEPTH: "0" },
				stdio: "pipe",
			});
		} finally { fs.rmSync(root, { recursive: true, force: true }); }
	});
}
