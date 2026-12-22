import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { writeTextAtomic, type Ledger } from "../state/ledger.ts";
import { localDate, type LogEvent } from "../state/logger.ts";
import { within } from "../state/safePath.ts";
import type { ItemStatus, LedgerEntry } from "../types.ts";
import { costLine } from "../workflow/receipt.ts";

const HOUR_MS = 3_600_000;
/** Longer than a shift, so that restarts do not cut the night short. */
const NIGHT_MS = 16 * HOUR_MS;
const MAX_ERRORS = 10;
const MAX_DETAIL = 200;

/** A log event as it is stored in `runs/*.jsonl`. */
export interface LogRecord extends LogEvent {
  ts: string;
}

function parseLine(line: string): LogRecord | undefined {
  try {
    const record = JSON.parse(line) as Partial<LogRecord> | null;
    const valid = typeof record?.event === "string" && !Number.isNaN(Date.parse(record.ts ?? ""));
    return valid ? (record as LogRecord) : undefined;
  } catch {
    // A line cut off by a killed process is expected; the report skips it.
    return undefined;
  }
}

export interface RunLog {
  events: LogRecord[];
  /** Lines of any run file that hold no event. */
  corrupt: number;
}

/** The events of every run file at or after `since`, oldest first, and what had to be skipped. */
export function readRunLog(dir: string, since: Date): RunLog {
  if (!existsSync(dir)) return { events: [], corrupt: 0 };
  const parsed = readdirSync(dir)
    .filter((name) => name.endsWith(".jsonl"))
    .flatMap((name) => readFileSync(join(dir, name), "utf8").split("\n"))
    .filter((line) => line.trim() !== "")
    .map(parseLine);
  const records = parsed.filter((record) => record !== undefined);
  const events = records
    .filter((record) => Date.parse(record.ts) >= since.getTime())
    .sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  return { events, corrupt: parsed.length - records.length };
}

export const readEvents = (dir: string, since: Date): LogRecord[] => readRunLog(dir, since).events;

/** The earliest `shift_start` of the last 16 hours, else 16 hours ago. */
export function defaultSince(dir: string, now: Date): Date {
  const nightAgo = new Date(now.getTime() - NIGHT_MS);
  const start = readEvents(dir, nightAgo).find((e) => e.event === "shift_start");
  return start ? new Date(start.ts) : nightAgo;
}

const pad = (n: number): string => String(n).padStart(2, "0");

