import type { LogRecord } from "../agents/reporter.ts";
import { levelOf, type TrustLevel } from "../agents/trust.ts";
import type { Config } from "../config.ts";
import type { Ledger } from "../state/ledger.ts";
import type { RuleStats } from "../state/memory.ts";
import type { Shift } from "../state/shift.ts";
import { STEPS, type ItemStatus, type LedgerEntry, type StepId } from "../types.ts";

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const MAX_EVENTS = 60;
const MAX_MESSAGE = 200;
const LIFECYCLE = new Set(["shift_start", "shift_resumed", "shift_end"]);
const INCIDENTS = new Set(["restart_detected", "resume", "shift_resumed"]);

export type RuleMemory = RuleStats & { rule: string };

export interface DashboardInput {
  ledger: Ledger;
  /** Oldest first, as `readEvents` returns them. */
  events: LogRecord[];
  shift: Shift | undefined;
  memoryStats: RuleMemory[];
  now: Date;
  budgets: Config["budgets"];
  heartbeatMinutes: number;
  paused: boolean;
  /** The STOP file exists. */
  stopped: boolean;
}

export interface DashboardItem {
  id: string;
  rule: string;
  file: string;
  status: ItemStatus;
  attempts: number;
  trustScore: number | null;
  trustLevel: TrustLevel | null;
  pr: number | null;
  prUrl: string | null;
  lastReason: string | null;
}

export interface CurrentItem {
  id: string;
  rule: string;
  file: string;
  /** `null` when the window has no step of this item. */
  step: StepId | null;
  /** 1 to 6; 0 when unknown. */
  stepNumber: number;
}

export interface TimelineEvent {
  time: string;
  agent: string;
  event: string;
  level: string;
  item: string | null;
  step: number | null;
  message: string;
}

function detail({ message, data }: LogRecord): string {
  const pairs = Object.entries(data ?? {}).map(
    ([key, value]) => `${key}=${typeof value === "string" ? value : JSON.stringify(value)}`,
  );
  return (message ?? pairs.join(" ")).slice(0, MAX_MESSAGE);
}

function timelineEvent(record: LogRecord): TimelineEvent {
  const { ts, agent, event, level = "info", item = null, step = null } = record;
  return { time: ts, agent, event, level, item, step, message: detail(record) };
}

/** When the shift stopped counting: its `shift_end`, else now but never after its planned end. */
function shiftClock(events: LogRecord[], shift: Shift | undefined, now: Date) {
  const last = events.findLast((e) => LIFECYCLE.has(e.event));
  const finished = last?.event === "shift_end" ? Date.parse(last.ts) : undefined;
  const planned = shift ? Date.parse(shift.endsAt) : Infinity;
  return {
    until: finished ?? Math.min(now.getTime(), planned),
    ended: finished !== undefined || now.getTime() >= planned,
  };
}

function shiftData({ events, shift, now, paused, stopped }: DashboardInput) {
  const first = events.find((e) => e.event === "shift_start") ?? events[0];
  const started = shift?.startedAt ?? first?.ts ?? null;
  const { until, ended } = shiftClock(events, shift, now);
  const elapsed = started === null ? 0 : Math.max(0, until - Date.parse(started));
  return {
    started,
    ends: shift?.endsAt ?? null,
    hoursUnattended: elapsed / HOUR_MS,
    paused,
    stopped,
    ended,
  };
}

function heartbeatData(beats: string[], intervalMinutes: number, now: Date) {
  const last = beats.at(-1) ?? null;
  const alive = last !== null && now.getTime() - Date.parse(last) <= 2 * intervalMinutes * MINUTE_MS;
  return { intervalMinutes, last, alive };
}

function statusCounts(entries: LedgerEntry[]): Record<ItemStatus, number> {
  const counts: Record<ItemStatus, number> = {
    queued: 0,
    in_progress: 0,
    ready: 0,
    merged: 0,
    rejected: 0,
    gave_up: 0,
    skipped: 0,
  };
  for (const { status } of entries) counts[status] += 1;
  return counts;
}

function itemData(entry: LedgerEntry): DashboardItem {
  const { id, rule, file, status, attempts, trustScore, pr, prUrl, reason } = entry;
  return {
    id,
    rule,
    file,
    status,
    attempts: attempts.length,
    trustScore: trustScore ?? null,
    trustLevel: trustScore === undefined ? null : levelOf(trustScore),
    pr: pr ?? null,
    prUrl: prUrl ?? null,
    lastReason: reason ?? attempts.findLast((a) => a.reason)?.reason ?? null,
  };
}

/** The in-progress item that stepped last, else the one the ledger changed last. */
function currentItem(entries: LedgerEntry[], events: LogRecord[]): CurrentItem | null {
  const running = new Map(entries.filter((e) => e.status === "in_progress").map((e) => [e.id, e]));
  const stepped = events.findLast((e) => e.event === "step" && running.has(e.item ?? ""));
  const latest = [...running.values()].sort((a, b) => a.updatedAt.localeCompare(b.updatedAt)).at(-1);
  const entry = running.get(stepped?.item ?? "") ?? latest;
  if (!entry) return null;
  const { id, rule, file } = entry;
  const stepNumber = stepped?.step ?? 0;
  return { id, rule, file, step: STEPS[stepNumber - 1] ?? null, stepNumber };
}

/** Heartbeats and checkpoints are noise; `triage_done` counts what triage skipped. */
function onTimeline({ agent, event }: LogRecord): boolean {
  if (event === "heartbeat" || event === "checkpoint") return false;
  return !(agent === "triage" && event === "skipped");
}

function incident(record: LogRecord) {
  const { ts, event, item = null } = record;
  return { time: ts, event, item, detail: detail(record) };
}

/** Everything the dashboard shows, as one JSON object. */
export function dashboardData(input: DashboardInput) {
  const { ledger, events, now, budgets, memoryStats } = input;
  const entries = Object.values(ledger.entries);
  const heartbeats = events.filter((e) => e.event === "heartbeat").map((e) => e.ts);
  const { tirionCalls, prsOpened } = ledger.counters;
  return {
    now: now.toISOString(),
    shift: shiftData(input),
    heartbeat: heartbeatData(heartbeats, input.heartbeatMinutes, now),
    counters: {
      tirionCalls,
      tirionBudget: budgets.tirionCallsPerNight,
      prs: prsOpened,
      prBudget: budgets.prsPerNight,
    },
    statusCounts: statusCounts(entries),
    steps: [...STEPS],
    current: currentItem(entries, events),
    items: entries.map(itemData),
    events: events
      .filter(onTimeline)
      .slice(-MAX_EVENTS)
      .reverse()
      .map(timelineEvent),
    heartbeats,
    restarts: events.filter((e) => INCIDENTS.has(e.event)).map(incident),
    memory: memoryStats,
  };
}

export type DashboardData = ReturnType<typeof dashboardData>;
