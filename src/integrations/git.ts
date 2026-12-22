import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { safeId, within } from "../state/safePath.ts";
import type { DiffStats } from "../types.ts";
import { runCommand, type RunResult } from "./exec.ts";

const GIT_TIMEOUT_MS = 5 * 60_000;

const AUTHOR = [
  "-c",
  "user.name=Night Crew",
  "-c",
  "user.email=night-crew@users.noreply.github.com",
];

function tryGit(cwd: string, args: string[]): Promise<RunResult> {
  // An unattended run must fail rather than wait at a credential prompt.
  return runCommand("git", args, {
    cwd,
    timeoutMs: GIT_TIMEOUT_MS,
    env: { GIT_TERMINAL_PROMPT: "0" },
  });
}

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await tryGit(cwd, args);
  if (result.code !== 0) {
    const reason = result.timedOut ? "timed out" : `exit ${result.code}`;
    throw new Error(`git ${args.join(" ")} failed (${reason}): ${result.stderr.trim()}`);
  }
  return result.stdout;
}

export interface CloneOptions {
  repo: string;
  localPath: string;
  baseBranch: string;
  /** Where to clone from; defaults to the repository on GitHub. */
  url?: string;
}

export async function ensureClone(options: CloneOptions): Promise<void> {
  const { repo, baseBranch, url = `https://github.com/${repo}.git` } = options;
  const localPath = resolve(options.localPath);
  if (existsSync(join(localPath, ".git"))) {
    await git(localPath, ["fetch", "--prune", "origin"]);
  } else {
    mkdirSync(dirname(localPath), { recursive: true });
    await git(dirname(localPath), ["clone", url, localPath]);
  }
  await git(localPath, ["checkout", "-f", "-B", baseBranch, `origin/${baseBranch}`]);
}

export async function remoteBranchExists(localPath: string, branch: string): Promise<boolean> {
  // The full ref name, so that "main" does not also match "feature/main".
  const out = await git(localPath, ["ls-remote", "--heads", "origin", `refs/heads/${branch}`]);
  return out.trim() !== "";
}

export async function headSha(dir: string): Promise<string> {
  return (await git(dir, ["rev-parse", "HEAD"])).trim();
}

export async function headMessage(dir: string): Promise<string> {
  return git(dir, ["log", "-1", "--format=%B"]);
}

export interface WorktreeOptions {
  localPath: string;
  worktreesPath: string;
  itemId: string;
  branch: string;
  baseBranch: string;
}

export interface Worktree {
  dir: string;
  /** The commit the worktree is on: the start point of the work to come. */
  baseSha: string;
  reused: boolean;
}

async function isWorktreeOn(dir: string, branch: string): Promise<boolean> {
  // Without its own `.git`, git would answer for a repository further up.
  if (!existsSync(join(dir, ".git"))) return false;
  const result = await tryGit(dir, ["symbolic-ref", "--short", "HEAD"]);
  return result.code === 0 && result.stdout.trim() === branch;
}

async function addWorktree(options: WorktreeOptions, dir: string): Promise<void> {
  const { localPath, branch, baseBranch } = options;
  rmSync(dir, { recursive: true, force: true });
  await git(localPath, ["worktree", "prune"]);
  await git(localPath, ["fetch", "--prune", "origin"]);
  const start = (await remoteBranchExists(localPath, branch)) ? branch : baseBranch;
  mkdirSync(dirname(dir), { recursive: true });
  await git(localPath, ["worktree", "add", "--no-track", "-B", branch, dir, `origin/${start}`]);
}

export async function prepareWorktree(options: WorktreeOptions): Promise<Worktree> {
  const dir = within(options.worktreesPath, safeId(options.itemId));
  const reused = await isWorktreeOn(dir, options.branch);
  if (!reused) await addWorktree(options, dir);
  return { dir, baseSha: await headSha(dir), reused };
}

function countLines(path: string): number {
  if (!lstatSync(path).isFile()) return 1;
  const content = readFileSync(path, "utf8");
  if (content === "" || content.includes("\0")) return 0;
  return content.replace(/\n$/, "").split("\n").length;
}

const splitNul = (out: string): string[] => out.split("\0").filter(Boolean);

