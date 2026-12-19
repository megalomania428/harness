import * as fs from "node:fs";
import { createAssistantMessageEventStream, type AssistantMessage, type ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Deterministic provider for the PI WEB hosting tests. Only the model is
 * scripted; it records what each call saw (system prompt, tools, model) in the
 * JSONL file named by PI_SUBAGENTS_WEB_AUDIT.
 *
 * Each call looks only at the messages after the last user message.
 *
 * - `worker`: answers WORKER_DONE; a task containing CALL_BASH first calls bash,
 *   CALL_READ first calls read; a task containing HOLD#<id> records a `hold`
 *   line and answers only after the file `<audit>.release-<id>` exists, or ends
 *   as aborted when the turn is aborted.
 * - `parent`: delegates once to the `web-worker` agent in the foreground, or
 *   with PARALLEL to two `web-worker` children through `runs.all`, or with
 *   CONTINUE#<child session id> continues that child with a new turn through
 *   `subagent({ action: "steer" })`, then reports the tool result. HOLDTASK and
 *   HOLDPARENT delegate a held task (HOLD#o and HOLD#p). These launches pass
 *   `async: false`; ASYNCSTART, ASYNCYIELD (then `yield_to_subsessions`),
 *   COMPACTASYNC and ASYNCTIMEOUT (a 2 s run timeout, HOLD#async3) launch
 *   without `async`, which PI WEB runs asynchronously, and
 *   the completion notice that wakes the parent is answered with PARENT_NOTIFIED;
 *   SPAWNSUB starts a tracked child with `spawn_subsession`.
 *   A worker task containing COMPACT# asks the compaction fixture for a
 *   compaction first; with READAFTER the continuation turn reads a file, with
 *   HOLDAFTER#<id> it holds as HOLD#<id> does.
 */
const ACCEPTANCE_REPORT = {
	criteriaSatisfied: [{ id: "criterion-1", status: "satisfied", evidence: "fixture" }],
	changedFiles: ["a.txt"],
	testsAddedOrUpdated: ["a.test.txt"],
	residualRisks: ["none"],
	diffSummary: "fixture",
	commandsRun: [{ command: "true", result: "passed", summary: "ok" }],
	validationOutput: ["ok"],
	noStagedFiles: true,
	manualNotes: "fixture notes",
};

export default function (pi: ExtensionAPI) {
	pi.registerProvider("web-fixture", {
		baseUrl: "http://unused.invalid", apiKey: "fixture", api: "openai-completions",
		models: ["parent", "worker"].map((id) => ({ id, name: id, reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 2048 })),
		streamSimple(model, context, options) {
			const stream = createAssistantMessageEventStream();
			void (async () => {
				const output: AssistantMessage = {
					role: "assistant", api: model.api, provider: model.provider, model: model.id,
					content: [], stopReason: "stop", timestamp: Date.now(),
					usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				};
				try {
					const textOf = (message: { content: unknown }) => typeof message.content === "string"
						? message.content
						: (message.content as Array<{ type: string; text?: string }>).map((part) => part.text ?? "").join("\n");
					const lastUserIndex = context.messages.map((message) => message.role).lastIndexOf("user");
					const lastUser = lastUserIndex === -1 ? "" : textOf(context.messages[lastUserIndex]!);
					const results = context.messages.slice(lastUserIndex + 1).filter((message) => message.role === "toolResult");
					// A reply that reports a nearly full context makes Pi compact on its own after the turn.
					if (lastUser.includes("BIGUSAGE") && (context.tools ?? []).length > 0) { output.usage.input = 125000; output.usage.totalTokens = 125010; }
					const audit = process.env.PI_SUBAGENTS_WEB_AUDIT;
					const call = (name: string, args: ToolCall["arguments"]) => ({ type: "toolCall" as const, id: `${name}_${results.length}`, name, arguments: args });
					if (model.id === "worker") {
						const hold = /HOLD#(\w+)/.exec(lastUser)?.[1];
						if (hold && results.length === 0 && audit) {
							fs.appendFileSync(audit, `${JSON.stringify({ model: model.id, event: "hold", hold, systemPrompt: context.systemPrompt })}\n`);
							while (!fs.existsSync(`${audit}.release-${hold}`)) {
								if (options?.signal?.aborted) throw new Error("aborted while holding");
								await new Promise((resolve) => setTimeout(resolve, 50));
							}
						}
						const toolHold = /HELD_TOOL#(\w+)/.exec(lastUser)?.[1];
						if (toolHold && results.length === 0) output.content = [call(/HELD_AS#(\w+)/.exec(lastUser)?.[1] ?? "abort_fixture", { key: toolHold, terminate: lastUser.includes("TERMINATE_TOOL") })];
						else if (/WRITE#\S+/.test(lastUser) && results.length === 0) output.content = [call("write", { path: /WRITE#(\S+)/.exec(lastUser)![1]!, content: `written by the child\nACCEPTANCE_REPORT: ${JSON.stringify(ACCEPTANCE_REPORT)}` })];
						else if (lastUser.includes("STRUCTUREDBAD") && results.length === 0 && context.tools?.some((tool) => tool.name === "structured_output")) output.content = [call("structured_output", { value: "not an object" })];
						else if (lastUser.includes("STRUCTURED") && results.length === 0 && context.tools?.some((tool) => tool.name === "structured_output")) output.content = [call("structured_output", { value: { answer: 42 }, acceptanceReport: ACCEPTANCE_REPORT })];
						else if (lastUser.includes("CALL_BASH") && results.length === 0) output.content = [call("bash", { command: "echo forbidden" })];
						else if (lastUser.includes("CALL_READ") && results.length === 0) output.content = [call("read", { path: "fixture.txt" })];
						else if (lastUser.includes("COMPACT#") && results.length === 0 && context.tools?.some((tool) => tool.name === "compact_fixture")) output.content = [call("compact_fixture", { plainAfter: lastUser.includes("PLAINAFTER"), skip: lastUser.includes("SKIPCOMPACT"), noContinuation: lastUser.includes("NOCONTINUE"), readAfter: lastUser.includes("READAFTER"), holdAfter: /HOLDAFTER#(\w+)/.exec(lastUser)?.[1] })];
						else if (lastUser.includes("EMPTYANSWER")) output.content = [];
						else output.content = [{ type: "text", text: `WORKER_DONE for ${lastUser.slice(0, 4000)}${results.length ? ` after ${results.map(textOf).join(" | ")}` : ""}${lastUser.includes("ACCEPTREPORT") || (lastUser.includes("Compaction continuation") && !lastUser.includes("PLAINANSWER")) ? `\nACCEPTANCE_REPORT: ${JSON.stringify(ACCEPTANCE_REPORT)}` : ""}` }];
					} else {
						const delegated = results.filter((message) => message.toolName === "subagent");
						const yielded = results.filter((message) => message.toolName === "yield_to_subsessions");
						const continued = /CONTINUE#(\S+)/.exec(lastUser)?.[1];
						const asyncTask = lastUser.includes("ASYNCSTART") ? "HOLD#async1 asynchronous task"
							: lastUser.includes("ASYNCYIELD") ? "HOLD#async2 asynchronous task to join"
								: lastUser.includes("COMPACTASYNC") ? "COMPACT#c asynchronous compaction task"
									: lastUser.includes("ASYNCTIMEOUT") ? "HOLD#async3 asynchronous task with a short timeout" : undefined;
						const parallel = "const results = await runs.all([{ key: 'a', agent: 'web-worker', task: 'HOLD#a Child A' }, { key: 'b', agent: 'web-worker', task: 'HOLD#b Child B' }]); return results.map((result) => result.output);";
						const spawned = results.filter((message) => message.toolName === "spawn_subsession");
						output.content = lastUser.includes("stopped working")
							? [{ type: "text", text: `PARENT_NOTIFIED: ${lastUser.slice(0, 4000)}` }]
							: lastUser.includes("SPAWNSUB")
								? spawned.length === 0
									? [call("spawn_subsession", { prompt: "Do the spawn task", model: "web-fixture/worker" })]
									: [{ type: "text", text: `PARENT_SPAWNED: ${textOf(spawned[0]!).slice(0, 500)}` }]
							: asyncTask !== undefined && delegated.length === 0
							? [call("subagent", { agent: "web-open", task: asyncTask, ...(lastUser.includes("ASYNCTIMEOUT") ? { timeoutMs: 2000 } : {}) })]
							: asyncTask !== undefined && lastUser.includes("ASYNCYIELD") && yielded.length === 0
								? [call("yield_to_subsessions", {})]
							: asyncTask !== undefined
								? [{ type: "text", text: `PARENT_ASYNC: ${textOf(delegated[0]!).slice(0, 2000)}${yielded.length ? " YIELDED" : ""}` }]
							: delegated.length > 0
							? [{ type: "text", text: `PARENT_DONE: ${textOf(delegated[0]!).slice(0, 2000)}` }]
							: continued
								? [call("subagent", { action: "steer", id: continued, message: "CONTINUED turn" })]
							: lastUser.includes("PARALLEL")
								? [call("subagent", { workflowScript: parallel })]
								: [call("subagent", { async: false, agent: "web-worker", task: lastUser.includes("CALL_READ") ? "CALL_READ fixture task" : lastUser.includes("HOLDTASK") ? "HOLD#o orchestrated task" : lastUser.includes("HOLDPARENT") ? "HOLD#p parent-aborted task" : "Do the fixture task" })];
					}
					output.stopReason = output.content.some((part) => part.type === "toolCall") ? "toolUse" : "stop";
					if (audit) {
						fs.appendFileSync(audit, `${JSON.stringify({
							model: model.id,
							lastUser,
							users: context.messages.filter((message) => message.role === "user").map(textOf),
							systemPrompt: context.systemPrompt,
							tools: (context.tools ?? []).map((tool) => tool.name).sort(),
							content: output.content,
						})}\n`);
					}
					stream.push({ type: "start", partial: output });
					stream.push({ type: "done", reason: output.stopReason, message: output });
				} catch (error) {
					output.stopReason = options?.signal?.aborted ? "aborted" : "error";
					output.errorMessage = error instanceof Error ? error.message : String(error);
					stream.push({ type: "error", reason: output.stopReason, error: output });
				}
				stream.end();
			})();
			return stream;
		},
	});
}
