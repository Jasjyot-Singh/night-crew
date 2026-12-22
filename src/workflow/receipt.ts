import type { TrustScore } from "../agents/trust.ts";
import type { TrailEntry } from "../state/checkpoints.ts";
import type { Attempt, DiffStats, WorkItem } from "../types.ts";

export interface ReceiptInput {
  item: WorkItem;
  ruleName: string;
  attempt: number;
  /** The item's attempts so far; the ended ones before `attempt` are listed. */
  attempts?: Attempt[];
  testSummary?: string;
  gateStatus?: string;
  newIssues?: number;
  projectKey: string;
  pr: number;
  diff?: DiffStats;
  costUsd?: number;
  /** Tirion runs on a subscription, so its cost is an estimate that nobody is billed. */
  subscription: boolean;
  commit?: string;
  trust?: TrustScore;
  trail: TrailEntry[];
}

function trustLines({ trust }: ReceiptInput): string[] {
  if (!trust) return [];
  const head = `**Trust Score: ${trust.score}/100 (${trust.level})**`;
  return [head, ...trust.reasons.map((reason) => `- ${reason}`), "", trust.requiredChecks, ""];
}

/** The entries of the running attempt: what follows the last attempt's `final`. */
function currentTrail(trail: TrailEntry[]): TrailEntry[] {
  const start = trail.findLastIndex((entry) => entry.name === "final") + 1;
  return trail.slice(start).filter((entry) => entry.name !== "input");
}

export const receiptMarker = (itemId: string): string => `<!-- nightcrew:${itemId} -->`;

export const isSubscription = (tirionEnv: Record<string, string>): boolean =>
  tirionEnv.TIRION_BUILD_PROVIDER_PROFILE === "claude_code";

/** Says what a Tirion run cost, for the receipt and the log. */
export function costLine(costUsd: number | undefined, subscription: boolean): string {
  const amount = costUsd === undefined ? "unknown" : `est. $${costUsd.toFixed(2)}`;
  return subscription
    ? `Tirion usage: ${amount} (subscription, not billed)`
    : `Tirion cost: ${amount}`;
}

function resultLines(input: ReceiptInput): string[] {
  const { projectKey, pr, diff, costUsd } = input;
  const query = new URLSearchParams({ id: projectKey, pullRequest: String(pr) });
  const link = `https://sonarcloud.io/summary/new_code?${query}`;
  const size = diff ? `+${diff.added} / −${diff.removed} lines` : "unknown";
  return [
    `- Tests: ${input.testSummary ?? "unknown"}`,
    `- Quality gate: [${input.gateStatus ?? "unknown"}](${link})`,
    `- New issues: ${input.newIssues ?? "unknown"}`,
    `- Diff: ${size}`,
    `- ${costLine(costUsd, input.subscription)}`,
    `- Commit: ${input.commit ?? "unknown"}`,
  ];
}

function earlierLines({ attempt, attempts = [] }: ReceiptInput): string[] {
  const lines = attempts
    .filter((a) => a.n < attempt && a.endedAt)
    .map(({ n, outcome, reason }) => {
      // A reason may span lines, which would break the list.
      const why = reason ? ` - ${reason.replace(/\s+/g, " ")}` : "";
      return `- attempt ${n}: ${outcome ?? "unknown"}${why}`;
    });
  return lines.length > 0 ? ["**Earlier attempts**", ...lines, ""] : [];
}

/** The pull request comment that says what was fixed and how it was verified. */
export function buildReceipt(input: ReceiptInput): string {
  const { item, ruleName, attempt, trail } = input;
  return [
    receiptMarker(item.id),
    "### 🌙 Night Crew receipt",
    `Rule \`${item.rule}\` (${ruleName}) in \`${item.file}\`, attempt ${attempt}.`,
    "",
    ...trustLines(input),
    "**Issues**",
    ...item.issues.map((i) => `- line ${i.line ?? "?"}: ${i.message}`),
    "",
    ...earlierLines(input),
    "**Verification**",
    ...resultLines(input),
    "",
    "**Step trail**",
    ...currentTrail(trail).map(({ name, at }) => `- ${at} ${name}`),
  ].join("\n");
}
