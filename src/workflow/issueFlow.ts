import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  outputStep,
  toolStep,
  tool,
  type AgentWorkflowRunOutput,
  type JsonObject,
} from "@future-agi/omega-core";
import { failureText, type FixInput, type FixResult } from "../agents/fixer.ts";
import {
  VERIFYING_LABEL,
  feedbackFrom,
  pullRequestTitle,
  type GateResult,
  type PublishInput,
  type Published,
  type TestResult,
} from "../agents/gatekeeper.ts";
import {
  TRUST_LEVELS,
  trustLabel,
  trustScore,
  type TrustPolicy,
  type TrustScore,
} from "../agents/trust.ts";
import type { Config } from "../config.ts";
import { appendDrillLine, holdDrill, type Drills } from "../drills.ts";
import type { GitHubClient } from "../integrations/github.ts";
import type { SonarClient } from "../integrations/sonar.ts";
import { TirionStartError, type TirionResult } from "../integrations/tirion.ts";
import {
  checkpointSaver,
  clearCheckpoint,
  loadCheckpoint,
  readTrail,
  recordResume,
  resetCheckpoint,
  type SavedCheckpoint,
} from "../state/checkpoints.ts";
import { endAttempt, setStatus, startAttempt, upsertEntry, type Ledger } from "../state/ledger.ts";
import type { Log } from "../state/logger.ts";
import { within } from "../state/safePath.ts";
import type { ShiftMemory } from "../state/memory.ts";
import {
  STEPS,
  isDone,
  type DiffStats,
  type LedgerEntry,
  type StepId,
  type StepResult,
  type WorkItem,
} from "../types.ts";
import { buildReceipt, costLine, receiptMarker } from "./receipt.ts";

export { STEPS };

/** Every side effect of the workflow. */
export interface FlowDeps {
  ledger: Ledger;
  save: () => void;
  log: Log;
  budgets: Config["budgets"];
  checkpointDir: (itemId: string) => string;
  /** A clean worktree of the item's branch with its dependencies installed. */
  prepare: (item: WorkItem) => Promise<{ dir: string; baseSha: string }>;
  hasAttemptCommit: (dir: string, attempt: number) => Promise<boolean>;
  resetHard: (dir: string, ref: string) => Promise<void>;
  fix: (input: FixInput) => Promise<FixResult>;
  /** Called after every Tirion run that got to work, whether or not its fix was accepted. */
  tirionRan?: () => void;
  test: (worktree: { dir: string }) => Promise<TestResult>;
  publish: (input: PublishInput) => Promise<Published>;
  awaitGate: (input: { pr: number; sha: string }) => Promise<GateResult>;
  github: Pick<
    GitHubClient,
    | "findPullRequest"
    | "upsertComment"
    | "addLabels"
    | "removeLabel"
    | "updatePullRequest"
    | "closePullRequest"
  >;
  getRule: SonarClient["getRule"];
  /** The whole pull request against the base branch. */
  prDiff: (dir: string) => Promise<DiffStats>;
  /** The changed lines of one file against the base branch. */
  changedHunk: (dir: string, file: string) => Promise<{ before: string; after: string } | undefined>;
  /** Must not throw: see `guardMemory`. */
  memory: ShiftMemory;
  trustPolicy: TrustPolicy;
  sonarProjectKey: string;
  /** Tirion's cost is only an estimate under a subscription. */
  subscription: boolean;
  /** Aborted to stop cleanly after the step in flight. */
  drain?: AbortSignal;
  /** Asked between steps; a true answer must also abort `drain`. */
  shouldStop?: () => boolean;
  /** Deliberate failures for live proofs; none when absent. */
  drills?: Drills;
  /** Waits out the hold drill. */
  sleep?: (ms: number) => Promise<void>;
}

export interface ItemResult {
  status: "ready" | "gave_up" | "budget_reached" | "stopped";
}

const MAX_ERROR = 300;

/** Tirion never got to work: the item is not at fault, so the attempt stays open. */
export class TirionUnavailableError extends Error {
  constructor(detail: string) {
    super(`Tirion could not run: ${detail.slice(0, MAX_ERROR)}`);
  }
}

/** What one step hands to the next. */
interface FlowState extends StepResult {
  n: number;
  priorFeedback?: string;
  dir?: string;
  baseSha?: string;
  diff?: DiffStats;
  prDiff?: DiffStats;
  costUsd?: number;
  modelSteps?: number;
  commit?: string;
  testSummary?: string;
  gateStatus?: string;
  newIssues?: number;
}

