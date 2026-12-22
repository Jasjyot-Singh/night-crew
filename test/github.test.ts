import { describe, expect, it, vi } from "vitest";
import { createGitHubClient, resolveGhPath, resolveGitHubToken } from "../src/integrations/github.ts";
import { fakeFetch, fixture, json, type Call } from "./fakeFetch.ts";

function client(answer: (call: Call) => Response) {
  const { fetchFn, calls } = fakeFetch(answer);
  const sleep = vi.fn(async () => {});
  const getToken = async () => "gh-secret";
  const github = createGitHubClient({ repo: "me/target", getToken, fetchFn, sleep });
  return { github, calls, sleep };
}

const sent = (calls: Call[]) => calls.map((c) => [c.method, c.url.pathname, c.body]);

const pullRequest = {
  number: 7,
  url: "https://github.com/me/target/pull/7",
  state: "open",
  draft: true,
  nodeId: "PR_kwDOabc",
  headSha: "abc123",
  merged: false,
};

describe("pull requests", () => {
  it("finds the pull request of a branch with the required headers", async () => {
    const { github, calls } = client(() => json(fixture("github-pulls")));
    expect(await github.findPullRequest("nightshift/x")).toEqual(pullRequest);
    expect(calls[0].url.href).toBe(
      "https://api.github.com/repos/me/target/pulls?head=me%3Anightshift%2Fx&state=all",
    );
    expect(calls[0].headers).toEqual({
      Authorization: "Bearer gh-secret",
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "night-crew",
    });
  });

  it("returns undefined when there is none", async () => {
    const { github } = client(() => json([]));
    expect(await github.findPullRequest("b")).toBeUndefined();
  });

  it("creates a draft", async () => {
    const [raw] = fixture("github-pulls") as unknown[];
    const { github, calls } = client(() => json(raw, 201));
    const input = { branch: "b", base: "main", title: "t", body: "text", draft: true };
    expect(await github.createPullRequest(input)).toEqual(pullRequest);
    expect(sent(calls)).toEqual([
      [
        "POST",
        "/repos/me/target/pulls",
        { head: "b", base: "main", title: "t", body: "text", draft: true },
      ],
    ]);
  });

  it("marks ready for review through GraphQL", async () => {
    const { github, calls } = client(() => json({ data: {} }));
    await github.markReadyForReview("PR_1");
    expect(calls[0].url.pathname).toBe("/graphql");
    expect(calls[0].body).toMatchObject({ variables: { id: "PR_1" } });
    expect(JSON.stringify(calls[0].body)).toContain("markPullRequestReadyForReview");
  });

  it("throws on GraphQL errors", async () => {
    const { github } = client(() => json({ errors: [{ message: "not allowed" }] }));
    await expect(github.markReadyForReview("PR_1")).rejects.toThrow("not allowed");
  });

  it("closes with a comment, or without", async () => {
    const { github, calls } = client(() => json({}));
    await github.closePullRequest(7, "why");
    await github.closePullRequest(8);
    expect(sent(calls)).toEqual([
      ["POST", "/repos/me/target/issues/7/comments", { body: "why" }],
      ["PATCH", "/repos/me/target/pulls/7", { state: "closed" }],
      ["PATCH", "/repos/me/target/pulls/8", { state: "closed" }],
    ]);
  });
});