function stamp(ts: string): string {
  const date = new Date(ts);
  return `${localDate(date)} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

const text = (value: unknown): string =>
  String(value ?? "unknown")
    .replace(/\s+/g, " ")
    .slice(0, MAX_DETAIL);

const list = (lines: string[]): string[] => (lines.length > 0 ? lines : ["- none"]);

function longestGap(beats: LogRecord[]): string {
  if (beats.length < 2) return "n/a";
  const gaps = beats.slice(1).map((beat, i) => Date.parse(beat.ts) - Date.parse(beats[i].ts));
  return `${(Math.max(...gaps) / 60_000).toFixed(1)} min`;
}

function shiftLines(events: LogRecord[]): string[] {
  const first = events.find((e) => e.event === "shift_start") ?? events[0];
  const last = events.at(-1);
  if (!first || !last) return ["- no log events in this window"];
  const hours = (Date.parse(last.ts) - Date.parse(first.ts)) / HOUR_MS;
  const beats = events.filter((e) => e.event === "heartbeat");
  return [
    `- Window: ${stamp(first.ts)} to ${stamp(last.ts)}`,
    `- Unattended: ${hours.toFixed(1)} h`,
    `- Heartbeats: ${beats.length}, longest gap ${longestGap(beats)}`,
  ];
}

function incidentLine(event: LogRecord): string | undefined {
  const at = `- ${stamp(event.ts)}`;
  if (event.event === "restart_detected") {
    return `${at} restart: ${event.item} (last step: ${text(event.data?.lastStep)})`;
  }
  if (event.event === "resume") return `${at} ${event.item} ${text(event.data?.message)}`;
  if (event.agent !== "drill" || event.event === "drill_ignored") return undefined;
  return `${at} drill ${event.event}: ${event.item} ${event.message ?? ""}`.trimEnd();
}

interface Items {
  ready: LedgerEntry[];
  gaveUp: LedgerEntry[];
  unfinished: LedgerEntry[];
}

/** Finished items count only when they finished in this window; unfinished ones always do. */
function sortItems(ledger: Ledger, events: LogRecord[]): Items {
  const first = events.find((e) => e.event === "shift_start") ?? events[0];
  const start = first ? Date.parse(first.ts) : Infinity;
  const entries = Object.values(ledger.entries);
  const finished = (...statuses: ItemStatus[]) =>
    entries.filter((e) => statuses.includes(e.status) && Date.parse(e.updatedAt) >= start);
  return {
    ready: finished("ready", "merged", "rejected"),
    gaveUp: finished("gave_up"),
    unfinished: entries.filter((e) => e.status === "queued" || e.status === "in_progress"),
  };
}

function readyLine(e: LedgerEntry): string {
  const decided = e.status === "ready" ? "" : `, ${e.status}`;
  return `- ${e.rule} in ${e.file}: ${e.prUrl ?? "no PR link"} (${e.attempts.length} attempt(s)${decided})`;
}

/** What the last triage queued and the night has not finished since. */
function queueLine(events: LogRecord[]): string[] {
  const index = events.findLastIndex((e) => e.event === "triage_done");
  if (index < 0) return [];
  const done = events
    .slice(index)
    .filter((e) => e.event === "item_ready" || e.event === "gave_up").length;
  const left = Math.max(0, Number(events[index].data?.queued ?? 0) - done);
  return [`- ${left} work item(s) of the last triage queue not finished`];
}

function tirionLines(events: LogRecord[]): string[] {
  const messages = events.filter((e) => e.event === "tirion_done").map((e) => e.message ?? "");
  const calls = `- Calls: ${messages.length}`;
  if (messages.length === 0) return [calls];
  const costs = messages.flatMap((m) => /est\. \$(\d+(?:\.\d+)?)/.exec(m)?.[1] ?? []).map(Number);
  const total = costs.length > 0 ? costs.reduce((sum, cost) => sum + cost, 0) : undefined;
  const subscription = messages.some((m) => m.includes("(subscription, not billed)"));
  const unknown = messages.length - costs.length;
  const note = unknown > 0 ? [`- ${unknown} call(s) reported no estimate`] : [];
  return [calls, `- ${costLine(total, subscription)}`, ...note];
}

const isError = (e: LogRecord): boolean => e.level === "error" || e.event === "item_error";

function errorLines(errors: LogRecord[]): string[] {
  const hidden = errors.length - MAX_ERRORS;
  const lines = errors.slice(-MAX_ERRORS).map((e) => {
    const where = e.item ? ` ${e.item}` : "";
    return `- ${stamp(e.ts)} ${e.event}${where}: ${text(e.data?.error)}`;
  });
  return hidden > 0 ? [`- ${hidden} earlier error(s) not listed`, ...lines] : lines;
}

export interface ReportInput {
  ledger: Ledger;
  events: LogRecord[];
  now: Date;
}

/** The morning report as markdown. */
export function buildReport({ ledger, events, now }: ReportInput): string {
  const { ready, gaveUp, unfinished } = sortItems(ledger, events);
  const errors = events.filter(isError);
  const calls = events.filter((e) => e.event === "tirion_done").length;
  const section = (title: string, lines: string[]) => ["", `## ${title}`, ...lines];
  return [
    `# 🌙 Night Crew morning report, ${localDate(now)}`,
    `${ready.length} PR(s) ready, ${gaveUp.length} gave up, ${calls} Tirion call(s), ${errors.length} error(s)`,
    ...section("Shift", shiftLines(events)),
    ...section("Restarts and drills", list(events.map(incidentLine).filter((l) => l !== undefined))),
    ...section("Ready pull requests", list(ready.map(readyLine))),
    ...section("Gave up", list(gaveUp.map((e) => `- ${e.id}: ${text(e.reason)}`))),
    ...section(
      "Still queued",
      list([...queueLine(events), ...unfinished.map((e) => `- ${e.id} (${e.status})`)]),
    ),
    ...section("Tirion", tirionLines(events)),
    ...section("Errors", list(errorLines(errors))),
    "",
  ].join("\n");
}

export interface PublishReportInput {
  ledger: Ledger;
  now: Date;
  since?: Date;
  /** Sends the report when given. */
  send?: (report: string) => Promise<boolean>;
  runsDir?: string;
  reportsDir?: string;
}

/** Writes `reports/<local date>.md` and optionally sends it. */
export async function publishReport(
  input: PublishReportInput,
): Promise<{ path: string; delivered: boolean }> {
  const { ledger, now, send, runsDir = "runs", reportsDir = "reports" } = input;
  const events = readEvents(runsDir, input.since ?? defaultSince(runsDir, now));
  const report = buildReport({ ledger, events, now });
  const path = within(reportsDir, `${localDate(now)}.md`);
  writeTextAtomic(path, report);
  const delivered = send ? await send(report) : false;
  return { path, delivered };
}