interface Context {
  item: WorkItem;
  deps: FlowDeps;
  /** Kept here because Omega masks a tool's error. */
  unavailable?: TirionUnavailableError;
}

type StepFn = (state: FlowState, context: Context) => Promise<FlowState>;

function entryOf({ item, deps }: Context): LedgerEntry {
  return deps.ledger.entries[item.id];
}

const openAttempt = (entry: LedgerEntry) => {
  const last = entry.attempts.at(-1);
  return last && !last.endedAt ? last : undefined;
};

const select = async (input: JsonObject, context: Context): Promise<FlowState> => {
  const { item, deps } = context;
  setStatus(deps.ledger, item.id, "in_progress");
  const attempt = openAttempt(entryOf(context)) ?? startAttempt(deps.ledger, item.id);
  deps.save();
  const feedback = typeof input.feedback === "string" ? input.feedback : undefined;
  return { ok: true, n: attempt.n, priorFeedback: feedback };
};

const prepare: StepFn = async (state, { item, deps }) => {
  const { dir, baseSha } = await deps.prepare(item);
  return { ...state, dir, baseSha };
};

function worktreeOf({ dir, baseSha }: FlowState): { dir: string; baseSha: string } {
  if (!dir || !baseSha) throw new Error("No worktree: the prepare step did not run");
  return { dir, baseSha };
}

function couldNotRun({ tirion, diff }: FixResult): boolean {
  if (tirion.ok) return false;
  return tirion.modelSteps === 0 || (tirion.timedOut === true && diff.files.length === 0);
}

/** A run that never worked does not count against the night's budget. */
function unavailable(deps: FlowDeps, detail: string): TirionUnavailableError {
  deps.ledger.counters.tirionCalls -= 1;
  deps.save();
  return new TirionUnavailableError(detail);
}

async function callFix(deps: FlowDeps, input: FixInput): Promise<FixResult> {
  try {
    return await deps.fix(input);
  } catch (error) {
    if (error instanceof TirionStartError) throw unavailable(deps, error.message);
    throw error;
  }
}

function tirionDoneData(ok: boolean, tirion: TirionResult): Record<string, unknown> {
  const { modelSteps, durationMs, error } = tirion;
  return {
    ok,
    modelSteps: modelSteps ?? "unknown",
    durationMs,
    ...(error ? { error: error.slice(0, MAX_ERROR) } : {}),
  };
}

/** The gate-fail drill: spoils a good first fix, so that the quality gate rejects it. */
function injectGateFailure(context: Context, dir: string, diff: DiffStats): DiffStats {
  const { item, deps } = context;
  appendDrillLine(within(dir, item.file));
  const event = { agent: "drill", event: "drill_injected", item: item.id, step: 3, attempt: 1 };
  const message = "added a deliberate issue so the quality gate fails";
  deps.log({ ...event, level: "warn", message });
  return { ...diff, added: diff.added + 1 };
}

const fixStep: StepFn = async (state, context) => {
  const { item, deps } = context;
  const worktree = worktreeOf(state);
  if (await deps.hasAttemptCommit(worktree.dir, state.n)) return { ...state, skipped: true };
  // A killed earlier run of this step may have left edits.
  await deps.resetHard(worktree.dir, worktree.baseSha);
  deps.ledger.counters.tirionCalls += 1;
  deps.save();
  const input = { item, worktree, attempt: state.n, feedback: state.priorFeedback };
  const result = await callFix(deps, input);
  const { costUsd } = result.tirion;
  const data = tirionDoneData(result.ok, result.tirion);
  const message = costLine(costUsd, deps.subscription);
  const event = { agent: "fixer", event: "tirion_done", item: item.id, step: 3, attempt: state.n };
  deps.log({ ...event, data, message });
  if (couldNotRun(result)) throw unavailable(deps, failureText(result.tirion));
  deps.tirionRan?.();
  const next = { ...state, diff: result.diff, costUsd, modelSteps: result.tirion.modelSteps };
  if (result.ok) {
    if (!deps.drills?.gateFail || state.n !== 1) return next;
    return { ...next, diff: injectGateFailure(context, worktree.dir, result.diff) };
  }
  const reason = result.reason ?? "fix rejected";
  return { ...next, failed: true, reason, feedback: `The change was rejected: ${reason}` };
};

const testStep: StepFn = async (state, { deps }) => {
  const result = await deps.test(worktreeOf(state));
  const next = { ...state, testSummary: result.summary };
  if (result.passed) return next;
  return { ...next, failed: true, reason: result.summary, feedback: feedbackFrom(result) };
};

