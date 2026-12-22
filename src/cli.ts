import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fix } from "./agents/fixer.ts";
import { publishReport } from "./agents/reporter.ts";
import { awaitGate, publish, runTests } from "./agents/gatekeeper.ts";
import { countByRule, groupIssues, scout } from "./agents/scout.ts";
import { adviseFrom, triage, type TriageInput, type TriageResult } from "./agents/triage.ts";
import { loadConfig, type Config } from "./config.ts";
import { readDrills } from "./drills.ts";
import { runCommand } from "./integrations/exec.ts";
import * as git from "./integrations/git.ts";
import { createGitHubClient, resolveGitHubToken } from "./integrations/github.ts";
import { createSonarClient, type SonarClient } from "./integrations/sonar.ts";
import { createTelegram, type Telegram } from "./integrations/telegram.ts";
import { runTirion } from "./integrations/tirion.ts";
import { createAlerter } from "./loop/alerts.ts";
import {
  createStopper,
  handleSignals,
  reportRestart,
  runCycle,
  runNight,
  type CycleDeps,
  type CycleOptions,
  type Stopper,
} from "./loop/nightly.ts";
import { loadLedger, saveLedger, type Ledger } from "./state/ledger.ts";
import { createLogger, withListener, type Log } from "./state/logger.ts";
import {
  guardMemory,
  openShiftMemory,
  type Decision,
  type ShiftMemory,
} from "./state/memory.ts";
import type { SonarIssue } from "./types.ts";
import { runItem, type FlowDeps } from "./workflow/issueFlow.ts";
import { isSubscription } from "./workflow/receipt.ts";

const INSTALL_TIMEOUT_MS = 10 * 60_000;
const PREVIEW_LIMIT = 15;
const USAGE =
  "Usage: node src/cli.ts once [--limit N] [--item <id>] | run [--hours H] | scout | status | " +
  "report [--since ISO] [--send] | notify-test | decide <pr> merged|rejected";
const COMMANDS = ["once", "run", "scout", "status", "report", "notify-test", "decide"] as const;
const DECISIONS: Decision[] = ["merged", "rejected"];
const TEST_MESSAGE = "🌙 Night Crew: test message";
const TELEGRAM_UNSET = "Telegram is disabled: set TELEGRAM_BOT_TOKEN and TELEGRAM_OWNER_CHAT_ID";

export interface CliArgs {
  command: (typeof COMMANDS)[number];
  limit?: number;
  item?: string;
  hours?: number;
  since?: Date;
  send?: boolean;
  pr?: number;
  decision?: Decision;
}

function positive(name: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!(number > 0)) throw new Error(`--${name} must be a positive number. ${USAGE}`);
  return number;
}

function isoDate(name: string, value: string | undefined): Date | undefined {
  if (value === undefined) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`--${name} must be an ISO date. ${USAGE}`);
  return date;
}

function decisionArgs(rest: string[]): Pick<CliArgs, "pr" | "decision"> {
  const [number, word, ...extra] = rest;
  const pr = Number(number);
  const decision = DECISIONS.find((name) => name === word);
  if (!Number.isInteger(pr) || pr <= 0 || !decision || extra.length > 0) throw new Error(USAGE);
  return { pr, decision };
}

export function parseCli(argv: string[]): CliArgs {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      limit: { type: "string" },
      item: { type: "string" },
      hours: { type: "string" },
      since: { type: "string" },
      send: { type: "boolean" },
    },
  });
  const [command, ...rest] = positionals;
  const found = COMMANDS.find((name) => name === command);
  if (!found || (found !== "decide" && rest.length > 0)) throw new Error(USAGE);
  return {
    ...(found === "decide" ? decisionArgs(rest) : {}),
    command: found,
    limit: positive("limit", values.limit),
    item: values.item,
    hours: positive("hours", values.hours),
    since: isoDate("since", values.since),
    send: values.send,
  };
}

export function scoutText(issues: SonarIssue[]): string {
  const rows = Object.entries(countByRule(issues))
    .sort(([, a], [, b]) => b - a)
    .map(([rule, count]) => `${String(count).padStart(5)}  ${rule}`);
  return [`${issues.length} open issue(s)`, ...rows].join("\n");
}

export function triageText({ queue, skipped }: TriageResult): string {
  const reasons = new Map<string, number>();
  for (const { reason } of skipped) reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  return [
    `${queue.length} work item(s) would be queued`,
    ...queue.slice(0, PREVIEW_LIMIT).map((item) => `  ${item.id}  ${item.issues.length} issue(s)`),
    `${skipped.length} work item(s) skipped`,
    ...[...reasons]
      .sort(([, a], [, b]) => b - a)
      .map(([reason, count]) => `${String(count).padStart(5)}  ${reason}`),
  ].join("\n");
}

export interface PreviewOps {
  exists: (path: string) => boolean;
  recentlyChanged: typeof git.recentlyChanged;
  memoryAdvice?: TriageInput["memoryAdvice"];
}

