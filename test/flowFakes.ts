import { join } from "node:path";
import { vi } from "vitest";
import type { PolicyConfig } from "../src/config.ts";
import type { PullRequest } from "../src/integrations/github.ts";
import type { TirionResult } from "../src/integrations/tirion.ts";
import type { Ledger } from "../src/state/ledger.ts";
import type {
  DecisionInput,
  ExampleInput,
  OutcomeInput,
  ShiftMemory,
} from "../src/state/memory.ts";
import {
  branchFor,
  itemId,
  type ItemStatus,
  type LedgerEntry,
  type SonarIssue,
  type WorkItem,
} from "../src/types.ts";
import type { FlowDeps } from "../src/workflow/issueFlow.ts";

export const policy: PolicyConfig = {
  allowedRules: ["javascript:S3504"],
  excludedPaths: ["test/"],
  testedPaths: ["lib/", "index.js", "test/"],
  maxIssuesPerItem: 10,
  maxFilesChanged: 1,
  maxChangedLines: 80,
  recentChangeHours: 24,
  ruleRisk: { "javascript:S3504": "medium" },
  lowRiskPaths: ["examples/"],
};

export const rule = {
  key: "javascript:S3504",
  name: "Use let or const",
  description: "var is function scoped.",
};

export const issue = (key: string, extra: Partial<SonarIssue> = {}): SonarIssue => ({
  key,
  rule: "javascript:S3504",
  severity: "MINOR",
  type: "CODE_SMELL",
  file: "lib/a.js",
  line: 1,
  message: "Unexpected var",
  ...extra,
});

export function workItem(file: string, count = 1, ruleKey = "javascript:S3504"): WorkItem {
  const id = itemId(ruleKey, file);
  const issues = Array.from({ length: count }, (_, i) =>
    issue(`${file}:${i + 1}`, {
      rule: ruleKey,
      file,
      line: i + 1,
      message: count === 1 ? "Unexpected var" : `Unexpected var ${i + 1}`,
    }),
  );
  return { id, rule: ruleKey, file, issues, branch: branchFor(id) };
}

export const emptyLedger = (): Ledger => ({
  entries: {},
  counters: { tirionCalls: 0, prsOpened: 0, night: "" },
});

export const ledgerEntry = (item: WorkItem, status: ItemStatus): LedgerEntry => ({
  id: item.id,
  rule: item.rule,
  file: item.file,
  branch: item.branch,
  issueKeys: [],
  status,
  attempts: [],
  updatedAt: "",
});

export const tirionResult = (ok = true): TirionResult => ({
  ok,
  exitCode: ok ? 0 : 1,
  summary: "done",
  costUsd: 0.04,
  raw: "",
  durationMs: 1,
});

export const pullRequest = (): PullRequest => ({
  number: 7,
  url: "https://github.com/me/target/pull/7",
  state: "open",
  draft: true,
  nodeId: "PR_1",
  headSha: "sha1",
  merged: false,
});

export const passingGate = {
  passed: true,
  status: "OK" as const,
  newIssues: [],
  conditions: [],
  waitedMs: 0,
};

/** Shift Memory in arrays. */
export function fakeMemory() {
  const outcomes: OutcomeInput[] = [];
  const decisions: DecisionInput[] = [];
  const examples: ExampleInput[] = [];
  const memory: ShiftMemory = {
    recordOutcome: async (input) => void outcomes.push(input),
    recordDecision: async (input) => void decisions.push(input),
    recordExample: async (input) => void examples.push(input),
    ruleStats: async (name) => ({
      successes: outcomes.filter((o) => o.rule === name && o.outcome === "passed").length,
      failures: outcomes.filter((o) => o.rule === name && o.outcome === "failed").length,
      rejections: decisions.filter((d) => d.rule === name && d.decision === "rejected").length,
    }),
    has: async (what, name, file) =>
      what === "outcome"
        ? outcomes.some((o) => o.rule === name && o.file === file)
        : decisions.some((d) => d.rule === name && d.file === file && d.decision === "rejected"),
    examples: async (name, limit) =>
      examples.filter((e) => e.rule === name).reverse().slice(0, limit),
    forget: async () => {},
  };
  return { ...memory, outcomes, decisions, saved: examples };
}

/** A change that touches the flagged lines of the fake work items. */
export const changedRanges = async () => [{ start: 1, end: 3 }];

/** Flow dependencies where every step succeeds. */
export function fakeFlowDeps(dir: string) {
  return {
    ledger: emptyLedger(),
    save: vi.fn(),
    log: vi.fn(),
    budgets: { tirionCallsPerNight: 10, prsPerNight: 10, maxAttempts: 3 },
    checkpointDir: (id: string) => join(dir, id),
    prepare: vi.fn(async () => ({ dir: "wt", baseSha: "base" })),
    hasAttemptCommit: vi.fn(async () => false),
    resetHard: vi.fn(async () => {}),
    fix: vi.fn<FlowDeps["fix"]>(async () => ({
      ok: true,
      diff: { files: ["lib/a.js"], added: 1, removed: 1 },
      tirion: tirionResult(),
    })),
    test: vi.fn<FlowDeps["test"]>(async () => ({ passed: true, summary: "tests passed", tail: "" })),
    publish: vi.fn<FlowDeps["publish"]>(async () => ({ pr: pullRequest(), sha: "sha1", created: true })),
    awaitGate: vi.fn<FlowDeps["awaitGate"]>(async () => passingGate),
    github: {
      findPullRequest: vi.fn(async () => pullRequest()),
      removeLabel: vi.fn(async () => {}),
      updatePullRequest: vi.fn(async () => {}),
      upsertComment: vi.fn<FlowDeps["github"]["upsertComment"]>(async () => {}),
      addLabels: vi.fn(async () => {}),
      closePullRequest: vi.fn(async () => {}),
    },
    getRule: vi.fn(async () => rule),
    prDiff: vi.fn<FlowDeps["prDiff"]>(async () => ({ files: ["lib/a.js"], added: 1, removed: 1 })),
    changedHunk: vi.fn<FlowDeps["changedHunk"]>(async () => ({ before: "var a;", after: "let a;" })),
    memory: fakeMemory(),
    trustPolicy: policy,
    sonarProjectKey: "me_target",
    subscription: true,
  } satisfies FlowDeps;
}
