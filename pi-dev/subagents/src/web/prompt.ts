/**
 * The system prompt of a PI WEB hosted child.
 *
 * Upstream semantics: in `replace` mode the agent prompt replaces SYSTEM.md
 * (the discovered APPEND_SYSTEM.md stays); in `append` mode it replaces the
 * discovered APPEND_SYSTEM.md. PI WEB appends its own environment-fact
 * sections to every session; they are kept after the agent prompt. Pi hands
 * the append text to `before_agent_start` already joined, so PI WEB's
 * sections are recognized as the trailing blocks wrapped in their own tags.
 */
import { buildSystemPrompt, type BuildSystemPromptOptions } from "./system-prompt.ts";
import type { WebChildPolicy } from "./policy.ts";

/** Section tags PI WEB writes, in the order it appends them. */
export const PI_WEB_HOST_SECTION_TAGS = ["pi_web_session_environment", "pi_web_docker_environment"] as const;

export interface SplitAppendSystemPrompt {
	/** Everything before PI WEB's sections (the operator's APPEND_SYSTEM.md). */
	operator?: string;
	/** PI WEB's sections in their original order. */
	host: string[];
}

export function splitPiWebHostSections(appendSystemPrompt: string | undefined): SplitAppendSystemPrompt {
	let rest = appendSystemPrompt ?? "";
	const host: string[] = [];
	for (const tag of [...PI_WEB_HOST_SECTION_TAGS].reverse()) {
		const close = `</${tag}>`;
		if (!rest.endsWith(close)) continue;
		const open = rest.lastIndexOf(`<${tag}>\n`);
		if (open === -1) continue;
		if (open > 0 && rest.slice(open - 2, open) !== "\n\n") continue;
		host.unshift(rest.slice(open));
		rest = open === 0 ? "" : rest.slice(0, open - 2);
	}
	return { ...(rest ? { operator: rest } : {}), host };
}

/** The options Pi would have used had it loaded the child the upstream way. */
export function webChildPromptOptions(policy: Pick<WebChildPolicy, "systemPromptMode" | "agentPrompt" | "noContextFiles" | "noSkills">, options: BuildSystemPromptOptions): BuildSystemPromptOptions {
	const rendered: BuildSystemPromptOptions = { ...options };
	if (policy.systemPromptMode === "replace") {
		rendered.customPrompt = policy.agentPrompt;
	} else {
		const { host } = splitPiWebHostSections(options.appendSystemPrompt);
		const append = [policy.agentPrompt, ...host].filter((part) => part.length > 0).join("\n\n");
		rendered.appendSystemPrompt = append || undefined;
	}
	if (policy.noContextFiles) rendered.contextFiles = [];
	if (policy.noSkills) rendered.skills = [];
	return rendered;
}

/** Render with the pinned renderer; throws when it does not reproduce Pi's own base prompt. */
export function renderWebChildSystemPrompt(policy: Parameters<typeof webChildPromptOptions>[0], options: BuildSystemPromptOptions, piSystemPrompt: string): string {
	if (buildSystemPrompt(options) !== piSystemPrompt) {
		throw new Error("The pinned Pi system prompt renderer does not reproduce this session's base prompt (Pi version drift or another extension rewrote the prompt first); refusing to run the agent without its exact system prompt.");
	}
	return buildSystemPrompt(webChildPromptOptions(policy, options));
}
