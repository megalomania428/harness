/**
 * The last turns of a child from its Pi session file: one parser for the terminal and
 * PI WEB. A turn is one assistant message with its tool calls.
 */
import * as fs from "node:fs";
import { safeTerminalText } from "../../shared/display-text.ts";
import { isMissingFile, reportDamagedFile, runFile } from "../../shared/durable-files.ts";
import { WEB_CHILD_POLICY_TYPE } from "../../web/policy.ts";
import {
  TRUNCATED_MARK,
  formatRunActivityTokens,
  isoTime,
  type RunActivityTokens,
  type RunOpenToolCall,
} from "./run-activity.ts";

export const SESSION_TURNS_DEFAULT = 5;
export const SESSION_TURNS_MAX = 50;
const TEXT_MAX = 2000;
const ARGS_MAX = 200;
const TOOLS_MAX = 30;
/**
 * Pi writes the results of a parallel batch together once its slowest tool ends; results
 * this close form one batch.
 */
const BATCH_GAP_MS = 1000;

export interface SessionTurnTool {
  id: string;
  name: string;
  args: string;
  startedAt?: string;
  endedAt?: string;
  durationMs?: number;
  /**
   * One of a parallel batch: its result was written with the others, so the duration is
   * an upper bound.
   */
  approximate?: true;
  /**
   * `running` – the call is open now; `pending` – no result in the file and not open: not
   * started yet, or ended with its result waiting for the rest of a parallel batch.
   */
  outcome: "ok" | "error" | "running" | "pending";
}

export interface SessionTurn {
  number: number;
  runId?: string;
  startedAt?: string;
  endedAt?: string;
  stopReason?: string;
  text: string;
  tokens: RunActivityTokens;
  tools: SessionTurnTool[];
  /** The turn called more tools than shown. */
  toolsTruncated?: true;
}

export interface SessionTurns {
  total: number;
  items: SessionTurn[];
  /** Lines of the session file that are not JSON, a last line still being written aside. */
  damaged?: { file: string; lines: number };
}

export interface SessionTurnsOptions {
  limit?: number;
  /**
   * The run whose start and end tell its own turns where the file names no runs
   * (terminal children); a run without an end takes every later turn.
   */
  run?: { runId: string; startedAt: number; endedAt?: number };
  /**
   * The runs the ledger of a PI WEB child took: a policy entry of another run, left by a
   * resume whose ledger write failed, names no turns.
   */
  runIds?: readonly string[];
  /**
   * Set while the run works: the run and the tool calls its activity reports open, for
   * its own last turn.
   */
  active?: { runId: string; openToolCalls: readonly RunOpenToolCall[] };
}

type SessionEntry = {
  type?: unknown;
  id?: unknown;
  parentId?: unknown;
  timestamp?: unknown;
  customType?: unknown;
  data?: unknown;
  message?: Record<string, unknown>;
};

interface TurnRecord {
  turn: SessionTurn;
  /** When Pi wrote the assistant message: the end of its generation. */
  messageEnd?: number;
  calls: SessionTurnTool[];
  results: Array<{ id: string; time?: number; isError: boolean }>;
}

/** The `turns` count of `status`: 5 by default, an integer from 1 to 50 otherwise. */
export function sessionTurnsLimit(value: unknown): number {
  if (value === undefined) return SESSION_TURNS_DEFAULT;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > SESSION_TURNS_MAX
  ) {
    throw new Error(`turns must be an integer from 1 to ${SESSION_TURNS_MAX}.`);
  }
  return value;
}

/** Keeps the cut text with its mark within `max` characters. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max - TRUNCATED_MARK.length;
  // A cut between the halves of a surrogate pair would leave half a character.
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}${TRUNCATED_MARK}`;
}

/** The run of a turn where the file names none: the turn started within its bounds. */
function runAt(
  run: SessionTurnsOptions["run"],
  startedAt: number | undefined,
): string | undefined {
  return run &&
    startedAt !== undefined &&
    startedAt >= run.startedAt &&
    (run.endedAt === undefined || startedAt <= run.endedAt)
    ? run.runId
    : undefined;
}

function entryTime(entry: SessionEntry): number | undefined {
  const value =
    typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
  return Number.isFinite(value) ? value : undefined;
}

function messageTime(message: Record<string, unknown>): number | undefined {
  return typeof message.timestamp === "number" && Number.isFinite(message.timestamp)
    ? message.timestamp
    : undefined;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function stringifyArguments(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return String(value);
  }
}

/**
 * The header and the active branch: from the last entry of the file back to the root by
 * `parentId`.
 */