describe("comments, labels and checks", () => {
  const answerComments = (call: Call) =>
    json(call.method === "GET" ? fixture("github-comments") : {});

  it("updates the comment carrying the marker", async () => {
    const { github, calls } = client(answerComments);
    await github.upsertComment(7, "<!-- nightcrew:item-1 -->", "new receipt");
    expect(sent(calls)[1]).toEqual([
      "PATCH",
      "/repos/me/target/issues/comments/101",
      { body: "<!-- nightcrew:item-1 -->\nnew receipt" },
    ]);
  });

  it("posts a new comment when no marker matches, keeping one marker", async () => {
    const { github, calls } = client(answerComments);
    const body = "<!-- nightcrew:item-2 -->\nreceipt";
    await github.upsertComment(7, "<!-- nightcrew:item-2 -->", body);
    expect(sent(calls)[1]).toEqual(["POST", "/repos/me/target/issues/7/comments", { body }]);
  });

  it("looks past the first page of comments", async () => {
    const full = Array.from({ length: 100 }, (_, id) => ({ id, body: "x" }));
    const { github, calls } = client((call) => {
      if (call.method !== "GET") return json({});
      return json(call.url.searchParams.get("page") === "1" ? full : fixture("github-comments"));
    });
    await github.upsertComment(7, "<!-- nightcrew:item-1 -->", "b");
    expect(calls.map((c) => c.method)).toEqual(["GET", "GET", "PATCH"]);
  });

  it("adds labels", async () => {
    const { github, calls } = client(() => json([]));
    await github.addLabels(7, ["night-crew"]);
    expect(sent(calls)).toEqual([
      ["POST", "/repos/me/target/issues/7/labels", { labels: ["night-crew"] }],
    ]);
  });

  it("removes a label and renames a pull request", async () => {
    const { github, calls } = client(() => json({}));
    await github.removeLabel(7, "night-crew:verifying");
    await github.updatePullRequest(7, { title: "t" });
    expect(sent(calls)).toEqual([
      ["DELETE", "/repos/me/target/issues/7/labels/night-crew%3Averifying", undefined],
      ["PATCH", "/repos/me/target/pulls/7", { title: "t" }],
    ]);
  });

  it("accepts a 404 when removing a label, but no other error", async () => {
    const missing = client(() => json({}, 404));
    await expect(missing.github.removeLabel(7, "x")).resolves.toBeUndefined();
    const forbidden = client(() => json({}, 403));
    await expect(forbidden.github.removeLabel(7, "x")).rejects.toThrow("HTTP 403");
  });

  it("reads, squash-merges and cleans up a pull request", async () => {
    const [raw] = fixture("github-pulls") as { number: number }[];
    const { github, calls } = client((call) => json(call.method === "GET" ? raw : {}));
    expect((await github.getPullRequest(7)).number).toBe(raw.number);
    await github.mergePullRequest(7, "abc");
    await github.deleteBranch("nightshift/x");
    expect(calls.map((c) => `${c.method} ${c.url.pathname}`)).toEqual([
      "GET /repos/me/target/pulls/7",
      "PUT /repos/me/target/pulls/7/merge",
      "DELETE /repos/me/target/git/refs/heads/nightshift/x",
    ]);
    expect(calls[1].body).toEqual({ merge_method: "squash", sha: "abc" });
  });

  it("ignores a branch that is already gone", async () => {
    const gone = client(() => json({}, 422));
    await expect(gone.github.deleteBranch("nightshift/x")).resolves.toBeUndefined();
    const refused = client(() => json({}, 403));
    await expect(refused.github.deleteBranch("nightshift/x")).rejects.toThrow("HTTP 403");
  });

  it("lists check runs", async () => {
    const { github, calls } = client(() => json(fixture("github-check-runs")));
    expect(await github.listCheckRuns("abc")).toEqual([
      { name: "test", status: "completed", conclusion: "success" },
      { name: "SonarCloud Code Analysis", status: "in_progress", conclusion: null },
    ]);
    expect(calls[0].url.pathname).toBe("/repos/me/target/commits/abc/check-runs");
    expect(calls).toHaveLength(1);
  });

  it("retries, then reports status and path without the token", async () => {
    const { github, sleep } = client(() => json({}, 500));
    const error = await github.listCheckRuns("abc").catch((e: Error) => e);
    expect(sleep).toHaveBeenCalledTimes(3);
    expect(String(error)).toContain("/repos/me/target/commits/abc/check-runs");
    expect(String(error)).toContain("HTTP 500");
    expect(String(error)).not.toContain("gh-secret");
  });
});

