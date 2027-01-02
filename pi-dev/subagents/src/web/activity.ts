/**
 * The run activity of a PI WEB child: its companion records it, `status` reports it
 * with a closed parent too.
 */
import * as path from "node:path";
import {
  emptyRunActivityTokens,
  isoTime,
  latestOpenToolCall,
  type RunActivity,
  type RunActivityTokens,
  type RunOpenToolCall,
} from "../runs/shared/run-activity.ts";
import { filePass, readJsonFile, replaceWholeFile } from "../shared/durable-files.ts";
import { webChildLedgerDir, type WebChildLedger } from "./policy.ts";
import type { WebChildEvent } from "./registry.ts";

/**
 * Activity of the current run of a child, written by its companion alone. It is not kept
 * in the ledger: the parent's factory and Stop by ledger write the ledger too, every
 * ledger write syncs the file and its directory, and the children are ordered by the
 * ledger's `updatedAt`.
 */
export interface WebChildActivityRecord {
  version: 1;
  sessionId: string;
  runId: string;
  lastActivityAt: number;
  /**
   * Tool calls open now, in start order; the current tool is the latest started of them.
   */
  openToolCalls: RunOpenToolCall[];
  turnCount: number;
  toolCount: number;
  tokens: RunActivityTokens;
}

/**
 * Ordinary events reach the file at most this often; tool starts and ends, turn ends and
 * run ends at once.
 */
export const WEB_CHILD_ACTIVITY_WRITE_MS = 5000;

export function webChildActivityFile(sessionId: string): string {
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(sessionId))
    throw new Error(`Invalid child session id '${sessionId}'.`);
  return path.join(webChildLedgerDir(), `${sessionId}.activity`);
}

/**
 * Not flushed (decision 2 of the run 20261223-01-run-activity): a power cut costs only counters,
 * while a flush at every tool call of every child would stop the daemon.
 */
