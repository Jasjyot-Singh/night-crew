import { existsSync } from "node:fs";
import { groupIssues } from "../agents/scout.ts";
import { triage, type TriageInput } from "../agents/triage.ts";
import type { PolicyConfig } from "../config.ts";
import { startLogPushes } from "./logPush.ts";
import { loadCheckpoint } from "../state/checkpoints.ts";
import { resetNightCountersIfNewNight, type Ledger } from "../state/ledger.ts";
import { startHeartbeat, type Log } from "../state/logger.ts";
import type { SonarIssue, WorkItem } from "../types.ts";
import { STEPS, TirionUnavailableError, type ItemResult } from "../workflow/issueFlow.ts";

const MINUTE_MS = 60_000;
const SLEEP_SLICE_MS = 1000;
const EXIT_INTERRUPTED = 130;
/** This many items in a row that Tirion could not run means the setup is broken. */
const MAX_UNAVAILABLE_IN_ROW = 3;

export interface Stopper {
  signal: AbortSignal;
  request: (reason: string) => void;
  /** True once a stop was requested or the STOP file exists. */
  shouldStop: () => boolean;
}

export function createStopper(
  log: Log,
  stopFile = "STOP",
  exists: (path: string) => boolean = existsSync,
): Stopper {
  const controller = new AbortController();
  const request = (reason: string): void => {
    if (controller.signal.aborted) return;
    log({ agent: "loop", event: "stop_requested", data: { reason } });
    controller.abort();
  };
  return {
    signal: controller.signal,
    request,
    shouldStop() {
      if (exists(stopFile)) request("STOP file");
      return controller.signal.aborted;
    },
  };
}

interface SignalSource {
  on(signal: NodeJS.Signals, listener: () => void): unknown;
  off(signal: NodeJS.Signals, listener: () => void): unknown;
}

/** The first SIGINT or SIGTERM stops after the current step; the second exits at once. */
export function handleSignals(
  stopper: Stopper,
  source: SignalSource = process,
  exit: (code: number) => void = process.exit,
): () => void {
  let received = 0;
  const listener = (): void => {
    received += 1;
    if (received === 1) stopper.request("signal");
    else exit(EXIT_INTERRUPTED);
  };
  source.on("SIGINT", listener);
  source.on("SIGTERM", listener);
  return () => {
    source.off("SIGINT", listener);
    source.off("SIGTERM", listener);
  };
}

/** The owner's `/pause`: the item in flight is finished, no new one starts. */
export interface Pause {
  isPaused: () => boolean;
  sleep: (ms: number) => Promise<void>;
}

/** What the night remembers from one cycle to the next. */
export interface NightState {
  /** Items in a row that Tirion could not run; a run that works resets it. */
  consecutiveUnavailable: number;
}

export interface CycleDeps {
  night: NightState;
  pause?: Pause;
  ensureClone: () => Promise<void>;
  install: () => Promise<void>;
  scout: () => Promise<SonarIssue[]>;
  isRecentlyChanged: TriageInput["isRecentlyChanged"];
  memoryAdvice?: TriageInput["memoryAdvice"];
  runItem: (item: WorkItem) => Promise<ItemResult>;
  policy: PolicyConfig;
  ledger: Ledger;
  save: () => void;
  log: Log;
  now: () => Date;
  stopper: Stopper;
  /** `startedAt` of the shift the cycle belongs to; the budgets are counted per shift. */
  shiftStart?: string;
}

export interface CycleOptions {
  limit?: number;
  /** Only this work item. */
  item?: string;
  /** No item is started after this time. */
  deadline?: number;
}

export interface CycleSummary {
  queued: number;
  skipped: number;
  ready: number;
  gaveUp: number;
  errors: number;
  stopped?: "budget_reached" | "stopped" | "tirion_unavailable";
}

