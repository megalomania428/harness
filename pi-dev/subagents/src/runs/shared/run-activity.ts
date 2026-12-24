import { safeTerminalText } from "../../shared/display-text.ts";
import type { AsyncStatus, TokenUsage } from "../../shared/types.ts";

/**
 * Tokens as `status` reports them; `total` is input plus output, the way upstream counts
 * `totalTokens`.
 */
export interface RunActivityTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

/**
 * A tool call open now: its id when the event carried one, its name and when it started
 * (ms).
 */
export interface RunOpenToolCall {
  id?: string;
  name: string;
  startedAt: number;
  /** Async runner only: the number of the start among all tool starts of the run. */
  order?: number;
}

/**
 * The activity of one run, the same in the terminal and in PI WEB. Times are ISO strings.
 */
export interface RunActivity {
  state: string;
  /** PI WEB only: what the child session does; `closed` when its runtime is not open. */
  session?: "running" | "compacting" | "idle" | "closed";
  lastActivityAt?: string;
  currentTool?: string;
  currentToolStartedAt?: string;
  /** Tools open at once; the current tool is the latest started of them. */
  openTools: number;
  turnCount: number;
  toolCount: number;
  tokens: RunActivityTokens;
}

/** Marks every cut of the turns view: text, tool arguments and the list of tools. */
export const TRUNCATED_MARK = "… (truncated)";

export function emptyRunActivityTokens(): RunActivityTokens {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
}

/**
 * `tokens` with the cache counts of `observed` it lacks: totals taken from the session
 * file or the final usage carry no cache counts, the live counts of the run do.
 */
export function keepCacheTokens(
  tokens: TokenUsage,
  observed: TokenUsage | undefined,
): TokenUsage {
  return {
    ...tokens,
    ...(tokens.cacheRead === undefined && observed?.cacheRead !== undefined
      ? { cacheRead: observed.cacheRead }
      : {}),
    ...(tokens.cacheWrite === undefined && observed?.cacheWrite !== undefined
      ? { cacheWrite: observed.cacheWrite }
      : {}),
  };
}

export function isoTime(ms: number | undefined): string | undefined {
  return typeof ms === "number" && Number.isFinite(ms)
    ? new Date(ms).toISOString()
    : undefined;
}

// Calls of parallel steps come by step, not by start, and the clock may step back
// between starts: the numbers of the runner tell the later start, time only without them.
function startedLater(call: RunOpenToolCall, than: RunOpenToolCall): boolean {
  return call.order !== undefined && than.order !== undefined
    ? call.order > than.order
    : call.startedAt >= than.startedAt;
}

/**
 * The latest started of the calls in start order: the one the runner numbered higher,
 * or else the latest by time and, of calls started in one millisecond, the later one.
 */
export function latestOpenToolCall(
  calls: readonly RunOpenToolCall[],
): RunOpenToolCall | undefined {
  return calls.reduce<RunOpenToolCall | undefined>(
    (latest, call) => (!latest || startedLater(call, latest) ? call : latest),
    undefined,
  );
}

/** The activity of a run of the async runner, from its status file. */
export function asyncRunActivity(status: AsyncStatus): RunActivity {
  const tokens = status.totalTokens;
  const input = tokens?.input ?? 0;
  const output = tokens?.output ?? 0;
  const lastActivityAt = isoTime(status.lastActivityAt);
  // The tool on top of the status outlives a step that ended, was stopped or found dead:
  // only the open calls of running steps tell the current tool.
  const open = (status.steps ?? []).flatMap((step) =>
    step.status === "running" ? (step.openToolCalls ?? []) : [],
  );
  const current = latestOpenToolCall(open);
  const currentToolStartedAt = isoTime(current?.startedAt);
  return {
    state: status.state,
    ...(lastActivityAt ? { lastActivityAt } : {}),
    ...(current ? { currentTool: current.name } : {}),
    ...(currentToolStartedAt ? { currentToolStartedAt } : {}),
    openTools: open.length,
    turnCount: status.turnCount ?? 0,
    toolCount: status.toolCount ?? 0,
    tokens: {
      input,
      output,
      cacheRead: tokens?.cacheRead ?? 0,
      cacheWrite: tokens?.cacheWrite ?? 0,
      total: input + output,
    },
  };
}

export function formatRunActivityTokens(tokens: RunActivityTokens): string {
  return `${tokens.total} tokens (input ${tokens.input}, output ${tokens.output}, cache read ${tokens.cacheRead}, cache write ${tokens.cacheWrite})`;
}

/**
 * One line of the activity, with the same words in the terminal and in PI WEB; tool names
 * come from the model.
 */
export function formatRunActivity(activity: RunActivity): string {
  const tool = activity.currentTool
    ? `tool ${activity.currentTool} since ${activity.currentToolStartedAt ?? "unknown"}${activity.openTools > 1 ? ` (${activity.openTools} open)` : ""}`
    : "no open tool";
  return safeTerminalText(
    [
      `state ${activity.state}`,
      ...(activity.session ? [`session ${activity.session}`] : []),
      `last activity ${activity.lastActivityAt ?? "none yet"}`,
      tool,
      `${activity.turnCount} turns`,
      `${activity.toolCount} tools`,
      formatRunActivityTokens(activity.tokens),
    ].join(" · "),
  );
}
