import type { LogRecord } from "../agents/reporter.ts";
import { levelOf, type TrustLevel } from "../agents/trust.ts";
import type { Config } from "../config.ts";
import type { Ledger } from "../state/ledger.ts";
import type { RuleStats } from "../state/memory.ts";
import type { Shift } from "../state/shift.ts";
import { isDone, STEPS, type ItemStatus, type LedgerEntry, type StepId } from "../types.ts";
import { leftAfterCycle, ruleName, sentence, type SentenceContext } from "./sentences.ts";

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const MAX_EVENTS = 60;
const MAX_MESSAGE = 200;
const NEXT_UP = 3;
const LIFECYCLE = new Set(["shift_start", "shift_resumed", "shift_end"]);
const INCIDENTS = new Set(["restart_detected", "resume", "shift_resumed"]);
const OUTCOMES = new Set(["item_ready", "attempt_failed"]);
const GATE_PASSED = new Set<ItemStatus>(["ready", "merged", "rejected"]);

export type RuleMemory = RuleStats & { rule: string };

export interface DashboardInput {
  ledger: Ledger;
  /** Oldest first, as `readEvents` returns them. */
  events: LogRecord[];
  /** Corrupt log lines that were left out of `events`. */
  skippedLines?: number;
  shift: Shift | undefined;
  memoryStats: RuleMemory[];
  now: Date;
  budgets: Config["budgets"];
  heartbeatMinutes: number;
  paused: boolean;
  /** The STOP file exists. */
  stopped: boolean;
  /** The target repository and its SonarQube project. */
  links?: DashboardLinks;
}

export interface DashboardLinks {
  repoUrl: string;
  sonarUrl: string;
}

export interface DashboardItem {
  id: string;
  rule: string;
  ruleName: string;
  file: string;
  status: ItemStatus;
  /** The quality gate of the pull request, when it is known. */
  gate: "OK" | "ERROR" | null;
  attempts: number;
  trustScore: number | null;
  trustLevel: TrustLevel | null;
  trustReasons: string[];
  /** The pull request became ready in the current shift. */
  thisShift: boolean;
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
  ruleName: string;
  stepStartedAt: string | null;
  attempt: number;
}

export interface TimelineEvent {
  time: string;
  agent: string;
  event: string;
  level: string;
  item: string | null;
  step: number | null;
  message: string;
  /** A short sentence for people. */
  text: string;
  /** The item as rule short name and file. */
  subject: string | null;
}

function detail({ message, data }: LogRecord): string {
  const pairs = Object.entries(data ?? {}).map(
    ([key, value]) => `${key}=${typeof value === "string" ? value : JSON.stringify(value)}`,
  );
  return (message ?? pairs.join(" ")).slice(0, MAX_MESSAGE);
}

function sentenceContext({ ledger, budgets, shift }: DashboardInput): SentenceContext {
  const subject = (id: string): string => {
    const entry = ledger.entries[id];
    return entry ? `${ruleName(entry.rule)} · ${entry.file}` : id;
  };
  return { subject, maxAttempts: budgets.maxAttempts, endsAt: shift?.endsAt ?? null };
}

function timelineEvent(record: LogRecord, context: SentenceContext): TimelineEvent {
  const { ts, agent, event, level = "info", item = null, step = null } = record;
  const texts = { message: detail(record), text: sentence(record, context) };
  const subject = item === null ? null : context.subject(item);
  return { time: ts, agent, event, level, item, step, subject, ...texts };
}

/** When the shift stopped counting: its `shift_end`, else now but never after its planned end. */
function shiftClock(events: LogRecord[], shift: Shift | undefined, now: Date) {
  const last = events.findLast((e) => LIFECYCLE.has(e.event));
  const finished = last?.event === "shift_end" ? Date.parse(last.ts) : undefined;
  const planned = shift ? Date.parse(shift.endsAt) : Infinity;
  return {
    // A clock that runs ahead must not add hours that have not passed.
    until: Math.min(finished ?? now.getTime(), now.getTime(), planned),
    ended: finished !== undefined || now.getTime() >= planned,
  };
}

function shiftData({ events, shift, now, paused, stopped }: DashboardInput) {
  const first = events.find((e) => e.event === "shift_start") ?? events[0];
  const started = shift?.startedAt ?? first?.ts ?? null;
  const { until, ended } = shiftClock(events, shift, now);
  const elapsed = started === null ? 0 : Math.max(0, until - Date.parse(started));
  const ends = shift?.endsAt ?? null;
  const planned = started === null || ends === null ? null : Date.parse(ends) - Date.parse(started);
  return {
    started,
    ends,
    until: started === null ? null : new Date(until).toISOString(),
    plannedHours: planned === null ? null : planned / HOUR_MS,
    hoursUnattended: elapsed / HOUR_MS,
    paused,
    stopped,
    ended,
  };
}

type ShiftData = ReturnType<typeof shiftData>;