/** Changes against `baseRef`, untracked files included. Binary files count no lines. */
export async function diffStats(dir: string, baseRef: string): Promise<DiffStats> {
  const stats: DiffStats = { files: [], added: 0, removed: 0 };
  const numstat = await git(dir, ["diff", "--numstat", "--no-renames", "-z", baseRef, "--"]);
  for (const record of splitNul(numstat)) {
    const [added, removed, ...path] = record.split("\t");
    stats.files.push(path.join("\t"));
    stats.added += Number(added) || 0;
    stats.removed += Number(removed) || 0;
  }
  const untracked = await git(dir, ["ls-files", "--others", "--exclude-standard", "-z"]);
  for (const file of splitNul(untracked)) {
    stats.files.push(file);
    stats.added += countLines(join(dir, file));
  }
  return stats;
}

/** Where `HEAD` left `ref`, so that later commits on `ref` do not count as changes. */
export async function mergeBase(dir: string, ref: string): Promise<string> {
  return (await git(dir, ["merge-base", ref, "HEAD"])).trim();
}

/** Lines of the old side of a diff, both ends included. */
export interface LineRange {
  start: number;
  end: number;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/;

/** The old-side ranges of a diff's hunk headers; a pure insertion is the line it follows. */
export function parseHunkRanges(diff: string): LineRange[] {
  return diff.split("\n").flatMap((line) => {
    const match = HUNK_HEADER.exec(line);
    if (!match) return [];
    const start = Number(match[1]);
    const count = Number(match[2] ?? 1);
    return [{ start, end: start + Math.max(0, count - 1) }];
  });
}

/** Which lines of `file`, as it was at `baseRef`, have changed since. */
export async function changedRanges(
  dir: string,
  baseRef: string,
  file: string,
): Promise<LineRange[]> {
  const args = ["diff", "--no-color", "--no-ext-diff", "-U0", baseRef, "--", file];
  return parseHunkRanges(await git(dir, args));
}

const MAX_HUNK_LINES = 30;

/** The first changed hunk of `file` against `baseRef`, each side at most 30 lines. */
export async function changedHunk(
  dir: string,
  baseRef: string,
  file: string,
): Promise<{ before: string; after: string } | undefined> {
  const out = await git(dir, ["diff", "--no-color", "--no-ext-diff", "--unified=2", baseRef, "--", file]);
  const lines = out.split("\n");
  const start = lines.findIndex((line) => line.startsWith("@@"));
  if (start < 0) return undefined;
  const end = lines.findIndex((line, i) => i > start && line.startsWith("@@"));
  const hunk = lines.slice(start + 1, end < 0 ? undefined : end);
  const side = (sign: string): string =>
    hunk
      .filter((line) => line.startsWith(" ") || line.startsWith(sign))
      .slice(0, MAX_HUNK_LINES)
      .map((line) => line.slice(1).replace(/\r$/, ""))
      .join("\n");
  return { before: side("-"), after: side("+") };
}

/** Returns the new commit's sha, or `undefined` when there is nothing to commit. */
export async function commitAll(dir: string, message: string): Promise<string | undefined> {
  await git(dir, ["add", "-A"]);
  const staged = await git(dir, ["diff", "--cached", "--name-only"]);
  if (staged.trim() === "") return undefined;
  await git(dir, [...AUTHOR, "commit", "-m", message]);
  return headSha(dir);
}

export async function push(dir: string, branch: string): Promise<void> {
  await git(dir, ["push", "-u", "origin", branch]);
}

/** Puts the worktree back to `ref`, removing untracked files too (ignored ones stay). */
export async function resetHard(dir: string, ref: string): Promise<void> {
  await git(dir, ["reset", "--hard", ref]);
  await git(dir, ["clean", "-fd"]);
}

export async function removeWorktree(localPath: string, dir: string): Promise<void> {
  const target = resolve(dir);
  if (existsSync(target)) await git(localPath, ["worktree", "remove", "--force", target]);
  await git(localPath, ["worktree", "prune"]);
}

export async function recentlyChanged(
  localPath: string,
  file: string,
  hours: number,
): Promise<boolean> {
  if (hours <= 0) return false;
  const out = await git(localPath, ["log", `--since=${hours}.hours`, "--format=%H", "--", file]);
  return out.trim() !== "";
}
