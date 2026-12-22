import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export interface LogEvent {
  agent: string;
  event: string;
  level?: "debug" | "info" | "warn" | "error";
  item?: string;
  step?: number;
  attempt?: number;
  data?: Record<string, unknown>;
  /** Text for people, printed as it is at the end of the readable line. */
  message?: string;
}

export type Log = (event: LogEvent) => void;

const TOTAL_STEPS = 6;

const pad = (n: number): string => String(n).padStart(2, "0");

export function localDate(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function localTime(date: Date): string {
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function formatValue(value: unknown): string {
  if (typeof value === "string" && !/[\r\n]/.test(value)) return value;
  return JSON.stringify(value) ?? String(value);
}

function formatLine(event: LogEvent, at: Date): string {
  const context = [
    event.item === undefined ? undefined : `item=${event.item}`,
    event.step === undefined ? undefined : `step=${event.step}/${TOTAL_STEPS}`,
    event.attempt === undefined ? undefined : `attempt=${event.attempt}`,
  ].filter(Boolean);
  const data = Object.entries(event.data ?? {}).map(([k, v]) => `${k}=${formatValue(v)}`);
  const head = `[${localDate(at)} ${localTime(at)}] ${event.agent.padEnd(10)} ${event.event.padEnd(12)}`;
  const details = [context.join(" "), data.join(" "), event.message].filter(Boolean).join("  ");
  return `${head} ${details}`.trimEnd();
}

export function createLogger({ dir = "runs", now = () => new Date() } = {}): Log {
  // Fixed at process start so that one night stays in one file.
  const day = localDate(now());
  mkdirSync(dir, { recursive: true });
  return (event) => {
    const at = now();
    const { agent, level = "info", item, step, attempt, data, message } = event;
    const context = { item, step, attempt, data, message };
    const record = { ts: at.toISOString(), level, agent, event: event.event, ...context };
    const line = formatLine(event, at);
    appendFileSync(join(dir, `${day}.jsonl`), `${JSON.stringify(record)}\n`);
    appendFileSync(join(dir, `${day}.log`), `${line}\n`);
    process.stdout.write(`${line}\n`);
  };
}

/** Passes every logged event on to `listener`, whose errors never reach the caller. */
export function withListener(log: Log, listener: Log): Log {
  return (event) => {
    log(event);
    try {
      listener(event);
    } catch (error) {
      console.error("log listener failed:", error);
    }
  };
}

/** Logs `heartbeat` every `everyMs`; returns a function that stops it. */
export function startHeartbeat(
  log: Log,
  everyMs: number,
  statusFn: () => Record<string, unknown>,
): () => void {
  const timer = setInterval(() => {
    try {
      log({ agent: "loop", event: "heartbeat", data: statusFn() });
    } catch (error) {
      console.error("heartbeat failed:", error);
    }
  }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
