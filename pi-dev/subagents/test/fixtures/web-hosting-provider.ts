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
 *   HOLDPARENT delegate a held task (HOLD#o and HOLD#p).
 */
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
						if (toolHold && results.length === 0) output.content = [call("abort_fixture", { key: toolHold, terminate: lastUser.includes("TERMINATE_TOOL") })];
						else if (lastUser.includes("CALL_BASH") && results.length === 0) output.content = [call("bash", { command: "echo forbidden" })];
						else if (lastUser.includes("CALL_READ") && results.length === 0) output.content = [call("read", { path: "fixture.txt" })];
						else output.content = [{ type: "text", text: `WORKER_DONE for ${lastUser.slice(0, 4000)}${results.length ? ` after ${results.map(textOf).join(" | ")}` : ""}` }];
					} else {
						const delegated = results.filter((message) => message.toolName === "subagent");
						// Launches omit `async`: PI WEB runs them in the foreground.
						const continued = /CONTINUE#(\S+)/.exec(lastUser)?.[1];
						const parallel = "const results = await runs.all([{ key: 'a', agent: 'web-worker', task: 'HOLD#a Child A' }, { key: 'b', agent: 'web-worker', task: 'HOLD#b Child B' }]); return results.map((result) => result.output);";
						output.content = delegated.length > 0
							? [{ type: "text", text: `PARENT_DONE: ${textOf(delegated[0]!).slice(0, 2000)}` }]
							: continued
								? [call("subagent", { action: "steer", id: continued, message: "CONTINUED turn" })]
							: lastUser.includes("PARALLEL")
								? [call("subagent", { workflowScript: parallel })]
								: [call("subagent", { agent: "web-worker", task: lastUser.includes("CALL_READ") ? "CALL_READ fixture task" : lastUser.includes("HOLDTASK") ? "HOLD#o orchestrated task" : lastUser.includes("HOLDPARENT") ? "HOLD#p parent-aborted task" : "Do the fixture task" })];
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