describe("expiring tokens", () => {
  function rotating(answer: (call: Call) => Response) {
    const { fetchFn, calls } = fakeFetch(answer);
    const clock = { ms: 0 };
    let issued = 0;
    const getToken = vi.fn(async () => `token-${++issued}`);
    const options = { repo: "me/target", getToken, fetchFn, now: () => clock.ms };
    return { github: createGitHubClient(options), calls, clock, getToken };
  }
  const used = (calls: Call[]) => calls.map((c) => c.headers.Authorization);

  it("caches a token for at most 10 minutes", async () => {
    const { github, calls, clock, getToken } = rotating(() => json([]));
    await github.findPullRequest("b");
    clock.ms = 10 * 60_000 - 1;
    await github.findPullRequest("b");
    expect(getToken).toHaveBeenCalledTimes(1);
    clock.ms = 10 * 60_000;
    await github.findPullRequest("b");
    expect(used(calls)).toEqual(["Bearer token-1", "Bearer token-1", "Bearer token-2"]);
  });

  it("refreshes once after a 401 and retries", async () => {
    const { github, calls } = rotating((call) =>
      call.headers.Authorization === "Bearer token-1" ? json({}, 401) : json([]),
    );
    expect(await github.findPullRequest("b")).toBeUndefined();
    expect(used(calls)).toEqual(["Bearer token-1", "Bearer token-2"]);
  });

  it("gives up on a second 401", async () => {
    const { github, calls } = rotating(() => json({}, 401));
    await expect(github.findPullRequest("b")).rejects.toThrow("HTTP 401");
    expect(calls).toHaveLength(2);
  });
});

describe("resolveGitHubToken", () => {
  const result = (code: number, stdout: string) =>
    vi.fn(async () => ({ code, stdout, stderr: "", durationMs: 1, timedOut: false }));

  it("prefers GITHUB_TOKEN", async () => {
    const run = result(0, "other");
    expect(await resolveGitHubToken({ GITHUB_TOKEN: "from-env" }, run)).toBe("from-env");
    expect(run).not.toHaveBeenCalled();
  });

  const env = { PATH: "/usr/bin" };
  const anywhere = () => true;

  it("falls back to gh auth token with the resolved gh", async () => {
    const run = result(0, "from-gh\n");
    expect(await resolveGitHubToken(env, run, anywhere, "linux")).toBe("from-gh");
    expect(run).toHaveBeenCalledWith("/usr/bin/gh", ["auth", "token"], expect.anything());
  });

  it("fails when gh has no login", async () => {
    const token = resolveGitHubToken(env, result(1, ""), anywhere, "linux");
    await expect(token).rejects.toThrow("No GitHub token");
  });

  it("does not run anything when gh is missing", async () => {
    const run = result(0, "x");
    const token = resolveGitHubToken(env, run, () => false, "linux");
    await expect(token).rejects.toThrow("GitHub CLI not found");
    expect(run).not.toHaveBeenCalled();
  });
});

describe("resolveGhPath", () => {
  const programFiles = "C:\\Program Files\\GitHub CLI\\gh.exe";
  const localApp = "C:\\Users\\me\\AppData\\Local\\Programs\\GitHub CLI\\gh.exe";
  const env = {
    GH_PATH: "D:\\tools\\gh.exe",
    Path: 'C:\\Windows;;"C:\\bin"',
    LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local",
  };
  const only =
    (...paths: string[]) =>
    (path: string) =>
      paths.includes(path);

  it.each([
    ["GH_PATH", [env.GH_PATH, "C:\\bin\\gh.exe"], env.GH_PATH],
    ["PATH", ["C:\\bin\\gh.exe", programFiles], "C:\\bin\\gh.exe"],
    ["Program Files", [programFiles, localApp], programFiles],
    ["LOCALAPPDATA", [localApp], localApp],
  ])("finds gh through %s", (_, present, expected) => {
    expect(resolveGhPath(env, only(...present), "win32")).toBe(expected);
  });

  it("searches only PATH outside Windows", () => {
    const posixEnv = { PATH: "/a:/b" };
    expect(resolveGhPath(posixEnv, only("/b/gh"), "linux")).toBe("/b/gh");
    expect(() => resolveGhPath(posixEnv, only(programFiles), "linux")).toThrow(
      "GitHub CLI not found: install it or set GH_PATH / GITHUB_TOKEN",
    );
  });
});