function recordPullRequest(context: Context, { pr, created }: Published): void {
  const { item, deps } = context;
  upsertEntry(deps.ledger, { ...entryOf(context), id: item.id, pr: pr.number, prUrl: pr.url });
  if (created) deps.ledger.counters.prsOpened += 1;
  deps.save();
}

const gateStep: StepFn = async (state, context) => {
  const { item, deps } = context;
  const input = { item, worktree: worktreeOf(state), attempt: state.n };
  const published = await deps.publish(input);
  recordPullRequest(context, published);
  const gate = await deps.awaitGate({ pr: published.pr.number, sha: published.sha });
  // Not a failed fix: the run fails here, and a later one resumes this step and polls again.
  if (gate.status === "TIMEOUT") {
    const minutes = Math.round(gate.waitedMs / 60_000);
    throw new Error(`quality gate still pending after ${minutes} min`);
  }
  const { status: gateStatus, newIssues } = gate;
  const prDiff = await deps.prDiff(input.worktree.dir);
  const next = { ...state, prDiff, commit: published.sha, gateStatus, newIssues: newIssues.length };
  if (gate.passed) return next;
  const reason = `quality gate ${gate.status} with ${gate.newIssues.length} new issue(s)`;
  return { ...next, failed: true, reason, feedback: feedbackFrom(gate) };
};

async function scoreTrust(state: FlowState, { item, deps }: Context): Promise<TrustScore> {
  const { prDiff } = state;
  const signals = {
    testsPassed: state.testSummary === "tests passed",
    gateOk: state.gateStatus === "OK",
    newIssues: state.newIssues ?? 0,
    rule: item.rule,
    file: item.file,
    changedLines: prDiff && prDiff.added + prDiff.removed,
    attempt: state.n,
    stats: await deps.memory.ruleStats(item.rule),
    modelSteps: state.modelSteps,
  };
  return trustScore(signals, deps.trustPolicy);
}

async function labelPullRequest(
  github: FlowDeps["github"],
  pr: number,
  { level }: TrustScore,
): Promise<void> {
  await github.removeLabel(pr, VERIFYING_LABEL);
  for (const old of TRUST_LEVELS.filter((other) => other !== level)) {
    await github.removeLabel(pr, trustLabel(old));
  }
  await github.addLabels(pr, ["night-crew", trustLabel(level)]);
}

async function handOverPullRequest(state: FlowState, context: Context): Promise<TrustScore> {
  const { item, deps } = context;
  const pr = await deps.github.findPullRequest(item.branch);
  if (!pr) throw new Error(`No pull request for branch ${item.branch}`);
  const { name } = await deps.getRule(item.rule);
  const trail = readTrail(deps.checkpointDir(item.id));
  // This step is checkpointed only after it returns, so the trail does not have it yet.
  trail.push({ name: "handover", at: new Date().toISOString() });
  const trust = await scoreTrust(state, context);
  const receipt = buildReceipt({
    ...state,
    diff: state.prDiff,
    trust,
    item,
    ruleName: name,
    attempt: state.n,
    attempts: entryOf(context).attempts,
    projectKey: deps.sonarProjectKey,
    pr: pr.number,
    subscription: deps.subscription,
    trail,
  });
  await deps.github.upsertComment(pr.number, receiptMarker(item.id), receipt);
  await deps.github.updatePullRequest(pr.number, { title: pullRequestTitle(name, item.file) });
  await labelPullRequest(deps.github, pr.number, trust);
  return trust;
}

function logReady(context: Context): void {
  const { item, deps } = context;
  const { pr, prUrl: url } = entryOf(context);
  const event = { agent: "workflow", event: "item_ready", item: item.id, step: 6 };
  deps.log({ ...event, data: { pr, url } });
}

function logAttemptFailed(state: FlowState, { item, deps }: Context): void {
  const [feedback] = (state.feedback ?? "").split(/\r?\n/);
  const event = { agent: "workflow", event: "attempt_failed", item: item.id, step: 6 };
  const data = { reason: state.reason, feedback };
  deps.log({ ...event, level: "warn", attempt: state.n, data });
}

/** Keeps the changed hunk of a success, as an example for later fixes of the rule. */
async function rememberExample(state: FlowState, { item, deps }: Context): Promise<void> {
  if (!state.dir) return;
  try {
    const hunk = await deps.changedHunk(state.dir, item.file);
    if (hunk) await deps.memory.recordExample({ rule: item.rule, file: item.file, ...hunk });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const event = { agent: "memory", event: "memory_failed", item: item.id };
    deps.log({ ...event, level: "warn", data: { operation: "changedHunk", error: message } });
  }
}