/** The longest silence from the shift start over the beats to its end (its last beat once over). */
function longestGapMinutes(beats: string[], shift: ShiftData): number {
  const times = beats.map((beat) => Date.parse(beat));
  const over = shift.ended || shift.stopped;
  if (shift.started !== null) times.unshift(Date.parse(shift.started));
  if (!over && shift.until !== null) times.push(Date.parse(shift.until));
  const gaps = times.slice(1).map((time, i) => time - times[i]);
  return Math.round(Math.max(0, ...gaps) / MINUTE_MS);
}

function heartbeatData(beats: string[], input: DashboardInput, shift: ShiftData) {
  const { heartbeatMinutes: intervalMinutes, now } = input;
  const last = beats.at(-1) ?? null;
  const alive = last !== null && now.getTime() - Date.parse(last) <= 2 * intervalMinutes * MINUTE_MS;
  return { intervalMinutes, last, alive, longestGapMinutes: longestGapMinutes(beats, shift) };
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

function gateOf(status: ItemStatus, lastReason: string | null): DashboardItem["gate"] {
  if (GATE_PASSED.has(status)) return "OK";
  return lastReason?.startsWith("quality gate") ? "ERROR" : null;
}

function itemData(entry: LedgerEntry, readyThisShift: ReadonlySet<string>): DashboardItem {
  const { id, rule, file, status, attempts, pr, prUrl, reason } = entry;
  const lastReason = reason ?? attempts.findLast((a) => a.reason)?.reason ?? null;
  const score = entry.trustScore ?? null;
  return {
    id,
    rule,
    ruleName: ruleName(rule),
    file,
    status,
    gate: gateOf(status, lastReason),
    attempts: attempts.length,
    trustScore: score,
    trustLevel: score === null ? null : (entry.trustLevel ?? levelOf(score)),
    trustReasons: entry.trustReasons ?? [],
    thisShift: readyThisShift.has(id),
    pr: pr ?? null,
    prUrl: prUrl ?? null,
    lastReason,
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
  const open = entry.attempts.find((a) => a.endedAt === undefined);
  return {
    id,
    rule,
    ruleName: ruleName(rule),
    file,
    step: STEPS[stepNumber - 1] ?? null,
    stepNumber,
    stepStartedAt: stepped?.ts ?? null,
    attempt: open?.n ?? entry.attempts.length + 1,
  };
}

/** Heartbeats and checkpoints are noise, the Now card shows steps, `triage_done` counts skips. */
const OFF_TIMELINE = new Set(["heartbeat", "checkpoint", "step"]);

function onTimeline({ agent, event }: LogRecord): boolean {
  if (OFF_TIMELINE.has(event)) return false;
  return !(agent === "triage" && event === "skipped");
}

function incident(record: LogRecord, context: SentenceContext) {
  const { ts, event, item = null } = record;
  return { time: ts, event, item, text: sentence(record, context) };
}

/** One point per item that became ready, with the running number of them. */
function readySeries(events: LogRecord[]) {
  const seen = new Map<string, LogRecord>();
  for (const record of events) {
    const item = record.item ?? "";
    if (record.event === "item_ready" && !seen.has(item)) seen.set(item, record);
  }
  return [...seen].map(([item, { ts, data }], index) => {
    const pr = typeof data?.pr === "number" ? data.pr : null;
    return { time: ts, count: index + 1, item, pr };
  });
}

/** Passed and failed attempts for every started hour of the shift. */
function activityByHour(events: LogRecord[], { started, until }: ShiftData) {
  if (started === null || until === null) return [];
  const start = Date.parse(started);
  const length = Math.max(1, Math.ceil((Date.parse(until) - start) / HOUR_MS));
  const hours = Array.from({ length }, (_, i) => {
    return { time: new Date(start + i * HOUR_MS).toISOString(), passed: 0, failed: 0 };
  });
  for (const { ts, event } of events.filter((e) => OUTCOMES.has(e.event))) {
    const index = Math.floor((Date.parse(ts) - start) / HOUR_MS);
    const hour = hours[Math.min(length - 1, Math.max(0, index))];
    hour[event === "item_ready" ? "passed" : "failed"] += 1;
  }
  return hours;
}

/** Whether each item's first attempt of the shift passed, in the order they ended. */
function firstOutcomes(events: LogRecord[]): Map<string, boolean> {
  const first = new Map<string, boolean>();
  for (const { event, item = "" } of events) {
    if (OUTCOMES.has(event) && !first.has(item)) first.set(item, event === "item_ready");
  }
  return first;
}

/** The rounded mean; `null` of nothing. */
function mean(values: number[]): number | null {
  if (values.length === 0) return null;
  return Math.round(values.reduce((sum, value) => sum + value, 0) / values.length);
}

/** The hours unattended at the start, after every full hour and now; it only goes up. */
function hoursTrend({ started, until }: ShiftData) {
  if (started === null || until === null) return [];
  const start = Date.parse(started);
  const elapsed = Math.max(0, Date.parse(until) - start);
  const marks = Array.from({ length: Math.ceil(elapsed / HOUR_MS) }, (_, i) => i * HOUR_MS);
  return [...marks, elapsed].map((ms) => ({
    time: new Date(start + ms).toISOString(),
    hours: ms / HOUR_MS,
  }));
}

function kpiData(
  { events, ledger, now }: DashboardInput,
  series: ReturnType<typeof readySeries>,
  shift: ShiftData,
) {
  const first = firstOutcomes(events);
  const firstTries = [...first].flatMap(([item, passed]) => {
    const pr = ledger.entries[item]?.pr;
    return pr ? [{ pr, passed }] : [];
  });
  const trustScores = series.flatMap(({ item, pr }) => {
    const score = ledger.entries[item]?.trustScore ?? null;
    return score === null ? [] : [{ pr, score }];
  });
  const trustCounts: Record<TrustLevel, number> = { high: 0, medium: 0, low: 0 };
  for (const { score } of trustScores) trustCounts[levelOf(score)] += 1;
  const hourAgo = now.getTime() - HOUR_MS;
  return {
    ready: series.length,
    readyLastHour: series.filter((point) => Date.parse(point.time) > hourAgo).length,
    firstPassRate: mean([...first.values()].map((passed) => (passed ? 100 : 0))),
    firstTries,
    hoursTrend: hoursTrend(shift),
    retriesFixed: series.filter(({ item }) => first.get(item) === false).length,
    averageTrust: mean(trustScores.map(({ score }) => score)),
    trustScores,
    trustCounts,
  };
}

/** What the last heartbeat said about the loop; else what the last cycle left in the queue. */
function cycleData(beat: LogRecord | undefined, events: LogRecord[]) {
  const { nextCycleAt, queued } = beat?.data ?? {};
  const cycle = events.findLast((e) => e.event === "cycle_done");
  const left = cycle ? leftAfterCycle(cycle) : null;
  return {
    nextCycleAt: typeof nextCycleAt === "string" ? nextCycleAt : null,
    queued: typeof queued === "number" ? queued : left,
  };
}

type Queued = Pick<LedgerEntry, "id" | "rule" | "file">;

/** The first items of the last triage queue that are not finished; else the ledger's queued ones. */
function nextUp({ entries }: Ledger, events: LogRecord[]) {
  const listed = events.findLast((e) => e.event === "triage_done")?.data?.next;
  const queue: Queued[] = Array.isArray(listed)
    ? (listed as Queued[])
    : Object.values(entries).filter((e) => e.status === "queued");
  return queue
    .filter(({ id }) => !isDone(entries[id]?.status))
    .slice(0, NEXT_UP)
    .map(({ rule, file }) => ({ ruleName: ruleName(rule), file }));
}

/** Everything the dashboard shows, as one JSON object. */
export function dashboardData(input: DashboardInput) {
  const { ledger, events, now, budgets, memoryStats } = input;
  const entries = Object.values(ledger.entries);
  const beats = events.filter((e) => e.event === "heartbeat");
  const heartbeats = beats.map((e) => e.ts);
  const { tirionCalls, prsOpened } = ledger.counters;
  const shift = shiftData(input);
  const since = shift.started === null ? -Infinity : Date.parse(shift.started);
  const series = readySeries(events.filter((e) => Date.parse(e.ts) >= since));
  const readyThisShift = new Set(series.map(({ item }) => item));
  const cycle = cycleData(beats.at(-1), events);
  const counts = statusCounts(entries);
  const context = sentenceContext(input);
  return {
    now: now.toISOString(),
    shift,
    links: input.links ?? null,
    heartbeat: heartbeatData(heartbeats, input, shift),
    readySeries: series,
    activityByHour: activityByHour(events, shift),
    kpis: kpiData(input, series, shift),
    skippedLines: input.skippedLines ?? 0,
    ...cycle,
    nextUp: nextUp(ledger, events),
    counters: {
      tirionCalls,
      tirionBudget: budgets.tirionCallsPerNight,
      prs: prsOpened,
      prBudget: budgets.prsPerNight,
    },
    // The ledger only knows items that were started, so the loop's own count wins.
    statusCounts: { ...counts, queued: cycle.queued ?? counts.queued },
    steps: [...STEPS],
    current: currentItem(entries, events),
    items: entries.map((entry) => itemData(entry, readyThisShift)),
    events: events
      .filter(onTimeline)
      .slice(-MAX_EVENTS)
      .reverse()
      .map((record) => timelineEvent(record, context)),
    heartbeats,
    restarts: events.filter((e) => INCIDENTS.has(e.event)).map((record) => incident(record, context)),
    memory: memoryStats,
  };
}

export type DashboardData = ReturnType<typeof dashboardData>;