/** Returns the error when Tirion could not run for this item. */
async function runOne(
  item: WorkItem,
  deps: CycleDeps,
  summary: CycleSummary,
): Promise<string | undefined> {
  try {
    const { status } = await deps.runItem(item);
    if (status === "ready") summary.ready += 1;
    else if (status === "gave_up") summary.gaveUp += 1;
    else summary.stopped = status;
  } catch (error) {
    // Its checkpoint stays, so a later cycle resumes it; the other items still get their turn.
    summary.errors += 1;
    const message = error instanceof Error ? error.message : String(error);
    deps.log({ agent: "loop", event: "item_error", level: "warn", item: item.id, data: { error: message } });
    if (error instanceof TirionUnavailableError) return message;
  }
  return undefined;
}

async function holdWhilePaused(deps: CycleDeps, deadline: number): Promise<void> {
  const { pause, stopper, now } = deps;
  while (pause?.isPaused() && !stopper.shouldStop() && now().getTime() < deadline) {
    await pause.sleep(SLEEP_SLICE_MS);
  }
}

/** Alerts once per streak; while it lasts, a cycle stops at its first failing item. */
function countUnavailable(error: string, deps: CycleDeps, summary: CycleSummary): void {
  deps.night.consecutiveUnavailable += 1;
  const inRow = deps.night.consecutiveUnavailable;
  if (inRow < MAX_UNAVAILABLE_IN_ROW) return;
  summary.stopped = "tirion_unavailable";
  if (inRow === MAX_UNAVAILABLE_IN_ROW) {
    deps.log({ agent: "loop", event: "tirion_unavailable", level: "error", data: { error } });
  }
}

async function runQueue(
  items: WorkItem[],
  deps: CycleDeps,
  summary: CycleSummary,
  deadline: number,
): Promise<void> {
  for (const item of items) {
    await holdWhilePaused(deps, deadline);
    if (deps.stopper.shouldStop() || deps.now().getTime() >= deadline) return;
    const error = await runOne(item, deps, summary);
    if (error !== undefined) countUnavailable(error, deps, summary);
    if (summary.stopped) return;
  }
}

export async function runCycle(deps: CycleDeps, options: CycleOptions = {}): Promise<CycleSummary> {
  const { limit = Infinity, deadline = Infinity } = options;
  resetNightCountersIfNewNight(deps.ledger, deps.now(), deps.shiftStart);
  deps.save();
  await deps.ensureClone();
  await deps.install();
  const items = groupIssues(await deps.scout(), deps.policy.maxIssuesPerItem);
  const { queue, skipped } = await triage({ ...deps, items });
  for (const { item, reason } of skipped) {
    deps.log({ agent: "triage", event: "skipped", item: item.id, data: { reason } });
  }
  const summary: CycleSummary = {
    queued: queue.length,
    skipped: skipped.length,
    ready: 0,
    gaveUp: 0,
    errors: 0,
  };
  const selected = queue.filter((item) => !options.item || item.id === options.item);
  await runQueue(selected.slice(0, limit), deps, summary, deadline);
  deps.log({ agent: "loop", event: "cycle_done", data: { ...summary } });
  return summary;
}

/** Logs the items a previous process left unfinished. */
export function reportRestart(
  ledger: Ledger,
  log: Log,
  checkpointDir: (itemId: string) => string,
): void {
  for (const entry of Object.values(ledger.entries)) {
    if (entry.status !== "in_progress") continue;
    const completed = loadCheckpoint(checkpointDir(entry.id))?.checkpoint.completedNodeIds ?? [];
    const lastStep = STEPS.findLast((id) => completed.includes(id)) ?? "none";
    log({ agent: "loop", event: "restart_detected", item: entry.id, data: { lastStep } });
  }
}

export interface NightDeps {
  cycle: (options: CycleOptions) => Promise<CycleSummary>;
  ledger: Ledger;
  log: Log;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  stopper: Stopper;
  /** The same object the cycles get, for the heartbeat. */
  night: NightState;
  checkpointDir: (itemId: string) => string;
  loop: {
    cycleMinutes: number;
    heartbeatMinutes: number;
    itemsPerCycle: number;
    pushLogsMinutes?: number;
  };
  isPaused?: () => boolean;
  /** Commits and pushes the logs; must not throw. */
  pushLogs?: () => Promise<void>;
  /** Writes and sends the morning report once the shift is over. */
  report?: () => Promise<void>;
}

