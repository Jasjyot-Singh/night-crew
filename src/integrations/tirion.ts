import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  CommandSubagentRunner,
  createShellSubagentProfile,
  LocalSandbox,
} from "@future-agi/omega-core";
import { childEnv } from "./exec.ts";

export interface TirionOptions {
  prompt: string;
  cwd: string;
  timeoutSec: number;
  command: string;
  extraArgs: string[];
  runner?: Pick<CommandSubagentRunner, "run">;
}

export interface TirionResult {
  ok: boolean;
  exitCode: number;
  summary: string;
  costUsd?: number;
  raw: string;
  durationMs: number;
}

export interface CommandHost {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  exists: (path: string) => boolean;
}

const DEFAULT_COMMAND = "tirion";
/** Extra time over `--timeout`, so that Tirion can stop by itself and print its result. */
const KILL_GRACE_SEC = 60;
const MAX_SUMMARY = 2000;

/**
 * `TIRION_PATH`, then a configured command, then the Windows install location, else `tirion`.
 * A configured value of plain `tirion` counts as the default, so the install location still applies.
 */
export function resolveTirionCommand(
  configured: string,
  host: CommandHost = { env: process.env, platform: process.platform, exists: existsSync },
): string {
  const { env, platform, exists } = host;
  if (env.TIRION_PATH) return env.TIRION_PATH;
  if (configured && configured !== DEFAULT_COMMAND) return configured;
  if (platform === "win32" && env.LOCALAPPDATA) {
    const installed = join(env.LOCALAPPDATA, "Programs", "tirion", "tirion.exe");
    if (exists(installed)) return installed;
  }
  return DEFAULT_COMMAND;
}

function field(value: unknown, ...path: string[]): unknown {
  let current = value;
  for (const key of path) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    console.warn(`Tirion output is not JSON: ${(error as Error).message}`);
    return undefined;
  }
}

function summaryOf(data: unknown): string {
  const text = field(data, "final_text");
  if (typeof text === "string") return text.trim();
  const status = field(data, "outcome", "status");
  return typeof status === "string" ? `outcome: ${status}` : "";
}

/** Reads Tirion's `--format result-json` object; other text becomes the summary itself. */
export function parseTirionResult(stdout: string): { summary: string; costUsd?: number } {
  const text = stdout.trim();
  const data = text ? parseJson(text) : undefined;
  if (typeof data !== "object" || data === null) return { summary: text.slice(-MAX_SUMMARY) };
  const micros = field(data, "usage", "turn", "estimated_usd_micros");
  return {
    summary: summaryOf(data),
    ...(typeof micros === "number" ? { costUsd: micros / 1_000_000 } : {}),
  };
}

/** Omega reports a process that could not start as a failed run with the spawn error on stderr. */
function failedToStart(stdout: string, stderr: string): boolean {
  return stdout === "" && /^(Failed to spawn |spawn (.* )?(E[A-Z]+|UNKNOWN)$)/.test(stderr.trim());
}

/**
 * `inheritEnv` copies the whole host environment and cannot drop a variable, so every one that
 * `childEnv` leaves out is overridden with an empty value.
 */
function withheldVariables(env: NodeJS.ProcessEnv): Record<string, string> {
  const allowed = childEnv(env);
  const withheld = Object.keys(env).filter((name) => !(name in allowed));
  return Object.fromEntries(withheld.map((name) => [name, ""]));
}

/** Runs Tirion headless in `cwd`. Throws only when the binary cannot be started. */
export async function runTirion(options: TirionOptions): Promise<TirionResult> {
  const { prompt, cwd, timeoutSec, extraArgs, runner = new CommandSubagentRunner() } = options;
  const command = resolveTirionCommand(options.command);
  const profile = createShellSubagentProfile({
    id: "tirion",
    name: "Tirion",
    runtime: "code-agent",
    command,
    args: [
      "--prompt",
      "-",
      "--format",
      "result-json",
      "--access",
      "workspace",
      "--prompt-permission-mode",
      "auto-approve-ask",
      "--timeout",
      String(timeoutSec),
      "--quiet",
      ...extraArgs,
    ],
  });
  // Tirion needs the user's profile variables to find its credentials.
  const sandbox = new LocalSandbox({
    mode: "local",
    root: cwd,
    inheritEnv: true,
    env: withheldVariables(process.env),
  });
  try {
    const result = await runner.run({
      task: prompt,
      stdin: prompt,
      profile,
      sandbox,
      timeoutMs: (timeoutSec + KILL_GRACE_SEC) * 1000,
    });
    const { exitCode, stdout, stderr, durationMs } = result;
    if (failedToStart(stdout, stderr)) {
      throw new Error(`Cannot start Tirion at "${command}": ${stderr.trim()}`);
    }
    const parsed = parseTirionResult(stdout);
    return {
      ok: exitCode === 0,
      exitCode,
      ...parsed,
      summary: parsed.summary || stderr.trim().slice(-MAX_SUMMARY),
      raw: stdout,
      durationMs,
    };
  } finally {
    await sandbox.dispose();
  }
}
