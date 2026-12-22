export interface SonarIssue {
  key: string;
  rule: string;
  severity: string;
  type: string;
  /** Path inside the repo. */
  file: string;
  line?: number;
  message: string;
  effort?: string;
}

/** One rule in one file. */
export interface WorkItem {
  id: string;
  rule: string;
  file: string;
  issues: SonarIssue[];
  branch: string;
}

/** `merged` and `rejected` are what the owner decided about a `ready` pull request. */
export type ItemStatus =
  | "queued"
  | "in_progress"
  | "ready"
  | "merged"
  | "rejected"
  | "gave_up"
  | "skipped";

const DONE: ReadonlySet<ItemStatus> = new Set(["ready", "merged", "rejected", "gave_up"]);

/** Night Crew has nothing left to do for such an item. */
export const isDone = (status: ItemStatus | undefined): boolean =>
  status !== undefined && DONE.has(status);

export interface DiffStats {
  files: string[];
  added: number;
  removed: number;
}

export interface Attempt {
  n: number;
  startedAt: string;
  endedAt?: string;
  outcome?: string;
  reason?: string;
  /** What to tell the next attempt. */
  feedback?: string;
  commit?: string;
  tirionCostUsd?: number;
  /** Model steps of the Tirion run, when it reported them. */
  modelSteps?: number;
  diff?: DiffStats;
}

export type TrustLevel = "high" | "medium" | "low";

/** How likely a fix of a rule is to change behaviour. */
export type RuleRisk = "low" | "medium" | "high";

export interface LedgerEntry {
  id: string;
  rule: string;
  file: string;
  issueKeys: string[];
  status: ItemStatus;
  branch: string;
  pr?: number;
  prUrl?: string;
  attempts: Attempt[];
  reason?: string;
  /** The Trust Score of the pull request, once it is ready. */
  trustScore?: number;
  trustLevel?: TrustLevel;
  trustReasons?: string[];
  /** The whole pull request against its base branch. */
  prDiff?: DiffStats;
  updatedAt: string;
}

/** The workflow's steps, in order. */
export const STEPS = ["select", "prepare", "fix", "test", "gate", "handover"] as const;
export type StepId = (typeof STEPS)[number];

/** Result of one workflow step tool. A business failure is `failed`, not a thrown error. */
export interface StepResult {
  ok: true;
  skipped?: boolean;
  failed?: boolean;
  reason?: string;
  feedback?: string;
}

const MAX_FILE_SLUG = 60;

function fileSlug(file: string): string {
  return file
    .replace(/[^A-Za-z0-9]/g, "-")
    .toLowerCase()
    .replace(/-+/g, "-")
    .slice(0, MAX_FILE_SLUG);
}

const MAX_RULE_SLUG = 100;

/** Rule keys come from SonarQube, so only what `safeId` accepts is kept. */
function ruleSlug(rule: string): string {
  const slug = rule
    .replace(/[^A-Za-z0-9._-]/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/^[._-]+/, "")
    .slice(0, MAX_RULE_SLUG);
  return slug || "rule";
}

export function itemId(rule: string, file: string): string {
  return `${ruleSlug(rule)}--${fileSlug(file)}`;
}

export function branchFor(id: string): string {
  return `nightshift/${id}`;
}
