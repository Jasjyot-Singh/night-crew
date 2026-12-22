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
  /** Extra variables for Tirion, on top of `childEnv`. */
  env?: Record<string, string>;
  runner?: Pick<CommandSubagentRunner, "run">;
}

export interface TirionResult {
  ok: boolean;
  exitCode: number;
  summary: string;
  costUsd?: number;
  raw: string;
  durationMs: number;
  /** The result's `error` string, when Tirion reports one. */
  error?: string;
  modelSteps?: number;
  timedOut?: boolean;
}

export type ParsedTirionResult = Pick<TirionResult, "summary" | "costUsd" | "error" | "modelSteps">;

/** The binary could not be started. */
export class TirionStartError extends Error {}

export interface CommandHost {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  exists: (path: string) => boolean;
}

const PROCESS_HOST: CommandHost = { env: process.env, platform: process.platform, exists: existsSync };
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
  host: CommandHost = PROCESS_HOST,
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
export function parseTirionResult(stdout: string): ParsedTirionResult {
  const text = stdout.trim();
  const data = text ? parseJson(text) : undefined;
  if (typeof data !== "object" || data === null) return { summary: text.slice(-MAX_SUMMARY) };
  const micros = field(data, "usage", "turn", "estimated_usd_micros");
  const error = field(data, "error");
  const modelSteps = field(data, "model_steps");
  return {
    summary: summaryOf(data),
    ...(typeof micros === "number" ? { costUsd: micros / 1_000_000 } : {}),
    ...(typeof error === "string" && error ? { error } : {}),
    ...(typeof modelSteps === "number" ? { modelSteps } : {}),
  };
}

/** Omega reports a process that could not start as a failed run with the spawn error on stderr. */
function failedToStart(stdout: string, stderr: string): boolean {
  return stdout === "" && /^(Failed to spawn |spawn (.* )?(E[A-Z]+|UNKNOWN)$)/.test(stderr.trim());
}

/**
 * `inheritEnv` copies the whole host environment and cannot drop a variable, so every one that
 * `childEnv` leaves out is overridden with an empty value, and every one it changes (`PATH`) with
 * the changed value.
 */
function envOverrides(env: NodeJS.ProcessEnv): Record<string, string> {
  const allowed = childEnv(env);
  const changed = Object.keys(env).filter((name) => allowed[name] !== env[name]);
  return Object.fromEntries(changed.map((name) => [name, allowed[name] ?? ""]));
}

/** Runs Tirion headless in `cwd`. Throws `TirionStartError` only when the binary cannot be started. */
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
    env: { ...envOverrides(process.env), ...options.env },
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
      throw new TirionStartError(`Cannot start Tirion at "${command}": ${stderr.trim()}`);
    }
    const parsed = parseTirionResult(stdout);
    // Tirion stops itself at `--timeout`, before the runner would kill it.
    const timedOut = result.timedOut === true || durationMs >= timeoutSec * 1000;
    return {
      ok: exitCode === 0,
      exitCode,
      ...parsed,
      summary: parsed.summary || stderr.trim().slice(-MAX_SUMMARY),
      raw: stdout,
      durationMs,
      ...(timedOut ? { timedOut } : {}),
    };
  } finally {
    await sandbox.dispose();
  }
}
