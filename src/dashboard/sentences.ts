/** Plain English for the run log: what the timeline and the restart list show. */
import type { LogRecord } from "../agents/reporter.ts";
import { STEPS } from "../types.ts";

const MAX_TEXT = 200;
const MAX_REASON = 140;

/** Short names of the allowed rules; the dashboard reads no rule texts from SonarQube. */
const RULE_NAMES: Record<string, string> = {
  "javascript:S3504": "Use let or const",
  "javascript:S7778": "Combine consecutive calls",
  "javascript:S7773": "Use Number static methods",
  "javascript:S6582": "Use optional chaining",
  "javascript:S6666": "Use spread instead of apply",
  "javascript:S4138": "Use for-of loops",
  "javascript:S7765": "Use includes()",
  "javascript:S7781": "Use replaceAll()",
  "javascript:S6535": "Remove useless escapes",
  "javascript:S6557": "Use startsWith or endsWith",
  "javascript:S7780": "Use String.raw",
};

export const ruleName = (rule: string): string => RULE_NAMES[rule] ?? rule;

export interface SentenceContext {
  /** The item as people know it: rule short name and file. */
  subject: (item: string) => string;
  maxAttempts: number;
  /** The planned end of the shift. */
  endsAt: string | null;
}

type Sentence = (record: LogRecord, context: SentenceContext) => string;

const field = (record: LogRecord, key: string): string => String(record.data?.[key] ?? "unknown");

const count = (record: LogRecord, key: string): number => Number(record.data?.[key] ?? 0);

const subjectOf = (record: LogRecord, { subject }: SentenceContext): string =>
  record.item ? subject(record.item) : "an item";

const hourMinute = (iso: string): string =>
  new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

function reasonOf(record: LogRecord, key = "reason"): string {
  const text = field(record, key).replace(/(\b1 new issue)\(s\)/, "$1").replace("issue(s)", "issues");
  return text.slice(0, MAX_REASON);
}

/** The items a cycle left in the queue. */
export const leftAfterCycle = (record: LogRecord): number =>
  Math.max(0, count(record, "queued") - count(record, "ready") - count(record, "gaveUp"));

function attemptFailed(record: LogRecord, { maxAttempts }: SentenceContext): string {
  const attempt = record.attempt ?? 0;
  const next = attempt < maxAttempts ? "sent back to Tirion" : "no attempts left";
  return `Attempt ${attempt || "?"} failed: ${reasonOf(record)} - ${next}`;
}

function tirionDone(record: LogRecord): string {
  const { durationMs, modelSteps } = record.data ?? {};
  const took = typeof durationMs === "number" ? ` in ${Math.round(durationMs / 1000)} s` : "";
  const unit = modelSteps === 1 ? "model step" : "model steps";
  const steps = typeof modelSteps === "number" ? ` (${modelSteps} ${unit})` : "";
  return `Tirion finished attempt ${record.attempt ?? "?"}${took}${steps}`;
}

function restartDetected(record: LogRecord, context: SentenceContext): string {
  const step = field(record, "lastStep");
  const at = step === "none" ? "its first step" : step;
  return `Restart detected - ${subjectOf(record, context)} was at ${at}`;
}

function resume(record: LogRecord, context: SentenceContext): string {
  const { step } = record;
  const at = step ? ` at step ${step}/${STEPS.length} (${STEPS[step - 1]})` : "";
  return `Resumed ${subjectOf(record, context)}${at}`;
}

function shiftResumed(record: LogRecord, { endsAt }: SentenceContext): string {
  const end = typeof record.data?.endsAt === "string" ? record.data.endsAt : endsAt;
  const suffix = end ? ` (ends ${hourMinute(end)})` : "";
  return `Shift resumed after a restart${suffix}`;
}

const SENTENCES: Record<string, Sentence> = {
  shift_start: () => "Shift started",
  shift_resumed: shiftResumed,
  shift_end: () => "Shift ended",
  scout_done: (r) => `Scout found ${field(r, "total")} open SonarQube issues`,
  triage_done: (r) => `Triage queued ${field(r, "queued")} safe items, skipped ${field(r, "skipped")}`,
  cycle_done: (r) =>
    `Cycle finished: ${count(r, "ready")} ready, ${count(r, "gaveUp")} gave up, ${leftAfterCycle(r)} left`,
  tirion_done: tirionDone,
  attempt_failed: attemptFailed,
  item_ready: (r) => `PR #${field(r, "pr")} ready for review`,
  gave_up: (r) => `Gave up: ${reasonOf(r)}`,
  restart_detected: restartDetected,
  resume,
  budget_reached: () => "The night's budget is used up",
  stop_requested: (r) => `Stop requested: ${reasonOf(r)}`,
  step_error: (r) => `Step ${field(r, "name")} failed: ${reasonOf(r, "error")}`,
  item_error: (r, c) => `${subjectOf(r, c)} hit an error: ${reasonOf(r, "error")}`,
  cycle_failed: (r) => `Cycle failed: ${reasonOf(r, "error")}`,
  tirion_unavailable: (r) => `Tirion could not run: ${reasonOf(r, "error")}`,
  report_failed: (r) => `The report failed: ${reasonOf(r, "error")}`,
  log_push_failed: (r) => `Pushing the logs failed: ${reasonOf(r, "error")}`,
  memory_backend: (r) => `Shift Memory is stored in ${field(r, "backend")}`,
  memory_backfilled: (r) => `Shift Memory learned ${field(r, "count")} earlier results`,
  memory_migrated: (r) => `Shift Memory moved ${field(r, "count")} records`,
};

/** An event without a sentence of its own: its name, then what it says in words. */
function fallback({ event, message, data }: LogRecord): string {
  const said = message ?? data?.error ?? data?.reason;
  const name = event.replaceAll("_", " ");
  const title = name.charAt(0).toUpperCase() + name.slice(1);
  return typeof said === "string" ? `${title}: ${said}` : title;
}

export function sentence(record: LogRecord, context: SentenceContext): string {
  const write = Object.hasOwn(SENTENCES, record.event) ? SENTENCES[record.event] : fallback;
  return write(record, context).slice(0, MAX_TEXT);
}
