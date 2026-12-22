import { existsSync } from "node:fs";
import { posix, win32 } from "node:path";
import { createRequester, HttpError, type FetchFn, type Sleep, type TokenSource } from "./http.ts";
import type { runCommand } from "./exec.ts";

export interface GitHubClientOptions {
  /** "owner/name" */
  repo: string;
  /** The tokens of `gh` expire, so the client asks again instead of holding one. */
  getToken: () => Promise<string>;
  now?: () => number;
  fetchFn?: FetchFn;
  sleep?: Sleep;
}

export interface PullRequest {
  number: number;
  url: string;
  state: string;
  draft: boolean;
  nodeId: string;
  headSha: string;
  merged: boolean;
}

export interface NewPullRequest {
  branch: string;
  base: string;
  title: string;
  body: string;
  draft: boolean;
}

export interface CheckRun {
  name: string;
  status: string;
  conclusion: string | null;
}

export interface GitHubClient {
  findPullRequest(branch: string): Promise<PullRequest | undefined>;
  createPullRequest(input: NewPullRequest): Promise<PullRequest>;
  markReadyForReview(nodeId: string): Promise<void>;
  upsertComment(number: number, marker: string, body: string): Promise<void>;
  addLabels(number: number, labels: string[]): Promise<void>;
  /** A label the issue does not have is not an error. */
  removeLabel(number: number, label: string): Promise<void>;
  updatePullRequest(number: number, changes: { title: string }): Promise<void>;
  closePullRequest(number: number, comment?: string): Promise<void>;
  listCheckRuns(sha: string): Promise<CheckRun[]>;
  getPullRequest(number: number): Promise<PullRequest>;
  /** Squash-merges, only while the head is still `sha`. */
  mergePullRequest(number: number, sha: string): Promise<void>;
  /** A branch that is already gone is not an error. */
  deleteBranch(branch: string): Promise<void>;
}

interface RawPullRequest {
  number: number;
  html_url: string;
  state: string;
  draft?: boolean;
  node_id: string;
  head: { sha: string };
  merged_at: string | null;
}

interface RawComment {
  id: number;
  body?: string;
}

const PAGE_SIZE = 100;
const TOKEN_TIMEOUT_MS = 30_000;
const TOKEN_TTL_MS = 10 * 60_000;

function cachedToken(getToken: () => Promise<string>, now: () => number): TokenSource {
  let cached: { value: string; at: number } | undefined;
  return {
    async get() {
      if (!cached || now() - cached.at >= TOKEN_TTL_MS) {
        cached = { value: await getToken(), at: now() };
      }
      return cached.value;
    },
    invalidate() {
      cached = undefined;
    },
  };
}

const MARK_READY = `mutation($id: ID!) {
  markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } }
}`;

const GH_NOT_FOUND = "GitHub CLI not found: install it or set GH_PATH / GITHUB_TOKEN";

/** Where `gh` may be, best first. */
function ghCandidates(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const windows = platform === "win32";
  const path = windows ? win32 : posix;
  const dirs = (env.PATH ?? env.Path ?? "")
    .split(path.delimiter)
    .map((dir) => dir.replaceAll('"', ""))
    .filter(Boolean);
  // A terminal opened before gh was installed does not have it on its PATH yet.
  if (windows) {
    dirs.push("C:\\Program Files\\GitHub CLI");
    if (env.LOCALAPPDATA) dirs.push(path.join(env.LOCALAPPDATA, "Programs", "GitHub CLI"));
  }
  const found = dirs.map((dir) => path.join(dir, windows ? "gh.exe" : "gh"));
  return env.GH_PATH ? [env.GH_PATH, ...found] : found;
}

/** `GH_PATH`, then `gh` on PATH, then the usual Windows install folders. */
export function resolveGhPath(
  env: NodeJS.ProcessEnv,
  exists: (path: string) => boolean,
  platform: NodeJS.Platform = process.platform,
): string {
  const found = ghCandidates(env, platform).find((candidate) => exists(candidate));
  if (!found) throw new Error(GH_NOT_FOUND);
  return found;
}

/** `GITHUB_TOKEN` when set, else the token of the GitHub CLI's login. */
export async function resolveGitHubToken(
  env: NodeJS.ProcessEnv,
  run: typeof runCommand,
  exists: (path: string) => boolean = existsSync,
  platform: NodeJS.Platform = process.platform,
): Promise<string> {
  const fromEnv = env.GITHUB_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  const result = await run(resolveGhPath(env, exists, platform), ["auth", "token"], {
    cwd: process.cwd(),
    timeoutMs: TOKEN_TIMEOUT_MS,
    // gh itself honours GH_TOKEN, which child processes otherwise do not get.
    env: env.GH_TOKEN ? { GH_TOKEN: env.GH_TOKEN } : undefined,
  });
  const token = result.stdout.trim();
  if (result.code !== 0 || !token) {
    throw new Error(`No GitHub token: set GITHUB_TOKEN or log in with gh (exit ${result.code})`);
  }
  return token;
}

