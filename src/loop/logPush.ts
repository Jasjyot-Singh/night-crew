import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { runCommand, RunResult } from "../integrations/exec.ts";
import { localDate, type Log } from "../state/logger.ts";

const GIT_TIMEOUT_MS = 2 * 60_000;
const LOG_DIRS = ["runs", "reports"];
/** How git says that the remote has commits this clone lacks; a refusing hook says neither. */
const REMOTE_MOVED = /non-fast-forward|\(fetch first\)/;
/** Git keeps one of these folders while a rebase is in progress. */
const REBASE_DIRS = ["rebase-merge", "rebase-apply"];

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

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

  async function rebaseInProgress(): Promise<boolean> {
    const args = REBASE_DIRS.flatMap((dir) => ["--git-path", dir]);
    const { stdout } = await git(["rev-parse", ...args]);
    return stdout.split("\n").some((path) => path.trim() !== "" && existsSync(resolve(cwd, path.trim())));
  }

  /** Puts the night's commits on top of the remote's, once. */
  async function rebaseAndPush(): Promise<void> {
    try {
      await git(["pull", "--rebase", "--autostash"]);
      await git(["push"]);
    } catch (error) {
      if (await rebaseInProgress()) await git(["rebase", "--abort"]);
      throw error;
    }
  }

  async function push(): Promise<void> {
    try {
      await git(["push"]);
    } catch (error) {
      if (!REMOTE_MOVED.test(messageOf(error))) throw error;
      await rebaseAndPush();
    }
  }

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
    await push();
  }

  return async () => {
    try {
      await commitAndPush();
    } catch (error) {
      log({ agent: "loop", event: "log_push_failed", level: "warn", data: { error: messageOf(error) } });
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
