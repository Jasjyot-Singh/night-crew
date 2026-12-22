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

/** The saved shift, if it has not ended and is not left over from an earlier night. */
export function runningShift(path: string, now: Date): Shift | undefined {
  const saved = loadShift(path);
  if (!saved) return undefined;
  const at = now.getTime();
  const running = Date.parse(saved.endsAt) > at && at - Date.parse(saved.startedAt) < MAX_AGE_MS;
  return running ? saved : undefined;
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
  const saved = fresh ? undefined : runningShift(path, now);
  if (saved) return { ...saved, resumed: true };
  const at = now.getTime();
  const shift = {
    startedAt: now.toISOString(),
    endsAt: new Date(at + hours * HOUR_MS).toISOString(),
  };
  writeJsonAtomic(path, shift);
  return { ...shift, resumed: false };
}
