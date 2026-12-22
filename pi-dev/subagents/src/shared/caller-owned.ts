/**
 * Runs whose completion the calling code takes (RPC `callerOwned`): their outcome,
 * errors, stops and control events never start a turn of the parent's model.
 * Only the RPC bridge can mark a request: the model's `subagent` tool has no
 * way to set the mark, so a model cannot hide its own runs from itself.
 */
const callerOwnedRequests = new WeakSet<object>();

/** The RPC bridge marks the request object it hands to the executor. */
export function markCallerOwnedRequest<T extends object>(params: T): T {
	callerOwnedRequests.add(params);
	return params;
}

/** Whether the RPC bridge marked this exact request object; the mark is consumed. */
export function takeCallerOwnedRequest(params: object): boolean {
	const marked = callerOwnedRequests.has(params);
	callerOwnedRequests.delete(params);
	return marked;
}

/** The refusal of a resume without the option for a run the calling code owns. */
export function callerOwnedResumeRefusal(runId: string): string {
	return `run ${runId} is owned by the calling code; resume it with callerOwned: true`;
}
