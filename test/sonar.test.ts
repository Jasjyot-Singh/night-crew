import { describe, expect, it, vi } from "vitest";
import { createSonarClient } from "../src/integrations/sonar.ts";
import { fakeFetch, fixture, json, type Call } from "./fakeFetch.ts";

function client(answer: (call: Call) => Response) {
  const { fetchFn, calls } = fakeFetch(answer);
  const sleep = vi.fn(async () => {});
  const sonar = createSonarClient({
    baseUrl: "https://sonarcloud.io",
    token: "secret-token",
    organization: "org",
    projectKey: "org_proj",
    fetchFn,
    sleep,
  });
  return { sonar, calls, sleep };
}

describe("searchIssues", () => {
  it("reads every page and maps the issues", async () => {
    const { sonar, calls } = client((call) =>
      json(fixture(`sonar-issues-page${call.url.searchParams.get("p")}`)),
    );
    const issues = await sonar.searchIssues();
    expect(issues.map((i) => i.key)).toEqual(["AZ1", "AZ2", "AZ3"]);
    expect(issues[0]).toMatchObject({ file: "lib/router.js", line: 12, effort: "5min" });
    expect(calls).toHaveLength(2);
    expect(calls[0].url.pathname).toBe("/api/issues/search");
    expect(Object.fromEntries(calls[0].url.searchParams)).toEqual({
      componentKeys: "org_proj",
      organization: "org",
      resolved: "false",
      ps: "500",
      p: "1",
    });
    expect(calls[0].headers.Authorization).toBe("Bearer secret-token");
  });

  it("passes pull request, rules and statuses", async () => {
    const { sonar, calls } = client(() => json({ paging: { total: 0 }, issues: [] }));
    await sonar.searchIssues({ pullRequest: 7, rules: ["a", "b"], statuses: ["OPEN"] });
    const params = calls[0].url.searchParams;
    expect([params.get("pullRequest"), params.get("rules"), params.get("statuses")]).toEqual([
      "7",
      "a,b",
      "OPEN",
    ]);
  });
});

describe("getRule", () => {
  it("returns plain text and caches the rule", async () => {
    const { sonar, calls } = client(() => json(fixture("sonar-rule")));
    const rule = await sonar.getRule("javascript:S3504");
    expect(rule.description).toBe(
      "ECMAScript 2015 introduced let & const.\nif (a < b && c > d) { say(\"hi\", 'x'); }\nLiteral: &lt;",
    );
    expect(await sonar.getRule("javascript:S3504")).toBe(rule);
    expect(calls).toHaveLength(1);
    expect(calls[0].url.search).toBe("?key=javascript%3AS3504&organization=org");
  });

  it("caps the description at 1500 characters", async () => {
    const sections = [{ content: "x".repeat(2000) }];
    const { sonar } = client(() =>
      json({ rule: { key: "k", name: "n", descriptionSections: sections } }),
    );
    expect((await sonar.getRule("k")).description).toHaveLength(1500);
  });
});

describe("getQualityGate", () => {
  it.each([
    ["ok", "OK", { metric: "new_reliability_rating", status: "OK", actual: "1", threshold: "1" }],
    [
      "error",
      "ERROR",
      { metric: "new_duplicated_lines_density", status: "ERROR", actual: "12.5", threshold: "3" },
    ],
  ])("maps the %s gate", async (name, status, condition) => {
    const { sonar, calls } = client(() => json(fixture(`sonar-gate-${name}`)));
    expect(await sonar.getQualityGate({ pullRequest: 7 })).toEqual({
      status,
      conditions: [condition],
    });
    expect(calls[0].url.search).toBe("?projectKey=org_proj&pullRequest=7");
  });

  it("treats 404 as no gate", async () => {
    const { sonar } = client(() => json({}, 404));
    expect(await sonar.getQualityGate({ pullRequest: 7 })).toEqual({
      status: "NONE",
      conditions: [],
    });
  });
});

describe("retry and errors", () => {
  it("retries 429 and 5xx with backoff", async () => {
    const statuses = [429, 500, 503, 200];
    const { sonar, sleep } = client(() =>
      json(fixture("sonar-gate-ok"), statuses.shift() as number),
    );
    expect((await sonar.getQualityGate({ pullRequest: 1 })).status).toBe("OK");
    expect(sleep.mock.calls).toEqual([[1000], [2000], [4000]]);
  });

  it("gives up after 3 retries with status and path, without the token", async () => {
    const { sonar, calls } = client(() => json({}, 502));
    const error = await sonar.searchIssues().catch((e: Error) => e);
    expect(calls).toHaveLength(4);
    expect(String(error)).toMatch(/GET \/api\/issues\/search\?.*HTTP 502/);
    expect(String(error)).not.toContain("secret-token");
  });

  it("does not retry other errors", async () => {
    const { sonar, calls } = client(() => json({}, 401));
    await expect(sonar.getRule("k")).rejects.toThrow("HTTP 401");
    expect(calls).toHaveLength(1);
  });

  it("masks the token in a network error", async () => {
    const { sonar } = client(() => {
      throw new Error("bad header Bearer secret-token");
    });
    await expect(sonar.getRule("k")).rejects.toThrow("bad header Bearer ***");
  });
});