export function writeWebChildActivity(record: WebChildActivityRecord): void {
  const file = webChildActivityFile(record.sessionId);
  const content = `${JSON.stringify(record)}\n`;
  replaceWholeFile("write the activity file", file, content, { flush: false });
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isOpenToolCall(value: unknown): value is RunOpenToolCall {
  const call = value as Partial<RunOpenToolCall> | null;
  return (
    Boolean(call) &&
    typeof call === "object" &&
    typeof call!.name === "string" &&
    isCount(call!.startedAt) &&
    (call!.id === undefined || typeof call!.id === "string")
  );
}

/**
 * The recorded activity of the child, undefined when there is none; a damaged file
 * throws.
 */
export function readWebChildActivity(
  sessionId: string,
): WebChildActivityRecord | undefined {
  const file = webChildActivityFile(sessionId);
  return readJsonFile("read the activity file", file, (value) =>
    activityRecordOf(value as Partial<WebChildActivityRecord>, sessionId),
  );
}

function activityRecordOf(
  record: Partial<WebChildActivityRecord>,
  sessionId: string,
): WebChildActivityRecord | undefined {
  const tokens = record.tokens as Record<string, unknown> | undefined;
  if (
    record.version !== 1 ||
    record.sessionId !== sessionId ||
    typeof record.runId !== "string" ||
    !isCount(record.lastActivityAt) ||
    !Array.isArray(record.openToolCalls) ||
    !record.openToolCalls.every(isOpenToolCall) ||
    !isCount(record.turnCount) ||
    !isCount(record.toolCount) ||
    !tokens ||
    !["input", "output", "cacheRead", "cacheWrite", "total"].every((key) =>
      isCount(tokens[key]),
    )
  ) {
    return undefined;
  }
  return record as WebChildActivityRecord;
}

export interface WebChildActivityTimers {
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export interface WebChildActivityTrackerOptions {
  now?: () => number;
  timers?: WebChildActivityTimers;
  write?: (record: WebChildActivityRecord) => void;
  /**
   * The recorded activity of the child: a runtime opened again continues the counters of
   * the same run. It throws when the file cannot be read now; nothing is written over the
   * file until a later read succeeds.
   */
  read?: (sessionId: string) => WebChildActivityRecord | undefined;
  onReadError?: (error: unknown) => void;
  onWriteError?: (error: unknown) => void;
}

export interface WebChildActivityTracker {
  /**
   * One event of the child's run `runId`; another run id starts the counters from zero,
   * the same one continues them.
   */
  observe(sessionId: string, runId: string, event: WebChildEvent): void;
  /**
   * A runtime of the child opened: the run recorded last drops the tools of its old
   * runtime from the file at once, whatever the runtime can read of its ledger.
   */
  start(sessionId: string): void;
  /**
   * `recorded`, the file of the child read now, with what this runtime saw since: its
   * own record when it has one, never the tools of an older runtime.
   */
  live(recorded: WebChildActivityRecord | undefined): WebChildActivityRecord | undefined;
}

const defaultTimers: WebChildActivityTimers = {
  set: (callback, ms) => {
    const timer = setTimeout(callback, ms);
    timer.unref?.();
    return timer;
  },
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * `current` counted on top of `previous`, the record of the same run read late.
 */
function continueRecorded(
  current: WebChildActivityRecord,
  previous: WebChildActivityRecord,
): WebChildActivityRecord {
  const sum = (key: keyof RunActivityTokens): number =>
    current.tokens[key] + previous.tokens[key];
  return {
    ...current,
    lastActivityAt: Math.max(current.lastActivityAt, previous.lastActivityAt),
    turnCount: current.turnCount + previous.turnCount,
    toolCount: current.toolCount + previous.toolCount,
    tokens: {
      input: sum("input"),
      output: sum("output"),
      cacheRead: sum("cacheRead"),
      cacheWrite: sum("cacheWrite"),
      total: sum("total"),
    },
  };
}

export function createWebChildActivityTracker(
  options: WebChildActivityTrackerOptions = {},
): WebChildActivityTracker {
  const now = options.now ?? Date.now;
  const timers = options.timers ?? defaultTimers;
  const write = options.write ?? writeWebChildActivity;
  // Keyed by tool call id, or by a per-run sequence for a call without one; Map order is
  // start order.
  const open = new Map<string, RunOpenToolCall>();
  let session: string | undefined;
  let record: WebChildActivityRecord | undefined;
  // The file was not read yet or its read failed: it may keep the counters of the run, so
  // nothing is written over it until a read succeeds, and `record` counts only the events
  // seen since.
  let unread = false;
  let lastWriteAt: number | undefined;
  let timer: unknown;
  const cancelTimer = (): void => {
    if (timer !== undefined) timers.clear(timer);
    timer = undefined;
  };
  /**
   * Reads the recorded activity: the counters of the same run continue, and its tools
   * ended with the runtime that recorded them. False when the file cannot be read now.
   */
  const recover = (sessionId: string): boolean => {
    let recorded: WebChildActivityRecord | undefined;
    try {
      recorded = options.read?.(sessionId);
    } catch (error) {
      options.onReadError?.(error);
      return false;
    }
    unread = false;
    if (!recorded) return true;
    if (!record) record = { ...recorded, openToolCalls: [] };
    else if (record.runId === recorded.runId) record = continueRecorded(record, recorded);
    return true;
  };
  // A pass: the next event or timer is the retry of a file that keeps failing.
  const persist = (): void => filePass(persistNow);
  const persistNow = (): void => {
    cancelTimer();
    if (session === undefined) return;
    if (unread && !recover(session)) {
      // Ordinary events wait for the retry instead of reading the file each.
      lastWriteAt = now();
      timer = timers.set(persist, WEB_CHILD_ACTIVITY_WRITE_MS);
      return;
    }
    if (!record) return;
    record = {
      ...record,
      openToolCalls: [...open.values()].map((call) => ({ ...call })),
    };
    lastWriteAt = now();
    try {
      write(record);
    } catch (error) {
      options.onWriteError?.(error);
      // No later event may come to carry this state to the file.
      timer = timers.set(persist, WEB_CHILD_ACTIVITY_WRITE_MS);
    }
  };
  const closeTool = (event: WebChildEvent): void => {
    if (typeof event.toolCallId === "string" && open.delete(event.toolCallId)) return;
    const byName =
      [...open.entries()].find(
        ([, call]) => call.id === undefined && call.name === event.toolName,
      ) ?? [...open.entries()].find(([, call]) => call.name === event.toolName);
    if (byName) open.delete(byName[0]);
  };
  /** The first runtime or event of the child `sessionId` here: its file is unread. */
  const enter = (sessionId: string): void => {
    if (session === sessionId) return;
    cancelTimer();
    open.clear();
    session = sessionId;
    record = undefined;
    unread = true;
    lastWriteAt = undefined;
  };
  return {
    start(sessionId) {
      enter(sessionId);
      // No tool outlives the runtime that ran it.
      open.clear();
      persist();
    },
    live(recorded) {
      if (!record) return recorded && { ...recorded, openToolCalls: [] };
      const current = {
        ...record,
        openToolCalls: [...open.values()].map((call) => ({ ...call })),
      };
      // An unread file keeps the counters this runtime has not added yet.
      return unread && recorded?.runId === record.runId
        ? continueRecorded(current, recorded)
        : current;
    },
    observe(sessionId, runId, event) {
      const at = now();
      enter(sessionId);
      if (!record || record.runId !== runId) {
        // Another run counts from zero and is written at once; the tools of the previous
        // one ended with it.
        if (record) open.clear();
        lastWriteAt = undefined;
        record = {
          version: 1,
          sessionId,
          runId,
          lastActivityAt: at,
          openToolCalls: [],
          turnCount: 0,
          toolCount: 0,
          tokens: emptyRunActivityTokens(),
        };
      }
      record.lastActivityAt = at;
      let immediate = true;
      if (event.type === "tool_execution_start") {
        const name = typeof event.toolName === "string" ? event.toolName : "tool";
        const id =
          typeof event.toolCallId === "string" && event.toolCallId
            ? event.toolCallId
            : undefined;
        open.set(id ?? `anon#${record.toolCount}`, {
          ...(id ? { id } : {}),
          name,
          startedAt: at,
        });
        record.toolCount += 1;
      } else if (event.type === "tool_execution_end") {
        closeTool(event);
      } else if (
        event.type === "message_end" &&
        (event.message as { role?: unknown } | undefined)?.role === "assistant"
      ) {
        record.turnCount += 1;
        const usage = ((event.message as { usage?: unknown }).usage ?? {}) as Record<
          string,
          unknown
        >;
        const count = (value: unknown): number => (isCount(value) ? value : 0);
        const input = count(usage.input);
        const output = count(usage.output);
        record.tokens = {
          input: record.tokens.input + input,
          output: record.tokens.output + output,
          cacheRead: record.tokens.cacheRead + count(usage.cacheRead),
          cacheWrite: record.tokens.cacheWrite + count(usage.cacheWrite),
          total: record.tokens.total + input + output,
        };
      } else if (event.type === "turn_end") {
        // The end of a turn reaches the file at once, with the tool results of the turn.
      } else if (
        event.type === "agent_end" ||
        event.type === "agent_settled" ||
        event.type === "session_shutdown"
      ) {
        // No tool outlives its run, and a closing runtime leaves its last state on disk.
        open.clear();
      } else {
        immediate = false;
      }
      if (
        immediate ||
        lastWriteAt === undefined ||
        at - lastWriteAt >= WEB_CHILD_ACTIVITY_WRITE_MS
      )
        persist();
      else if (timer === undefined)
        timer = timers.set(persist, WEB_CHILD_ACTIVITY_WRITE_MS - (at - lastWriteAt));
    },
  };
}

const WEB_CHILD_ACTIVITY_TRACKERS_KEY = "pi-subagents.web-child-activity.v1";

/**
 * The trackers of the children, one per child in this process like the registry of
 * children: a runtime opened again continues its counters without reading the file, and
 * a write waiting for its retry outlives the runtime that made it instead of racing a new
 * one.
 */
function webChildActivityTrackers(): Map<string, WebChildActivityTracker> {
  const slot = globalThis as Record<PropertyKey, unknown>;
  const key = Symbol.for(WEB_CHILD_ACTIVITY_TRACKERS_KEY);
  let trackers = slot[key] as Map<string, WebChildActivityTracker> | undefined;
  if (!trackers) {
    trackers = new Map();
    slot[key] = trackers;
  }
  return trackers;
}

/** The tracker of the child `sessionId` in this process, created on first use. */
export function webChildActivityTracker(
  sessionId: string,
  create: () => WebChildActivityTracker,
): WebChildActivityTracker {
  const trackers = webChildActivityTrackers();
  let tracker = trackers.get(sessionId);
  if (!tracker) {
    tracker = create();
    trackers.set(sessionId, tracker);
  }
  return tracker;
}

/**
 * The activity of the child `sessionId` that `status` and `view: "turns"` report: its
 * file with what its runtime in this process saw since, that runtime's alone when the
 * file cannot tell; `error` when the file cannot be read.
 */
export function readLiveWebChildActivity(sessionId: string): {
  record: WebChildActivityRecord | undefined;
  error?: unknown;
} {
  let recorded: WebChildActivityRecord | undefined;
  let failure: { error: unknown } | undefined;
  try {
    recorded = readWebChildActivity(sessionId);
  } catch (error) {
    failure = { error };
  }
  const tracker = webChildActivityTrackers().get(sessionId);
  const record = tracker ? tracker.live(recorded) : recorded;
  return failure ? { record, ...failure } : { record };
}

/**
 * The open tool calls of the child's current run while its runtime is open; none
 * otherwise.
 */
export function webChildOpenToolCalls(
  ledger: Pick<WebChildLedger, "runId">,
  session: RunActivity["session"],
  record: WebChildActivityRecord | undefined,
): RunOpenToolCall[] {
  // A closed runtime runs no tool, whatever a runtime that ended without its shutdown
  // left on disk.
  return record?.runId === ledger.runId && session !== "closed"
    ? record.openToolCalls
    : [];
}

/**
 * The activity `status` reports for a child: the recorded activity of its current run,
 * none yet for a run without events.
 */
export function webChildRunActivity(
  ledger: Pick<WebChildLedger, "runId" | "state">,
  session: RunActivity["session"],
  record: WebChildActivityRecord | undefined,
): RunActivity {
  const current = record?.runId === ledger.runId ? record : undefined;
  const openCalls = webChildOpenToolCalls(ledger, session, record);
  const tool = latestOpenToolCall(openCalls);
  const lastActivityAt = isoTime(current?.lastActivityAt);
  const currentToolStartedAt = isoTime(tool?.startedAt);
  return {
    state: ledger.state,
    ...(session ? { session } : {}),
    ...(lastActivityAt ? { lastActivityAt } : {}),
    ...(tool ? { currentTool: tool.name } : {}),
    ...(currentToolStartedAt ? { currentToolStartedAt } : {}),
    openTools: openCalls.length,
    turnCount: current?.turnCount ?? 0,
    toolCount: current?.toolCount ?? 0,
    tokens: current ? { ...current.tokens } : emptyRunActivityTokens(),
  };
}
