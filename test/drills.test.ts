import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { appendDrillLine, DRILL_LINE, holdDrill, readDrills } from "../src/drills.ts";
import { useTempDir } from "./helpers.ts";

const temp = useTempDir();

describe("readDrills", () => {
  it("is off and silent without the variables", () => {
    const log = vi.fn();
    const drills = readDrills({ PATH: "x", NIGHTCREW_DRILL_HOLD: "" }, log);
    expect(drills.gateFail).toBe(false);
    expect(drills.takeHold("fix")).toBeUndefined();
    expect(log).not.toHaveBeenCalled();
  });

  it("reads both drills and hands out the hold once", () => {
    const log = vi.fn();
    const env = { NIGHTCREW_DRILL_HOLD: "test:30", NIGHTCREW_DRILL_GATE_FAIL: "1" };
    const drills = readDrills(env, log);
    expect(drills.gateFail).toBe(true);
    expect(drills.takeHold("fix")).toBeUndefined();
    expect(drills.takeHold("test")).toBe(30);
    expect(drills.takeHold("test")).toBeUndefined();
    expect(log).not.toHaveBeenCalled();
  });

  it.each([
    ["NIGHTCREW_DRILL_HOLD", "deploy:5"],
    ["NIGHTCREW_DRILL_HOLD", "fix"],
    ["NIGHTCREW_DRILL_HOLD", "fix:0"],
    ["NIGHTCREW_DRILL_HOLD", "fix:9999999"],
    ["NIGHTCREW_DRILL_GATE_FAIL", "yes"],
    ["NIGHTCREW_DRILL_TYPO", "1"],
  ])("ignores %s=%s with one warning", (name, value) => {
    const log = vi.fn();
    const drills = readDrills({ [name]: value }, log);
    expect(drills.gateFail).toBe(false);
    expect(drills.takeHold("fix")).toBeUndefined();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ agent: "drill", level: "warn", data: { ignored: `${name}=${value}` } }),
    );
  });
});

describe("holdDrill", () => {
  it("waits once and logs the step", async () => {
    const log = vi.fn();
    const sleep = vi.fn(async () => {});
    const drills = readDrills({ NIGHTCREW_DRILL_HOLD: "gate:45" }, log);
    await holdDrill("gate", "item", { drills, log, sleep });
    await holdDrill("gate", "item", { drills, log, sleep });
    expect(sleep).toHaveBeenCalledExactlyOnceWith(45_000);
    expect(log).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        agent: "drill",
        event: "drill_hold",
        step: 5,
        message: "holding 45s at step 5/6 (gate) - kill the process now",
      }),
    );
  });
});

describe("appendDrillLine", () => {
  it.each([
    ["a\nb\n", `a\nb\n${DRILL_LINE}\n`],
    ["a\r\nb\r\n", `a\r\nb\r\n${DRILL_LINE}\r\n`],
    ["a\r\nb", `a\r\nb\r\n${DRILL_LINE}`],
  ])("keeps the line endings of %j", (before, after) => {
    const file = join(temp(), "a.js");
    writeFileSync(file, before);
    appendDrillLine(file);
    expect(readFileSync(file, "utf8")).toBe(after);
  });
});