async function rememberAttempt(state: FlowState, context: Context): Promise<void> {
  const { item, deps } = context;
  const { rule, file } = item;
  const outcome = state.failed ? "failed" : "passed";
  const { pr } = entryOf(context);
  const attempt = state.n;
  await deps.memory.recordOutcome({ rule, file, outcome, reason: state.reason, attempt, pr });
  if (!state.failed) await rememberExample(state, context);
}

const handover: StepFn = async (state, context) => {
  const { item, deps } = context;
  const trust = state.failed ? undefined : await handOverPullRequest(state, context);
  endAttempt(deps.ledger, item.id, {
    outcome: state.failed ? "failed" : "passed",
    reason: state.reason,
    feedback: state.feedback,
    commit: state.commit,
    tirionCostUsd: state.costUsd,
    modelSteps: state.modelSteps,
    diff: state.diff,
  });
  if (trust) {
    setStatus(deps.ledger, item.id, "ready");
    const { score, level, reasons } = trust;
    const scored = { trustScore: score, trustLevel: level, trustReasons: reasons };
    Object.assign(entryOf(context), scored, { prDiff: state.prDiff });
  }
  deps.save();
  if (state.failed) logAttemptFailed(state, context);
  else logReady(context);
  await rememberAttempt(state, context);
  return state;
};

/** A step after a failed one does nothing and passes the failure on to `handover`. */
const unlessFailed =
  (step: StepFn): StepFn =>
  async (state, context) =>
    state.failed ? { ...state, skipped: true } : step(state, context);

/** The state a step receives: the previous tool result's content. */
const stateOf = (args: JsonObject): FlowState => args.content as unknown as FlowState;

const RUNNERS: Record<StepId, (args: JsonObject, context: Context) => Promise<FlowState>> = {
  select,
  prepare: (args, context) => unlessFailed(prepare)(stateOf(args), context),
  fix: (args, context) => unlessFailed(fixStep)(stateOf(args), context),
  test: (args, context) => unlessFailed(testStep)(stateOf(args), context),
  gate: (args, context) => unlessFailed(gateStep)(stateOf(args), context),
  handover: (args, context) => handover(stateOf(args), context),
};

function stepTool(id: StepId, index: number, context: Context) {
  return tool({
    name: `nc_${id}`,
    description: `Night Crew step ${id}`,
    inputSchema: { type: "object" },
    execute: async (args) => {
      const { item, deps } = context;
      const event = { agent: "workflow", item: item.id, step: index + 1 };
      deps.log({ ...event, event: "step", data: { name: id } });
      await holdDrill(id, item.id, deps);
      try {
        const state = await RUNNERS[id](args as JsonObject, context);
        // Step outputs are checkpointed as JSON, which has no `undefined`.
        return JSON.parse(JSON.stringify(state)) as JsonObject;
      } catch (error) {
        // Omega masks a tool's error message, so it is logged here.
        if (error instanceof TirionUnavailableError) context.unavailable = error;
        const message = error instanceof Error ? error.message : String(error);
        deps.log({ ...event, event: "step_error", level: "error", data: { name: id, error: message } });
        throw error;
      }
    },
  });
}

function createFlow(context: Context) {
  const { item, deps } = context;
  const tools = new ToolRegistry();
  for (const [index, id] of STEPS.entries()) tools.register(stepTool(id, index, context));
  const { workflow } = defineWorkflow({
    name: "night-crew-issue",
    steps: [inputStep(), ...STEPS.map((id) => toolStep(id, `nc_${id}`)), outputStep()],
  });
  const save = checkpointSaver(deps.checkpointDir(item.id), deps.log);
  const runner = new AgentWorkflowRunner({
    runtime: new OmegaRuntime({ tools, providers: new ProviderRegistry() }),
    // The steps are idempotent, so a resume may simply run them again.
    journal: false,
    superstepBudget: "per-invocation",
    onEvent: async (event) => {
      await save(event);
      if (event.kind === "workflow.checkpointed") deps.shouldStop?.();
    },
  });
  return { workflow, runner };
}

function logResume(context: Context, saved: SavedCheckpoint): void {
  const { item, deps } = context;
  const done = new Set(saved.checkpoint.completedNodeIds);
  const index = STEPS.findIndex((id) => !done.has(id));
  if (index < 0) return;
  recordResume(deps.checkpointDir(item.id), STEPS[index]);
  const message = `resumed at step ${index + 1}/${STEPS.length} (${STEPS[index]})`;
  deps.log({ agent: "workflow", event: "resume", item: item.id, step: index + 1, data: { message } });
}

