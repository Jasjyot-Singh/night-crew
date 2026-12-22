import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { runCommand, RunResult } from "../integrations/exec.ts";
import { localDate, type Log } from "../state/logger.ts";

const GIT_TIMEOUT_MS = 2 * 60_000;
const LOG_DIRS = ["runs", "reports"];

export interface LogPushDeps {
  run: typeof runCommand;
  log: Log;
  cwd: string;
  now?: () => Date;
}

/** Commits `runs/` and `reports/` of this repository and pushes. Never throws. */
export function createLogPush(deps: LogPushDeps): () => Promise<void> {
  const { run, log, cwd, now = () => new Date() } = deps;

  async function git(args: string[], okCodes = [0]): Promise<RunResult> {
    // An unattended run must fail rather than wait at a credential prompt.
    const env = { GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };
    const result = await run("git", args, { cwd, timeoutMs: GIT_TIMEOUT_MS, env });
    if (!okCodes.includes(result.code)) {
      throw new Error(`git ${args[0]} failed (exit ${result.code}): ${result.stderr.trim()}`);
    }
    return result;
  }

  /** git rejects a path that holds no file. */
  const hasFiles = (dir: string): boolean =>
    existsSync(join(cwd, dir)) && readdirSync(join(cwd, dir)).length > 0;

  async function commitAndPush(): Promise<void> {
    const paths = LOG_DIRS.filter(hasFiles);
    if (paths.length === 0) return;
    await git(["add", "--", ...paths]);
    // Exit 1 means that something is staged.
    const staged = await git(["diff", "--cached", "--quiet", "--", ...paths], [0, 1]);
    if (staged.code === 0) return;
    const at = now();
    const time = `${localDate(at)} ${at.toTimeString().slice(0, 5)}`;
    await git(["commit", "-m", `chore(runs): night log ${time}`, "--", ...paths]);
    await git(["push"]);
  }

  return async () => {
    try {
      await commitAndPush();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log({ agent: "loop", event: "log_push_failed", level: "warn", data: { error: message } });
    }
  };
}

/**
 * Pushes every `everyMs`, never two at once. The returned function stops the timer, waits for a
 * push in flight and pushes one last time.
 */
export function startLogPushes(push: () => Promise<void>, everyMs: number): () => Promise<void> {
  if (everyMs <= 0) return async () => {};
  let running: Promise<void> | undefined;
  const timer = setInterval(() => {
    running ??= push().finally(() => {
      running = undefined;
    });
  }, everyMs);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await running;
    await push();
  };
}