/** What a cycle would queue, without cloning or changing anything. */
export async function previewTriage(
  issues: SonarIssue[],
  { target, policy }: Pick<Config, "target" | "policy">,
  ledger: Ledger,
  ops: PreviewOps,
): Promise<string> {
  const cloned = ops.exists(join(target.localPath, ".git"));
  const result = await triage({
    items: groupIssues(issues, policy.maxIssuesPerItem),
    policy,
    ledger,
    memoryAdvice: ops.memoryAdvice,
    isRecentlyChanged: (file) =>
      cloned && ops.recentlyChanged(target.localPath, file, policy.recentChangeHours),
  });
  const note = cloned
    ? []
    : [`No clone at ${target.localPath}: nothing is treated as recently changed.`];
  return [...note, triageText(result)].join("\n");
}

export function statusText(ledger: Ledger): string {
  const { night, tirionCalls, prsOpened } = ledger.counters;
  const entries = Object.values(ledger.entries);
  const rows = entries.map((entry) =>
    [entry.status.padEnd(11), entry.id, `attempts=${entry.attempts.length}`, entry.prUrl ?? ""]
      .join("  ")
      .trimEnd(),
  );
  const head = `night ${night || "-"}: ${tirionCalls} Tirion call(s), ${prsOpened} PR(s) opened, ${entries.length} item(s)`;
  return [head, ...rows].join("\n");
}

export interface PrepareOps {
  prepareWorktree: typeof git.prepareWorktree;
  resetHard: typeof git.resetHard;
  install: (dir: string) => Promise<void>;
  exists: (path: string) => boolean;
}

/** A clean worktree with dependencies: each worktree needs its own `node_modules`. */
export function createPrepare(
  target: Config["target"],
  ops: PrepareOps,
): FlowDeps["prepare"] {
  return async (item) => {
    const { dir, baseSha } = await ops.prepareWorktree({
      ...target,
      itemId: item.id,
      branch: item.branch,
    });
    // Drops what an earlier failed attempt left uncommitted.
    await ops.resetHard(dir, baseSha);
    if (!ops.exists(join(dir, "node_modules"))) {
      await ops.install(dir);
      // An install may rewrite a tracked lockfile, which the diff guard would reject.
      await ops.resetHard(dir, baseSha);
    }
    return { dir, baseSha };
  };
}

function createInstall(command: string): (dir: string) => Promise<void> {
  return async (dir) => {
    const options = { cwd: resolve(dir), timeoutMs: INSTALL_TIMEOUT_MS, shell: true };
    const result = await runCommand(command, [], options);
    if (result.code !== 0) {
      throw new Error(`Install failed (exit ${result.code}): ${result.stderr.slice(-2000)}`);
    }
  };
}

function createSonar(config: Config): SonarClient {
  const token = process.env.SONAR_TOKEN?.trim();
  if (!token) throw new Error("SONAR_TOKEN is not set (see .env.example)");
  return createSonarClient({ ...config.sonar, token });
}

interface Shared {
  config: Config;
  log: Log;
  ledger: Ledger;
  save: () => void;
  stopper: Stopper;
  memory: ShiftMemory;
}

const checkpointDir = (itemId: string): string => join("state", "checkpoints", itemId);

function createFlowDeps(shared: Shared, sonar: SonarClient): FlowDeps {
  const { config, log, ledger, save, stopper, memory } = shared;
  const { target, policy, tirion } = config;
  const baseRef = `origin/${target.baseBranch}`;
  const github = createGitHubClient({
    repo: target.repo,
    getToken: () => resolveGitHubToken(process.env, runCommand),
  });
  const fixDeps = {
    getRule: sonar.getRule,
    runTirion: (prompt: string, cwd: string) => runTirion({ ...tirion, prompt, cwd }),
    diffStats: git.diffStats,
    resetHard: git.resetHard,
    policy,
    testCommand: target.testCommand,
    memory,
  };
  const publishDeps = { ...git, github, getRule: sonar.getRule, baseBranch: target.baseBranch };
  return {
    ledger,
    save,
    log,
    budgets: config.budgets,
    checkpointDir,
    prepare: createPrepare(target, {
      prepareWorktree: git.prepareWorktree,
      resetHard: git.resetHard,
      install: createInstall(target.installCommand),
      exists: existsSync,
    }),
    hasAttemptCommit: async (dir, attempt) =>
      (await git.headMessage(dir)).includes(`Night Crew attempt ${attempt}.`),
    resetHard: git.resetHard,
    fix: (input) => fix({ ...input, deps: fixDeps }),
    test: (worktree) => runTests(worktree, target),
    publish: (input) => publish(input, publishDeps),
    awaitGate: (input) =>
      awaitGate(input, { listCheckRuns: github.listCheckRuns, sonar }),
    github,
    getRule: sonar.getRule,
    prDiff: async (dir) => git.diffStats(dir, await git.mergeBase(dir, baseRef)),
    changedHunk: async (dir, file) =>
      git.changedHunk(dir, await git.mergeBase(dir, baseRef), file),
    memory,
    testedPaths: policy.testedPaths,
    sonarProjectKey: config.sonar.projectKey,
    subscription: isSubscription(tirion.env),
    drain: stopper.signal,
    shouldStop: stopper.shouldStop,
    drills: readDrills(process.env, log),
  };
}

