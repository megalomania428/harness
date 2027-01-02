import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * The mechanism of the harness `compact_context` extension, reduced to what
 * the PI WEB hosting tests need: a tool that asks for a compaction, the
 * compaction started from `agent_settled` once the turn is over, and a
 * continuation message that triggers a turn of its own after it.
 */
export default function (pi: ExtensionAPI) {
	let requested = false;
	let continues = true;
	let readAfter = false;
	let holdAfter: string | undefined;
	let plainAfter = false;
	const resume = (note: string) => pi.sendMessage(
		{ customType: "compact-fixture", content: `Compaction continuation: ${note}${readAfter ? " CALL_READ" : ""}${holdAfter ? ` HOLD#${holdAfter}` : ""}${plainAfter ? " PLAINANSWER" : ""}`, display: true },
		{ triggerTurn: true, deliverAs: "followUp" },
	);
	pi.registerTool({
		name: "compact_fixture",
		label: "Compact fixture",
		description: "Compact the context after this turn and continue",
		parameters: Type.Object({ skip: Type.Optional(Type.Boolean()), noContinuation: Type.Optional(Type.Boolean()), readAfter: Type.Optional(Type.Boolean()), holdAfter: Type.Optional(Type.String()), plainAfter: Type.Optional(Type.Boolean()) }),
		execute(_id, params) {
			// `skip` is a request that starts no compaction, as compact_context does below its token limit.
			requested = params.skip !== true;
			continues = params.noContinuation !== true;
			readAfter = params.readAfter === true;
			holdAfter = params.holdAfter;
			plainAfter = params.plainAfter === true;
			return Promise.resolve({ content: [{ type: "text" as const, text: "compaction requested" }], details: {} });
		},
	});
	pi.on("agent_settled", (_event, ctx) => {
		if (!requested) return;
		requested = false;
		ctx.compact({
			onComplete: () => { if (continues) resume("the context was compacted"); },
			onError: (error) => { if (continues) resume(`the context was not compacted: ${error.message}`); },
		});
	});
}
