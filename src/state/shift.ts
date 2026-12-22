import { existsSync, readFileSync } from "node:fs";
import { writeJsonAtomic } from "./ledger.ts";

const HOUR_MS = 3_600_000;
/** A shift that started longer ago than this belongs to an earlier night. */
const MAX_AGE_MS = 16 * HOUR_MS;

export interface Shift {
  startedAt: string;
  endsAt: string;
}

export function loadShift(path: string): Shift | undefined {
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Shift) : undefined;
}

export interface OpenShiftInput {
  path: string;
  now: Date;
  hours: number;
  /** Starts a new shift even when one is still running. */
  fresh?: boolean;
}

/** The shift still running, else a new one that is written to `path`. */
export function openShift({ path, now, hours, fresh }: OpenShiftInput): Shift & { resumed: boolean } {
  const saved = fresh ? undefined : loadShift(path);
  const at = now.getTime();
  if (saved && Date.parse(saved.endsAt) > at && at - Date.parse(saved.startedAt) < MAX_AGE_MS) {
    return { ...saved, resumed: true };
  }
  const shift = {
    startedAt: now.toISOString(),
    endsAt: new Date(at + hours * HOUR_MS).toISOString(),
  };
  writeJsonAtomic(path, shift);
  return { ...shift, resumed: false };
}