function createCycleDeps(shared: Shared): CycleDeps {
  const { config, log, ledger, save, stopper } = shared;
  const { target, policy } = config;
  const sonar = createSonar(config);
  const flow = createFlowDeps(shared, sonar);
  const install = createInstall(target.installCommand);
  return {
    ensureClone: () => git.ensureClone(target),
    install: () => install(target.localPath),
    scout: () => scout({ sonar, log }),
    isRecentlyChanged: (file) =>
      git.recentlyChanged(target.localPath, file, policy.recentChangeHours),
    memoryAdvice: adviseFrom(shared.memory),
    runItem: (item) => runItem(item, flow),
    policy,
    ledger,
    save,
    log,
    now: () => new Date(),
    stopper,
  };
}

/** Telegram from the environment; a failed send is a `warn` in the log. */
function createPhone(log: Log): Telegram {
  return createTelegram({
    token: process.env.TELEGRAM_BOT_TOKEN?.trim(),
    chatId: process.env.TELEGRAM_OWNER_CHAT_ID?.trim(),
    onError: (error) =>
      log({ agent: "telegram", event: "telegram_failed", level: "warn", data: { error } }),
  });
}

async function report({ since, send }: CliArgs): Promise<void> {
  const phone = send ? createPhone(createLogger()) : undefined;
  const input = { ledger: loadLedger(), now: new Date(), since, send: phone?.send };
  const { path, delivered } = await publishReport(input);
  console.log(`Report written to ${path}`);
  if (!phone) return;
  if (!phone.enabled) console.log(TELEGRAM_UNSET);
  else console.log(delivered ? "Report sent" : "Report not delivered");
}

async function notifyTest(): Promise<void> {
  const phone = createPhone(createLogger());
  if (!phone.enabled) console.log(TELEGRAM_UNSET);
  const delivered = await phone.send(TEST_MESSAGE);
  console.log(delivered ? "Test message delivered" : "Test message not delivered");
}

/** Records what a human decided about one of Night Crew's pull requests. */
export async function decide(
  { pr, decision }: Pick<CliArgs, "pr" | "decision">,
  ledger: Ledger,
  memory: Pick<ShiftMemory, "recordDecision">,
): Promise<string> {
  const entry = Object.values(ledger.entries).find((e) => e.pr === pr);
  if (pr === undefined || !decision || !entry) {
    throw new Error(`No work item with pull request ${pr} in the ledger`);
  }
  const { rule, file } = entry;
  await memory.recordDecision({ rule, file, pr, decision, by: "cli" });
  return `Recorded: pull request ${pr} (${rule} in ${file}) ${decision}`;
}

async function work(args: CliArgs): Promise<void> {
  const config = loadConfig();
  const fileLog = createLogger();
  const phone = createPhone(fileLog);
  if (!phone.enabled) fileLog({ agent: "telegram", event: "telegram_disabled" });
  const alerter = createAlerter(phone.send);
  const log = withListener(fileLog, alerter.listener);
  const ledger = loadLedger();
  const stopper = createStopper(log);
  const memory = guardMemory(openShiftMemory(), log);
  const save = (): void => saveLedger(ledger);
  const deps = createCycleDeps({ config, log, ledger, stopper, memory, save });
  const cycle = (options: CycleOptions) => runCycle(deps, options);
  const release = handleSignals(stopper);
  try {
    if (args.command === "once") {
      reportRestart(ledger, log, checkpointDir);
      await cycle(args);
      return;
    }
    const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
    const night = { cycle, ledger, log, stopper, sleep, checkpointDir, loop: config.loop };
    const morningReport = async (): Promise<void> => {
      await alerter.flush();
      await publishReport({ ledger, now: deps.now(), send: phone.send });
    };
    const hours = args.hours ?? config.loop.hours;
    await runNight({ ...night, now: deps.now, report: morningReport }, { hours });
  } finally {
    release();
    await alerter.flush();
  }
}

export async function main(argv: string[]): Promise<void> {
  const args = parseCli(argv);
  if (existsSync(".env")) process.loadEnvFile();
  if (args.command === "status") {
    console.log(statusText(loadLedger()));
  } else if (args.command === "scout") {
    const config = loadConfig();
    const issues = await createSonar(config).searchIssues();
    console.log(scoutText(issues));
    const memory = guardMemory(openShiftMemory(), createLogger());
    const ops = {
      exists: existsSync,
      recentlyChanged: git.recentlyChanged,
      memoryAdvice: adviseFrom(memory),
    };
    console.log(await previewTriage(issues, config, loadLedger(), ops));
  } else if (args.command === "report") {
    await report(args);
  } else if (args.command === "notify-test") {
    await notifyTest();
  } else if (args.command === "decide") {
    // Not guarded: a decision that could not be saved must be reported.
    console.log(await decide(args, loadLedger(), openShiftMemory()));
  } else {
    await work(args);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