function readActiveBranch(sessionFile: string): {
  header?: SessionEntry;
  branch: SessionEntry[];
  damagedLines: number;
} {
  const what = "read the session file";
  let raw: string;
  try {
    if (!runFile(what, sessionFile, () => fs.lstatSync(sessionFile).isFile()))
      throw new Error(
        `Refusing to read a session file that is not a regular file: ${sessionFile}`,
      );
    raw = runFile(what, sessionFile, () => fs.readFileSync(sessionFile, "utf8"));
  } catch (error) {
    // Pi writes the file with the first answer of the model: a child that has not
    // answered has no turns.
    if (isMissingFile(error)) return { branch: [], damagedLines: 0 };
    throw error;
  }
  let header: SessionEntry | undefined;
  let leaf: SessionEntry | undefined;
  const byId = new Map<string, SessionEntry>();
  const lines = raw.split("\n");
  let damagedLines = 0;
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    let entry: SessionEntry;
    try {
      entry = JSON.parse(line) as SessionEntry;
    } catch {
      // The last line may be half written while the child works.
      if (index < lines.length - 1) damagedLines += 1;
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "session") {
      header ??= entry;
      continue;
    }
    if (typeof entry.id !== "string") continue;
    byId.set(entry.id, entry);
    leaf = entry;
  }
  const damage = damagedLines > 0 ? `${damagedLines} lines are not JSON` : undefined;
  reportDamagedFile("read every line of the session file", sessionFile, damage);
  const branch: SessionEntry[] = [];
  const seen = new Set<string>();
  for (
    let entry = leaf;
    entry && typeof entry.id === "string" && !seen.has(entry.id);
    entry = typeof entry.parentId === "string" ? byId.get(entry.parentId) : undefined
  ) {
    seen.add(entry.id);
    branch.push(entry);
  }
  return { ...(header ? { header } : {}), branch: branch.reverse(), damagedLines };
}

function withinBatch(previous: number | undefined, next: number | undefined): boolean {
  return previous !== undefined && next !== undefined && next - previous <= BATCH_GAP_MS;
}

function settleTurn(record: TurnRecord, active: SessionTurnsOptions["active"]): void {
  const calls = new Map(record.calls.map((call) => [call.id, call]));
  let previousEnd = record.messageEnd;
  let lastEnd = record.messageEnd;
  for (let index = 0; index < record.results.length;) {
    let stop = index + 1;
    while (
      stop < record.results.length &&
      withinBatch(record.results[stop - 1]!.time, record.results[stop]!.time)
    )
      stop += 1;
    const batch = record.results.slice(index, stop);
    const times = batch.flatMap((result) =>
      result.time === undefined ? [] : [result.time],
    );
    // Pi starts the tools of a parallel batch with the assistant message and writes their
    // results together.
    const parallel = batch.length > 1;
    const start = parallel ? record.messageEnd : previousEnd;
    const batchEnd = times.length > 0 ? Math.max(...times) : undefined;
    for (const result of batch) {
      const call = calls.get(result.id);
      if (!call) continue;
      call.outcome = result.isError ? "error" : "ok";
      const end = parallel ? batchEnd : result.time;
      const startedAt = isoTime(start);
      const endedAt = isoTime(end);
      if (startedAt) call.startedAt = startedAt;
      if (endedAt) call.endedAt = endedAt;
      if (start !== undefined && end !== undefined)
        call.durationMs = Math.max(0, end - start);
      // The batch ends with its slowest tool: each duration is only an upper bound.
      if (parallel) call.approximate = true;
    }
    if (batchEnd !== undefined) lastEnd = Math.max(lastEnd ?? batchEnd, batchEnd);
    previousEnd = batchEnd ?? previousEnd;
    index = stop;
  }
  const resolved = new Set(record.results.map((result) => result.id));
  const open = record.calls.filter((call) => !resolved.has(call.id));
  if (active && open.length > 0) {
    const free = [...active.openToolCalls];
    const take = (
      match: (candidate: RunOpenToolCall) => boolean,
    ): RunOpenToolCall | undefined => {
      const index = free.findIndex(match);
      return index < 0 ? undefined : free.splice(index, 1)[0];
    };
    for (const call of open) {
      // A call is matched by its id; a call the events named without an id, by its name.
      const running =
        (call.id ? take((candidate) => candidate.id === call.id) : undefined) ??
        take((candidate) => candidate.id === undefined && candidate.name === call.name);
      call.outcome = running ? "running" : "pending";
      const startedAt = isoTime(running?.startedAt);
      if (startedAt) call.startedAt = startedAt;
    }
  } else {
    // A call without a result in a run that no longer works never finished.
    for (const call of open) call.outcome = "error";
    const endedAt = isoTime(lastEnd);
    if (endedAt) record.turn.endedAt = endedAt;
  }
  record.turn.tools = record.calls.slice(0, TOOLS_MAX);
  if (record.calls.length > TOOLS_MAX) record.turn.toolsTruncated = true;
}

/**
 * The last turns of the child's own history. The history starts at the file header: a
 * fork copies the parent's entries with their older times. Policy entries of a PI WEB
 * child name the run of the turns after them; `run` names the run of a terminal child
 * by its start and end.
 */
