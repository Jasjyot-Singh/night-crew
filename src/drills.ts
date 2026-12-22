import { readFileSync, writeFileSync } from "node:fs";
import type { Log } from "./state/logger.ts";
import { STEPS, type StepId } from "./types.ts";

/** Deliberate failures that prove crash-safety and retry on a live run. All are off by default. */
export interface Drills {
  /** Append a SonarQube issue to the fix of attempt 1. */
  gateFail: boolean;
  /** Seconds to wait at the start of `step`; answers only the first time. */
  takeHold: (step: StepId) => number | undefined;
}

export const DRILL_LINE =
  'var nightCrewDrill = "deliberate SonarQube issue"; // Night Crew drill';

const HOLD = "NIGHTCREW_DRILL_HOLD";
const GATE_FAIL = "NIGHTCREW_DRILL_GATE_FAIL";

interface Hold {
  step: StepId;
  seconds: number;
}

function parseHold(value: string): Hold | undefined {
  // At most six digits: a longer wait would overflow the timer and end at once.
  const match = /^([a-z]+):(\d{1,6})$/.exec(value);
  const step = STEPS.find((id) => id === match?.[1]);
  const seconds = Number(match?.[2]);
  return step && seconds > 0 ? { step, seconds } : undefined;
}

const isKnown = (name: string, value: string): boolean => {
  if (name === HOLD) return parseHold(value) !== undefined;
  return name === GATE_FAIL && value === "1";
};

/** Reads the drills once. What is unknown or malformed is ignored with one warning. */
export function readDrills(env: NodeJS.ProcessEnv, log: Log): Drills {
  const ignored = Object.entries(env)
    .filter(([name, value]) => name.startsWith("NIGHTCREW_DRILL_") && value)
    .filter(([name, value = ""]) => !isKnown(name, value.trim()))
    .map(([name, value]) => `${name}=${value}`);
  if (ignored.length > 0) {
    const data = { ignored: ignored.join(", ") };
    log({ agent: "drill", event: "drill_ignored", level: "warn", data });
  }
  let hold = parseHold(env[HOLD]?.trim() ?? "");
  return {
    gateFail: env[GATE_FAIL]?.trim() === "1",
    takeHold: (step) => {
      if (hold?.step !== step) return undefined;
      const { seconds } = hold;
      hold = undefined;
      return seconds;
    },
  };
}

export interface HoldDeps {
  drills?: Drills;
  sleep?: (ms: number) => Promise<void>;
  log: Log;
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits at the start of a step when the hold drill asks for it, so a person can kill the process. */
export async function holdDrill(step: StepId, item: string, deps: HoldDeps): Promise<void> {
  const { drills, log, sleep = wait } = deps;
  const seconds = drills?.takeHold(step);
  if (seconds === undefined) return;
  const n = STEPS.indexOf(step) + 1;
  const message = `holding ${seconds}s at step ${n}/${STEPS.length} (${step}) - kill the process now`;
  log({ agent: "drill", event: "drill_hold", level: "warn", item, step: n, message });
  await sleep(seconds * 1000);
}

/** Appends the drill's line to a file, keeping its line endings and final newline (or none). */
export function appendDrillLine(path: string): void {
  const content = readFileSync(path, "utf8");
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const added = content.endsWith("\n") ? `${DRILL_LINE}${eol}` : `${eol}${DRILL_LINE}`;
  writeFileSync(path, content + added);
}
