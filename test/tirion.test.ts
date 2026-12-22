import type { CommandSubagentRunner } from "@future-agi/omega-core";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  parseTirionResult,
  resolveTirionCommand,
  runTirion,
} from "../src/integrations/tirion.ts";
import { useTempDir } from "./helpers.ts";

const temp = useTempDir();

beforeEach(() => {
  vi.stubEnv("TIRION_PATH", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const output = JSON.stringify({
  final_text: "Replaced var with const.\n",
  exit_code: 0,
  outcome: { status: "completed" },
  usage: { turn: { estimated_usd_micros: 42_000 } },
});

describe("parseTirionResult", () => {
  it("reads the answer and the cost", () => {
    expect(parseTirionResult(output)).toEqual({
      summary: "Replaced var with const.",
      costUsd: 0.042,
    });
  });

  it.each([
    ['{"final_text":"x","usage":{"turn":{"estimated_usd_micros":null}}}', "x"],
    ['{"outcome":{"status":"failed"}}', "outcome: failed"],
    ["{}", ""],
    ["plain text", "plain text"],
    ["null", "null"],
    ["", ""],
  ])("tolerates %j", (stdout, summary) => {
    expect(parseTirionResult(stdout)).toEqual({ summary });
  });
});

describe("resolveTirionCommand", () => {
  const installed = join("appdata", "Programs", "tirion", "tirion.exe");
  const host = (env: NodeJS.ProcessEnv, found = true, platform: NodeJS.Platform = "win32") => ({
    env: { LOCALAPPDATA: "appdata", ...env },
    platform,
    exists: () => found,
  });

  it("follows the order of preference", () => {
    expect(resolveTirionCommand("cfg", host({ TIRION_PATH: "env" }))).toBe("env");
    expect(resolveTirionCommand("cfg", host({}))).toBe("cfg");
    expect(resolveTirionCommand("tirion", host({}))).toBe(installed);
    expect(resolveTirionCommand("tirion", host({}, false))).toBe("tirion");
    expect(resolveTirionCommand("tirion", host({}, true, "linux"))).toBe("tirion");
  });
});

function fakeRunner(exitCode: number, stdout: string, stderr = "") {
  const run = vi.fn<CommandSubagentRunner["run"]>(
    async () =>
      ({ exitCode, stdout, stderr, durationMs: 5 }) as Awaited<
        ReturnType<CommandSubagentRunner["run"]>
      >,
  );
  return { run };
}

const options = () => ({
  prompt: "fix it",
  cwd: temp(),
  timeoutSec: 90,
  command: "my-tirion",
  extraArgs: ["--model", "m"],
});

describe("runTirion", () => {
  it("sends the prompt on stdin with the headless flags", async () => {
    const runner = fakeRunner(0, output);
    expect(await runTirion({ ...options(), runner })).toEqual({
      ok: true,
      exitCode: 0,
      summary: "Replaced var with const.",
      costUsd: 0.042,
      raw: output,
      durationMs: 5,
    });
    const [input] = runner.run.mock.calls[0];
    expect(input).toMatchObject({ task: "fix it", stdin: "fix it", timeoutMs: 150_000 });
    expect(input.sandbox.mode).toBe("local");
    expect(input.profile.command).toBe("my-tirion");
    expect(input.profile.args).toEqual([
      "--prompt",
      "-",
      "--format",
      "result-json",
      "--access",
      "workspace",
      "--prompt-permission-mode",
      "auto-approve-ask",
      "--timeout",
      "90",
      "--quiet",
      "--model",
      "m",
    ]);
  });

  it("returns a failed run without throwing", async () => {
    const runner = fakeRunner(2, "", "model unavailable");
    expect(await runTirion({ ...options(), runner })).toMatchObject({
      ok: false,
      exitCode: 2,
      summary: "model unavailable",
    });
  });

  // The two below use Omega's real runner, with programs that are not Tirion.
  it("throws when the binary cannot be started", async () => {
    const command = join(temp(), "no-such-tirion");
    await expect(runTirion({ ...options(), command })).rejects.toThrow("Cannot start Tirion");
  });

  it("reports the exit code of a real process", async () => {
    const result = await runTirion({ ...options(), command: process.execPath });
    expect(result.ok).toBe(false);
    expect(result.exitCode).not.toBe(0);
  }, 20_000);
});