export function readSessionTurns(
  sessionFile: string,
  options: SessionTurnsOptions = {},
): SessionTurns {
  const limit = sessionTurnsLimit(options.limit);
  const { header, branch, damagedLines } = readActiveBranch(sessionFile);
  const headerTime = header ? entryTime(header) : undefined;
  const records: TurnRecord[] = [];
  const callOwner = new Map<string, TurnRecord>();
  let policyRunId: string | undefined;
  const runIds = options.runIds ? new Set(options.runIds) : undefined;
  for (const entry of branch) {
    const time = entryTime(entry);
    if (headerTime !== undefined && time !== undefined && time < headerTime) continue;
    if (entry.type === "custom" && entry.customType === WEB_CHILD_POLICY_TYPE) {
      const runId = (entry.data as { runId?: unknown } | null | undefined)?.runId;
      if (typeof runId === "string" && runId && (!runIds || runIds.has(runId)))
        policyRunId = runId;
      continue;
    }
    const message =
      entry.type === "message" && entry.message && typeof entry.message === "object"
        ? entry.message
        : undefined;
    if (!message) continue;
    if (message.role === "assistant") {
      const startedAtMs = messageTime(message) ?? time;
      const content = Array.isArray(message.content)
        ? message.content.filter(
            (part): part is Record<string, unknown> =>
              Boolean(part) && typeof part === "object",
          )
        : [];
      const text =
        typeof message.content === "string"
          ? message.content
          : content
              .flatMap((part) =>
                part.type === "text" && typeof part.text === "string" ? [part.text] : [],
              )
              .join("\n");
      const usage =
        message.usage && typeof message.usage === "object"
          ? (message.usage as Record<string, unknown>)
          : {};
      const runId = policyRunId ?? runAt(options.run, startedAtMs);
      const startedAt = isoTime(startedAtMs);
      const record: TurnRecord = {
        turn: {
          number: records.length + 1,
          ...(runId ? { runId } : {}),
          ...(startedAt ? { startedAt } : {}),
          ...(typeof message.stopReason === "string"
            ? { stopReason: message.stopReason }
            : {}),
          text: clip(text, TEXT_MAX),
          tokens: {
            input: count(usage.input),
            output: count(usage.output),
            cacheRead: count(usage.cacheRead),
            cacheWrite: count(usage.cacheWrite),
            total: count(usage.input) + count(usage.output),
          },
          tools: [],
        },
        ...(time !== undefined ? { messageEnd: time } : {}),
        calls: content
          .filter((part) => part.type === "toolCall")
          .map((part): SessionTurnTool => ({
            id: typeof part.id === "string" ? part.id : "",
            name: typeof part.name === "string" ? part.name : "",
            args: clip(stringifyArguments(part.arguments), ARGS_MAX),
            outcome: "pending",
          })),
        results: [],
      };
      records.push(record);
      for (const call of record.calls) if (call.id) callOwner.set(call.id, record);
    } else if (message.role === "toolResult" && typeof message.toolCallId === "string") {
      const record = callOwner.get(message.toolCallId);
      const resultTime = messageTime(message) ?? time;
      if (record)
        record.results.push({
          id: message.toolCallId,
          ...(resultTime !== undefined ? { time: resultTime } : {}),
          isError: message.isError === true,
        });
    }
  }
  // Until a resumed run answers, the last turn is one of the run before it: its calls
  // without a result never finished.
  const last = records[records.length - 1];
  const active =
    last && options.active?.runId === last.turn.runId ? options.active : undefined;
  records.forEach((record) => settleTurn(record, record === last ? active : undefined));
  return {
    total: records.length,
    items: records.slice(-limit).map((record) => record.turn),
    ...(damagedLines > 0 ? { damaged: { file: sessionFile, lines: damagedLines } } : {}),
  };
}

/**
 * Text of the turns view, with the same words in the terminal and in PI WEB; the child's
 * text is escaped for a terminal.
 */
export function formatSessionTurns(turns: SessionTurns): string {
  const lines = [
    turns.total === 0
      ? "Turns: none yet."
      : `Turns: last ${turns.items.length} of ${turns.total}`,
  ];
  if (turns.damaged)
    lines.push(`${turns.damaged.lines} damaged lines in ${turns.damaged.file}`);
  for (const turn of turns.items) {
    lines.push(
      `Turn ${turn.number}${turn.runId ? ` (run ${turn.runId})` : ""}: ${turn.startedAt ?? "unknown"} – ${turn.endedAt ?? "not ended"}, stop ${turn.stopReason ?? "unknown"}, ${formatRunActivityTokens(turn.tokens)}`,
    );
    if (turn.text)
      for (const line of turn.text.replace(/\r\n/g, "\n").split("\n"))
        lines.push(`  ${line}`);
    for (const tool of turn.tools) {
      const duration =
        tool.durationMs === undefined
          ? ""
          : `, ${tool.durationMs} ms${tool.approximate ? " at most (parallel batch)" : ""}`;
      const end =
        tool.endedAt ??
        (tool.outcome === "running" || tool.outcome === "pending"
          ? tool.outcome
          : "unknown");
      lines.push(
        `  - ${tool.name}(${tool.args}) ${tool.outcome}: ${tool.startedAt ?? "unknown"} – ${end}${duration}`,
      );
    }
    if (turn.toolsTruncated) lines.push(`  ${TRUNCATED_MARK}`);
  }
  return lines.map((line) => safeTerminalText(line)).join("\n");
}
