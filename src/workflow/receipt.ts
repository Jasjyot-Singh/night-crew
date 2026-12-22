import type { TrailEntry } from "../state/checkpoints.ts";
import type { DiffStats, WorkItem } from "../types.ts";

export interface ReceiptInput {
  item: WorkItem;
  ruleName: string;
  attempt: number;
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
  trail: TrailEntry[];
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

/** The pull request comment that says what was fixed and how it was verified. */
export function buildReceipt(input: ReceiptInput): string {
  const { item, ruleName, attempt, trail } = input;
  return [
    receiptMarker(item.id),
    "### 🌙 Night Crew receipt",
    `Rule \`${item.rule}\` (${ruleName}) in \`${item.file}\`, attempt ${attempt}.`,
    "",
    "**Issues**",
    ...item.issues.map((i) => `- line ${i.line ?? "?"}: ${i.message}`),
    "",
    "**Verification**",
    ...resultLines(input),
    "",
    "**Step trail**",
    ...trail.map(({ name, at }) => `- ${at} ${name}`),
  ].join("\n");
}
