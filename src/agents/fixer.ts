import type { PolicyConfig } from "../config.ts";
import type { SonarClient, SonarRule } from "../integrations/sonar.ts";
import type { TirionResult } from "../integrations/tirion.ts";
import type { ExampleInput, ShiftMemory } from "../state/memory.ts";
import type { DiffStats, WorkItem } from "../types.ts";

export interface FixPrompt {
  item: WorkItem;
  rule: SonarRule;
  attempt: number;
  testCommand: string;
  feedback?: string;
  /** Earlier successful fixes of the same rule. */
  examples?: ExampleInput[];
}

const MAX_EXAMPLES = 2;

function exampleSection(examples: ExampleInput[]): string[] {
  if (examples.length === 0) return [];
  return [
    "",
    "Earlier accepted fixes of this rule:",
    ...examples.flatMap(({ file, before, after }) => [
      `In ${file}, before:`,
      before,
      "after:",
      after,
    ]),
  ];
}

function retrySection(feedback: string): string[] {
  return [
    "",
    "Your previous attempt failed:",
    feedback,
    "Fix the original issues without causing that failure.",
  ];
}

export function buildFixPrompt(input: FixPrompt): string {
  const { item, rule, attempt, testCommand, feedback, examples = [] } = input;
  const issues = item.issues.map((i) => `- line ${i.line ?? "?"}: ${i.message}`);
  return [
    "You are fixing SonarQube issues in this repository.",
    "",
    `Rule ${rule.key}: ${rule.name}`,
    rule.description,
    "",
    `File: ${item.file}`,
    ...issues,
    ...exampleSection(examples),
    "",
    "Hard constraints:",
    `- Change ONLY ${item.file}.`,
    "- Make the smallest change that resolves exactly these issues.",
    "- Keep behaviour identical.",
    "- Do not reformat unrelated lines.",
    "- Do not add dependencies.",
    "- Do not run git commands (no commit, push or branch).",
    `- You may run the test command \`${testCommand}\` to check your change.`,
    ...(attempt > 1 && feedback ? retrySection(feedback) : []),
    "",
    "When done, reply with one short sentence describing the change.",
  ].join("\n");
}

export function checkDiff(
  diff: DiffStats,
  item: Pick<WorkItem, "file">,
  policy: Pick<PolicyConfig, "maxChangedLines">,
): { ok: boolean; reason?: string } {
  if (diff.files.length === 0) return { ok: false, reason: "no change made" };
  const outside = diff.files.filter((file) => file !== item.file);
  if (outside.length > 0) {
    return { ok: false, reason: `changed files outside scope: ${outside.join(", ")}` };
  }
  const lines = diff.added + diff.removed;
  if (lines > policy.maxChangedLines) {
    return { ok: false, reason: `diff too large (${lines} lines)` };
  }
  return { ok: true };
}

const MAX_ERROR = 300;

/** What Tirion said went wrong: its `error` text when there is one, else its summary. */
export function failureText({ error, summary }: TirionResult): string {
  return error ? error.slice(0, MAX_ERROR) : summary;
}

export interface FixDeps {
  getRule: SonarClient["getRule"];
  runTirion: (prompt: string, cwd: string) => Promise<TirionResult>;
  diffStats: (dir: string, baseRef: string) => Promise<DiffStats>;
  resetHard: (dir: string, ref: string) => Promise<void>;
  policy: Pick<PolicyConfig, "maxChangedLines">;
  testCommand: string;
  memory?: Pick<ShiftMemory, "examples">;
}

export interface FixInput {
  item: WorkItem;
  /** `baseSha` is the commit the attempt starts from. */
  worktree: { dir: string; baseSha: string };
  attempt: number;
  feedback?: string;
}

export interface FixResult {
  ok: boolean;
  reason?: string;
  diff: DiffStats;
  tirion: TirionResult;
}

export async function fix(input: FixInput & { deps: FixDeps }): Promise<FixResult> {
  const { item, worktree, attempt, feedback, deps } = input;
  const rule = await deps.getRule(item.rule);
  const { testCommand } = deps;
  const examples = await deps.memory?.examples(item.rule, MAX_EXAMPLES);
  const prompt = buildFixPrompt({ item, rule, attempt, feedback, testCommand, examples });
  const tirion = await deps.runTirion(prompt, worktree.dir);
  const diff = await deps.diffStats(worktree.dir, worktree.baseSha);
  // A run that failed may have left half a change behind.
  const verdict = tirion.ok
    ? checkDiff(diff, item, deps.policy)
    : { ok: false, reason: `Tirion failed (exit ${tirion.exitCode}): ${failureText(tirion)}` };
  if (!verdict.ok) await deps.resetHard(worktree.dir, worktree.baseSha);
  return { ...verdict, diff, tirion };
}
