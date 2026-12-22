import type { CommandSubagentRunner } from "@future-agi/omega-core";
import { delimiter, join } from "node:path";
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

  it("reads the error and the model steps", () => {
    const stdout = '{"outcome":{"status":"failed"},"model_steps":0,"error":"Choose credentials"}';
    expect(parseTirionResult(stdout)).toEqual({
      summary: "outcome: failed",
      error: "Choose credentials",
      modelSteps: 0,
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

  it("gives Tirion the profile variables but no secrets", async () => {
    vi.stubEnv("SONAR_TOKEN", "leak-1");
    vi.stubEnv("MY_API_KEY", "leak-2");
    vi.stubEnv("NC_PLAIN", "kept");
    let seen = "";
    const run: CommandSubagentRunner["run"] = async ({ sandbox }) => {
      const script =
        "const e = process.env; console.log([e.SONAR_TOKEN, e.MY_API_KEY, e.NC_PLAIN].join('|'))";
      seen = (await sandbox.run({ command: process.execPath, args: ["-e", script] })).stdout;
      return fakeRunner(0, output).run({} as never);
    };
    await runTirion({ ...options(), runner: { run } });
    expect(seen.trim()).toBe("||kept");
  }, 20_000);

  it("gives Tirion a PATH without relative entries", async () => {
    // Windows spells it `Path`; stubbing the existing name avoids a second variable.
    const name = Object.keys(process.env).find((key) => /^path$/i.test(key)) ?? "PATH";
    vi.stubEnv(name, [".", temp(), ""].join(delimiter));
    let seen = "";
    const run: CommandSubagentRunner["run"] = async ({ sandbox }) => {
      const script = "console.log(process.env.PATH)";
      seen = (await sandbox.run({ command: process.execPath, args: ["-e", script] })).stdout;
      return fakeRunner(0, output).run({} as never);
    };
    await runTirion({ ...options(), runner: { run } });
    expect(seen.trim()).toBe(temp());
  }, 20_000);

  it("adds the configured variables to Tirion's environment", async () => {
    vi.stubEnv("NC_PLAIN", "host");
    let seen = "";
    const run: CommandSubagentRunner["run"] = async ({ sandbox }) => {
      const script = "console.log([process.env.NC_PLAIN, process.env.NC_EXTRA].join('|'))";
      seen = (await sandbox.run({ command: process.execPath, args: ["-e", script] })).stdout;
      return fakeRunner(0, output).run({} as never);
    };
    const env = { NC_PLAIN: "config", NC_EXTRA: "added" };
    await runTirion({ ...options(), env, runner: { run } });
    expect(seen.trim()).toBe("config|added");
  }, 20_000);

  it("reports the error, the model steps and a timeout", async () => {
    const stdout = JSON.stringify({ model_steps: 0, error: "no credentials" });
    const run: CommandSubagentRunner["run"] = async () => ({
      ...(await fakeRunner(1, stdout).run({} as never)),
      durationMs: 90_000,
    });
    expect(await runTirion({ ...options(), runner: { run } })).toMatchObject({
      ok: false,
      error: "no credentials",
      modelSteps: 0,
      timedOut: true,
    });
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