async function guardedReport({ report, log }: NightDeps): Promise<void> {
  try {
    await report?.();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log({ agent: "reporter", event: "report_failed", level: "warn", data: { error: message } });
  }
}

function statusCounts(ledger: Ledger): Record<string, number> {
  const { tirionCalls, prsOpened } = ledger.counters;
  const counts: Record<string, number> = { tirionCalls, prsOpened };
  for (const { status } of Object.values(ledger.entries)) counts[status] = (counts[status] ?? 0) + 1;
  return counts;
}

/** Sleeps in slices so that a stop request is noticed soon. */
async function sleepUntil(deps: NightDeps, wakeAt: number): Promise<void> {
  while (!deps.stopper.shouldStop()) {
    const left = wakeAt - deps.now().getTime();
    if (left <= 0) return;
    await deps.sleep(Math.min(left, SLEEP_SLICE_MS));
  }
}

/** Returns how many items are left in the queue, or nothing when the cycle failed. */
async function guardedCycle(deps: NightDeps, deadline: number): Promise<number | undefined> {
  try {
    const limit = deps.loop.itemsPerCycle;
    const { queued, ready, gaveUp } = await deps.cycle({ limit, deadline });
    return queued - ready - gaveUp;
  } catch (error) {
    // For example the network is down: try again next cycle.
    const message = error instanceof Error ? error.message : String(error);
    deps.log({ agent: "loop", event: "cycle_failed", level: "error", data: { error: message } });
    return undefined;
  }
}

export interface NightOptions {
  hours: number;
  /** When the shift ends, if it is not `hours` from now. */
  endsAt?: string;
  /** The shift was started by an earlier process. */
  resumed?: boolean;
}

export async function runNight(deps: NightDeps, options: NightOptions): Promise<void> {
  const { log, ledger, loop, night } = deps;
  const { hours, endsAt, resumed } = options;
  const deadline = endsAt ? Date.parse(endsAt) : deps.now().getTime() + hours * 60 * MINUTE_MS;
  if (resumed) log({ agent: "loop", event: "shift_resumed", data: { endsAt } });
  else log({ agent: "loop", event: "shift_start", data: { hours } });
  reportRestart(ledger, log, deps.checkpointDir);
  // For the heartbeat: what the last cycle left, and when the next one is due.
  let queued: number | undefined;
  let nextCycleAt: string | undefined;
  const stopHeartbeat = startHeartbeat(log, loop.heartbeatMinutes * MINUTE_MS, () => ({
    ...statusCounts(ledger),
    queued,
    nextCycleAt,
    ...(night.consecutiveUnavailable > 0
      ? { consecutiveUnavailable: night.consecutiveUnavailable }
      : {}),
    ...(deps.isPaused?.() ? { state: "paused" } : {}),
  }));
  const { pushLogs } = deps;
  const everyMs = pushLogs ? (loop.pushLogsMinutes ?? 0) * MINUTE_MS : 0;
  const stopLogPushes = startLogPushes(async () => pushLogs?.(), everyMs);
  try {
    while (!deps.stopper.shouldStop() && deps.now().getTime() < deadline) {
      const nextAt = deps.now().getTime() + loop.cycleMinutes * MINUTE_MS;
      nextCycleAt = new Date(nextAt).toISOString();
      queued = (await guardedCycle(deps, deadline)) ?? queued;
      await sleepUntil(deps, Math.min(nextAt, deadline));
    }
  } finally {
    stopHeartbeat();
    log({ agent: "loop", event: "shift_end", data: statusCounts(ledger) });
    await guardedReport(deps);
    // Last, so that the report and the end of the shift are pushed too.
    await stopLogPushes();
  }
}
