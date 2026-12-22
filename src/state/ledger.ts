import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Attempt, ItemStatus, LedgerEntry } from "../types.ts";
import { localDate } from "./logger.ts";
import { within } from "./safePath.ts";

export interface Counters {
  tirionCalls: number;
  prsOpened: number;
  /** What the counts belong to: the shift's `startedAt`, or the local date without a shift. */
  night: string;
}

export interface Ledger {
  entries: Record<string, LedgerEntry>;
  counters: Counters;
}

const DEFAULT_PATH = "state/ledger.json";

/** Refuses a target outside `root`, which is the repository unless given. */
export function writeTextAtomic(path: string, content: string, root = process.cwd()): void {
  const target = within(root, path);
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, target);
}

export function writeJsonAtomic(path: string, value: unknown, root = process.cwd()): void {
  writeTextAtomic(path, `${JSON.stringify(value, null, 2)}\n`, root);
}

export function loadLedger(path = DEFAULT_PATH): Ledger {
  if (!existsSync(path)) {
    return { entries: {}, counters: { tirionCalls: 0, prsOpened: 0, night: "" } };
  }
  return JSON.parse(readFileSync(path, "utf8")) as Ledger;
}

export function saveLedger(ledger: Ledger, path = DEFAULT_PATH): void {
  writeJsonAtomic(path, ledger);
}

function entryFor(ledger: Ledger, id: string): LedgerEntry {
  const entry = ledger.entries[id];
  if (!entry) throw new Error(`Unknown ledger entry: ${id}`);
  return entry;
}

export function upsertEntry(
  ledger: Ledger,
  entry: Omit<LedgerEntry, "updatedAt">,
  now = new Date(),
): LedgerEntry {
  const saved = { ...ledger.entries[entry.id], ...entry, updatedAt: now.toISOString() };
  ledger.entries[entry.id] = saved;
  return saved;
}

export function setStatus(
  ledger: Ledger,
  id: string,
  status: ItemStatus,
  reason?: string,
  now = new Date(),
): void {
  Object.assign(entryFor(ledger, id), { status, reason, updatedAt: now.toISOString() });
}

export function startAttempt(ledger: Ledger, id: string, now = new Date()): Attempt {
  const entry = entryFor(ledger, id);
  const attempt: Attempt = { n: entry.attempts.length + 1, startedAt: now.toISOString() };
  entry.attempts.push(attempt);
  entry.updatedAt = attempt.startedAt;
  return attempt;
}

/** Closes the latest attempt of an item. */
export function endAttempt(
  ledger: Ledger,
  id: string,
  result: Partial<Omit<Attempt, "n" | "startedAt" | "endedAt">>,
  now = new Date(),
): Attempt {
  const entry = entryFor(ledger, id);
  const attempt = entry.attempts.at(-1);
  if (!attempt) throw new Error(`No attempt to end for: ${id}`);
  Object.assign(attempt, result, { endedAt: now.toISOString() });
  entry.updatedAt = now.toISOString();
  return attempt;
}

export function resetNightCountersIfNewNight(
  ledger: Ledger,
  now = new Date(),
  shiftStart?: string,
): void {
  // A shift runs past midnight, so the date alone would refill its budget halfway through.
  const night = shiftStart ?? localDate(now);
  if (ledger.counters.night === night) return;
  ledger.counters = { tirionCalls: 0, prsOpened: 0, night };
}
