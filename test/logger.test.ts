import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLogger, startHeartbeat } from "../src/state/logger.ts";
import { useTempDir } from "./helpers.ts";

const temp = useTempDir();

beforeEach(() => {
  vi.spyOn(process.stdout, "write").mockReturnValue(true);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("createLogger", () => {
  it("writes a JSON line, a readable line and echoes it", () => {
    const at = new Date(2026, 11, 23, 3, 12, 7);
    const log = createLogger({ dir: temp(), now: () => at });
    log({
      agent: "fixer",
      event: "tirion_done",
      item: "javascript-S3504--lib-router-js",
      step: 3,
      attempt: 1,
      data: { cost: "$0.04" },
    });
    const line =
      "[2026-12-23 03:12:07] fixer      tirion_done  item=javascript-S3504--lib-router-js step=3/6 attempt=1  cost=$0.04";
    expect(readFileSync(join(temp(), "2026-12-23.log"), "utf8")).toBe(`${line}\n`);
    expect(process.stdout.write).toHaveBeenCalledWith(`${line}\n`);
    expect(JSON.parse(readFileSync(join(temp(), "2026-12-23.jsonl"), "utf8"))).toEqual({
      ts: at.toISOString(),
      level: "info",
      agent: "fixer",
      event: "tirion_done",
      item: "javascript-S3504--lib-router-js",
      step: 3,
      attempt: 1,
      data: { cost: "$0.04" },
    });
  });

  it("prints a message as it is after the data", () => {
    const log = createLogger({ dir: temp(), now: () => new Date(2026, 11, 23, 3, 12, 7) });
    log({ agent: "fixer", event: "tirion_done", data: { ok: true }, message: "Tirion cost: unknown" });
    expect(readFileSync(join(temp(), "2026-12-23.log"), "utf8")).toBe(
      "[2026-12-23 03:12:07] fixer      tirion_done  ok=true  Tirion cost: unknown\n",
    );
  });

  it("keeps the start date in the file name past midnight", () => {
    let at = new Date(2026, 11, 23, 23, 59);
    const log = createLogger({ dir: temp(), now: () => at });
    at = new Date(2026, 11, 24, 0, 1);
    log({ agent: "loop", event: "tick", data: { note: "a\nb", n: 2 } });
    expect(readdirSync(temp()).sort()).toEqual(["2026-12-23.jsonl", "2026-12-23.log"]);
    expect(readFileSync(join(temp(), "2026-12-23.log"), "utf8")).toBe(
      '[2026-12-24 00:01:00] loop       tick         note="a\\nb" n=2\n',
    );
  });
});

describe("startHeartbeat", () => {
  it("logs on each interval until stopped", () => {
    vi.useFakeTimers();
    const log = vi.fn();
    const stop = startHeartbeat(log, 1000, () => ({ queued: 2 }));
    vi.advanceTimersByTime(2500);
    stop();
    vi.advanceTimersByTime(2000);
    expect(log).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith({ agent: "loop", event: "heartbeat", data: { queued: 2 } });
  });

  it("reports a failing status function and keeps beating", () => {
    vi.useFakeTimers();
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const stop = startHeartbeat(vi.fn(), 1000, () => {
      throw new Error("boom");
    });
    vi.advanceTimersByTime(2000);
    stop();
    expect(error).toHaveBeenCalledTimes(2);
  });
});