function toPullRequest(raw: RawPullRequest): PullRequest {
  return {
    number: raw.number,
    url: raw.html_url,
    state: raw.state,
    draft: raw.draft ?? false,
    nodeId: raw.node_id,
    headSha: raw.head.sha,
    merged: raw.merged_at !== null,
  };
}

export function createGitHubClient(options: GitHubClientOptions): GitHubClient {
  const { repo } = options;
  const [owner] = repo.split("/");
  const request = createRequester({
    ...options,
    token: cachedToken(options.getToken, options.now ?? Date.now),
    service: "GitHub",
    baseUrl: "https://api.github.com",
    headers: {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "night-crew",
    },
  });

  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await request(method, path, body);
    return (await response.json()) as T;
  }

  async function findComment(number: number, marker: string): Promise<RawComment | undefined> {
    const path = `/repos/${repo}/issues/${number}/comments?per_page=${PAGE_SIZE}`;
    for (let page = 1; ; page += 1) {
      const comments = await call<RawComment[]>("GET", `${path}&page=${page}`);
      const found = comments.find((comment) => comment.body?.includes(marker));
      if (found || comments.length < PAGE_SIZE) return found;
    }
  }

  async function addComment(number: number, body: string): Promise<void> {
    await request("POST", `/repos/${repo}/issues/${number}/comments`, { body });
  }

  return {
    async findPullRequest(branch) {
      const query = new URLSearchParams({ head: `${owner}:${branch}`, state: "all" });
      const [first] = await call<RawPullRequest[]>("GET", `/repos/${repo}/pulls?${query}`);
      return first && toPullRequest(first);
    },

    async createPullRequest({ branch, base, title, body, draft }) {
      const input = { head: branch, base, title, body, draft };
      return toPullRequest(await call<RawPullRequest>("POST", `/repos/${repo}/pulls`, input));
    },

    async markReadyForReview(nodeId) {
      const result = await call<{ errors?: { message: string }[] }>("POST", "/graphql", {
        query: MARK_READY,
        variables: { id: nodeId },
      });
      // GraphQL reports failures with HTTP 200.
      if (result.errors?.length) {
        const messages = result.errors.map((e) => e.message).join("; ");
        throw new Error(`GitHub POST /graphql markPullRequestReadyForReview failed: ${messages}`);
      }
    },

    async upsertComment(number, marker, body) {
      const marked = body.includes(marker) ? body : `${marker}\n${body}`;
      const existing = await findComment(number, marker);
      if (!existing) return addComment(number, marked);
      await request("PATCH", `/repos/${repo}/issues/comments/${existing.id}`, { body: marked });
    },

    async addLabels(number, labels) {
      await request("POST", `/repos/${repo}/issues/${number}/labels`, { labels });
    },

    async removeLabel(number, label) {
      const path = `/repos/${repo}/issues/${number}/labels/${encodeURIComponent(label)}`;
      try {
        await request("DELETE", path);
      } catch (error) {
        if (!(error instanceof HttpError && error.status === 404)) throw error;
      }
    },

    async updatePullRequest(number, { title }) {
      await request("PATCH", `/repos/${repo}/pulls/${number}`, { title });
    },

    async closePullRequest(number, comment) {
      if (comment) await addComment(number, comment);
      await request("PATCH", `/repos/${repo}/pulls/${number}`, { state: "closed" });
    },

    async listCheckRuns(sha) {
      const path = `/repos/${repo}/commits/${sha}/check-runs`;
      const runs: CheckRun[] = [];
      let total = 0;
      let page = 1;
      do {
        const data = await call<{ total_count: number; check_runs: CheckRun[] }>(
          "GET",
          `${path}?per_page=${PAGE_SIZE}&page=${page}`,
        );
        runs.push(
          ...data.check_runs.map(({ name, status, conclusion }) => ({ name, status, conclusion })),
        );
        total = data.check_runs.length > 0 ? data.total_count : 0;
        page += 1;
      } while (runs.length < total);
      return runs;
    },

    async getPullRequest(number) {
      return toPullRequest(await call<RawPullRequest>("GET", `/repos/${repo}/pulls/${number}`));
    },

    async mergePullRequest(number, sha) {
      const input = { merge_method: "squash", sha };
      await request("PUT", `/repos/${repo}/pulls/${number}/merge`, input);
    },

    async deleteBranch(branch) {
      const ref = branch.split("/").map(encodeURIComponent).join("/");
      try {
        await request("DELETE", `/repos/${repo}/git/refs/heads/${ref}`);
      } catch (error) {
        // GitHub answers 422 for a ref that does not exist.
        if (!(error instanceof HttpError && [404, 422].includes(error.status))) throw error;
      }
    },
  };
}
