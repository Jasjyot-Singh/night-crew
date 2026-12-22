import type { SonarClient } from "../integrations/sonar.ts";
import type { Log } from "../state/logger.ts";
import { branchFor, itemId, type SonarIssue, type WorkItem } from "../types.ts";

export interface ScoutDeps {
  sonar: Pick<SonarClient, "searchIssues">;
  log: Log;
}

export function countByRule(issues: SonarIssue[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const { rule } of issues) counts[rule] = (counts[rule] ?? 0) + 1;
  return counts;
}

/** The open issues of the project's main branch. */
export async function scout({ sonar, log }: ScoutDeps): Promise<SonarIssue[]> {
  const issues = await sonar.searchIssues();
  const data = { total: issues.length, ...countByRule(issues) };
  log({ agent: "scout", event: "scout_done", data });
  return issues;
}

const byPosition = (a: SonarIssue, b: SonarIssue): number =>
  (a.line ?? 0) - (b.line ?? 0) || a.key.localeCompare(b.key);

function toItems(issues: SonarIssue[], maxPerItem: number): WorkItem[] {
  const sorted = [...issues].sort(byPosition);
  const [{ rule, file }] = sorted;
  const items: WorkItem[] = [];
  for (let start = 0; start < sorted.length; start += maxPerItem) {
    const part = items.length + 1;
    const id = part === 1 ? itemId(rule, file) : `${itemId(rule, file)}--part${part}`;
    const chunk = sorted.slice(start, start + maxPerItem);
    items.push({ id, rule, file, issues: chunk, branch: branchFor(id) });
  }
  return items;
}

/** One item per rule and file, split into chunks of at most `maxPerItem` issues. */
export function groupIssues(issues: SonarIssue[], maxPerItem: number): WorkItem[] {
  const groups = new Map<string, SonarIssue[]>();
  for (const issue of issues) {
    const key = `${issue.rule}\n${issue.file}`;
    const group = groups.get(key);
    if (group) group.push(issue);
    else groups.set(key, [issue]);
  }
  return [...groups.values()].flatMap((group) => toItems(group, maxPerItem));
}