async function runAttempt(
  context: Context,
  input: JsonObject,
  saved: SavedCheckpoint | undefined,
): Promise<AgentWorkflowRunOutput> {
  const { workflow, runner } = createFlow(context);
  const request = { input, drain: context.deps.drain };
  if (!saved) return runner.run(workflow, request);
  logResume(context, saved);
  return runner.resume(workflow, request, { checkpoint: saved.checkpoint });
}

function overBudget(context: Context): boolean {
  const { budgets, ledger } = context.deps;
  const { tirionCalls, prsOpened } = ledger.counters;
  if (tirionCalls >= budgets.tirionCallsPerNight) return true;
  return entryOf(context).pr === undefined && prsOpened >= budgets.prsPerNight;
}

async function giveUp(context: Context): Promise<ItemResult> {
  const { item, deps } = context;
  const entry = entryOf(context);
  const reason = entry.attempts.at(-1)?.reason ?? "no attempts left";
  if (entry.pr !== undefined) {
    const comment = `Night Crew gave up after ${entry.attempts.length} attempt(s): ${reason}`;
    await deps.github.closePullRequest(entry.pr, comment);
  }
  setStatus(deps.ledger, item.id, "gave_up", reason);
  deps.save();
  deps.log({ agent: "workflow", event: "gave_up", level: "warn", item: item.id, data: { reason } });
  const { rule, file } = item;
  const attempt = entry.attempts.length;
  const memory = { rule, file, outcome: "gave_up" as const, reason, attempt, pr: entry.pr };
  await deps.memory.recordOutcome(memory);
  return finish(context, "gave_up");
}

function finish({ item, deps }: Context, status: "ready" | "gave_up"): ItemResult {
  clearCheckpoint(deps.checkpointDir(item.id));
  return { status };
}

/** A merged or rejected item was ready before the owner decided. */
const finishDone = (context: Context): ItemResult =>
  finish(context, entryOf(context).status === "gave_up" ? "gave_up" : "ready");

function ensureEntry({ item, deps }: Context): void {
  if (deps.ledger.entries[item.id]) return;
  const { id, rule, file, branch, issues } = item;
  const issueKeys = issues.map((issue) => issue.key);
  upsertEntry(deps.ledger, { id, rule, file, branch, issueKeys, status: "queued", attempts: [] });
  deps.save();
}

/** Runs or resumes one attempt. Returns a result only when the item cannot go on now. */
async function nextAttempt(context: Context): Promise<ItemResult | undefined> {
  const { item, deps } = context;
  const entry = entryOf(context);
  const open = openAttempt(entry);
  const n = open?.n ?? entry.attempts.length + 1;
  if (!open && n > deps.budgets.maxAttempts) return giveUp(context);
  const dir = deps.checkpointDir(item.id);
  // Without an open attempt, a checkpoint belongs to one that already ended.
  if (!open) resetCheckpoint(dir);
  const saved = loadCheckpoint(dir);
  if (deps.shouldStop?.()) return { status: "stopped" };
  if (!saved?.checkpoint.completedNodeIds.includes("fix") && overBudget(context)) {
    deps.log({ agent: "workflow", event: "budget_reached", level: "warn", item: item.id });
    return { status: "budget_reached" };
  }
  const feedback = entry.attempts[n - 2]?.feedback;
  const input = { itemId: item.id, attempt: n, ...(feedback ? { feedback } : {}) };
  const output = await runAttempt(context, input, saved);
  if (output.status === "waiting") return { status: "stopped" };
  if (output.status !== "succeeded") {
    if (context.unavailable) throw context.unavailable;
    const failed = output.steps.find((step) => step.status === "failed")?.nodeId ?? "unknown";
    throw new Error(`Workflow of ${item.id} ${output.status} at step ${failed}`);
  }
  return undefined;
}

/**
 * Takes one item to `ready` or `gave_up`, resuming from a saved checkpoint. A real error (not a
 * failed fix) throws and keeps the checkpoint for the next call.
 */
export async function runItem(item: WorkItem, deps: FlowDeps): Promise<ItemResult> {
  const context = { item, deps };
  ensureEntry(context);
  for (;;) {
    if (isDone(entryOf(context).status)) return finishDone(context);
    const stopped = await nextAttempt(context);
    if (stopped) return stopped;
  }
}
