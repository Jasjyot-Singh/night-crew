import { existsSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fix } from "./agents/fixer.ts";
import { publishReport } from "./agents/reporter.ts";
import { rescore } from "./agents/rescore.ts";
import { awaitGate, publish, runTests } from "./agents/gatekeeper.ts";
import { countByRule, groupIssues, scout } from "./agents/scout.ts";
import { adviseFrom, triage, type TriageInput, type TriageResult } from "./agents/triage.ts";
import { loadConfig, type Config } from "./config.ts";
import { createStateReader, exportSnapshot, loadPage, startDashboard } from "./dashboard/server.ts";
import { readDrills } from "./drills.ts";
import { runCommand } from "./integrations/exec.ts";
import * as git from "./integrations/git.ts";
import { createGitHubClient, resolveGitHubToken } from "./integrations/github.ts";
import { createSonarClient, type SonarClient } from "./integrations/sonar.ts";
import { createTelegram, type Telegram } from "./integrations/telegram.ts";
import { pauseFile, runBot, startBot, type BotDeps } from "./integrations/telegramBot.ts";
import { runTirion } from "./integrations/tirion.ts";
import { createAlerter } from "./loop/alerts.ts";
import { createLogPush } from "./loop/logPush.ts";
import {
  createStopper,
  handleSignals,
  reportRestart,
  runCycle,
  runNight,
  type CycleDeps,
  type NightState,
  type CycleOptions,
  type Stopper,
} from "./loop/nightly.ts";
import { backfillMemory } from "./state/backfill.ts";
import { loadLedger, saveLedger, type Ledger } from "./state/ledger.ts";
import { createLogger, withListener, type Log } from "./state/logger.ts";
import {
  guardMemory,
  openShiftMemory,
  startShiftMemory,
  type Decision,
  type ShiftMemory,
} from "./state/memory.ts";
import { safeId, within } from "./state/safePath.ts";
import { openShift, runningShift } from "./state/shift.ts";
import type { SonarIssue } from "./types.ts";
import { runItem, type FlowDeps } from "./workflow/issueFlow.ts";
import { isSubscription } from "./workflow/receipt.ts";

const INSTALL_TIMEOUT_MS = 10 * 60_000;
const PREVIEW_LIMIT = 15;
const DASHBOARD_PORT = 4321;
const MAX_PORT = 65_535;
const STATE_DIR = "state";
const STOP_FILE = "STOP";
const EXPORT_DIR = "exports";
const EXPORT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.html$/;
const USAGE =
  "Usage: node src/cli.ts once [--limit N] [--item <id>] | run [--hours H] [--new] | scout | " +
  "status | report [--since ISO] [--send] | notify-test | decide <pr> merged|rejected | rescore | bot | " +
  "dashboard [--port 4321] [--export <name.html>]";
const COMMANDS = [
  "once",
  "run",
  "scout",
  "status",
  "report",
  "notify-test",
  "decide",
  "rescore",
  "bot",
  "dashboard",
] as const;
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
  /** `--new`: start a new shift even when one is still running. */
  fresh?: boolean;
  pr?: number;
  decision?: Decision;
  port?: number;
  /** `dashboard --export`: the checked file name of the static snapshot in `exports/`. */
  exportTo?: string;
}

function positive(name: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!(number > 0)) throw new Error(`--${name} must be a positive number. ${USAGE}`);
  return number;
}

function portNumber(value: string | undefined): number | undefined {
  const port = positive("port", value);
  if (port !== undefined && (!Number.isInteger(port) || port > MAX_PORT)) {
    throw new Error(`--port must be a port number. ${USAGE}`);
  }
  return port;
}

function isoDate(name: string, value: string | undefined): Date | undefined {
  if (value === undefined) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`--${name} must be an ISO date. ${USAGE}`);
  return date;
}

function itemArg(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  try {
    return safeId(value);
  } catch (error) {
    throw new Error(`--item must be a work item id. ${USAGE}`, { cause: error });
  }
}

/** Only the last part of the argument is kept, so it cannot choose the folder. */
function exportName(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const name = basename(value);
  if (!EXPORT_NAME.test(name)) {
    throw new Error(`--export must be a file name such as snapshot.html. ${USAGE}`);
  }
  return name;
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
      new: { type: "boolean" },
      port: { type: "string" },
      export: { type: "string" },
    },
  });
  const [command, ...rest] = positionals;
  const found = COMMANDS.find((name) => name === command);
  if (!found || (found !== "decide" && rest.length > 0)) throw new Error(USAGE);
  return {
    ...(found === "decide" ? decisionArgs(rest) : {}),
    command: found,
    limit: positive("limit", values.limit),
    item: itemArg(values.item),
    hours: positive("hours", values.hours),
    since: isoDate("since", values.since),
    send: values.send,
    fresh: values.new,
    port: portNumber(values.port),
    exportTo: exportName(values.export),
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
  night: NightState;
}

const checkpointDir = (itemId: string): string =>
  within(STATE_DIR, "checkpoints", safeId(itemId));

const isPaused = (): boolean => existsSync(pauseFile(STATE_DIR));

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

function createGitHub(config: Config) {
  return createGitHubClient({
    repo: config.target.repo,
    getToken: () => resolveGitHubToken(process.env, runCommand),
  });
}

function createFlowDeps(shared: Shared, sonar: SonarClient): FlowDeps {
  const { config, log, ledger, save, stopper, memory, night } = shared;
  const { target, policy, tirion } = config;
  const baseRef = `origin/${target.baseBranch}`;
  const github = createGitHub(config);
  const fixDeps = {
    getRule: sonar.getRule,
    runTirion: (prompt: string, cwd: string) => runTirion({ ...tirion, prompt, cwd }),
    diffStats: git.diffStats,
    // Against where the branch left the base, whose line numbers SonarQube reported.
    changedRanges: async (dir: string, file: string) =>
      git.changedRanges(dir, await git.mergeBase(dir, baseRef), file),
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
    tirionRan: () => {
      night.consecutiveUnavailable = 0;
    },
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
    trustPolicy: policy,
    sonarProjectKey: config.sonar.projectKey,
    subscription: isSubscription(tirion.env),
    drain: stopper.signal,
    shouldStop: stopper.shouldStop,
    drills: readDrills(process.env, log),
  };
}

function createCycleDeps(shared: Shared): CycleDeps {
  const { config, log, ledger, save, stopper, night } = shared;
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
    night,
    pause: { isPaused, sleep },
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

/** Recomputes the stored Trust Scores; only the local ledger is written. */
async function rescoreLedger(): Promise<void> {
  const { policy } = loadConfig();
  const ledger = loadLedger();
  // Not guarded: scores must not be overwritten as if nothing were remembered.
  const memory = await startShiftMemory(createLogger());
  const summary = await rescore({ ledger, memory, policy });
  saveLedger(ledger);
  console.log(summary);
}

interface BotContext {
  config: Config;
  log: Log;
  phone: Telegram;
  memory: ShiftMemory;
  ledger: () => Ledger;
  save: (ledger: Ledger) => void;
}

function createBotDeps(context: BotContext): BotDeps {
  const { config, log, phone, memory, ledger, save } = context;
  const now = (): Date => new Date();
  return {
    phone,
    ownerChatId: process.env.TELEGRAM_OWNER_CHAT_ID?.trim() ?? "",
    log,
    github: createGitHub(config),
    memory,
    ledger,
    save,
    tirionBudget: config.budgets.tirionCallsPerNight,
    report: async () => {
      await publishReport({ ledger: ledger(), now: now(), send: phone.send });
    },
    stateDir: STATE_DIR,
    stopFile: STOP_FILE,
    runsDir: "runs",
    now,
  };
}

/** The bot on its own: reads the ledger afresh each time, as other commands write it too. */
async function bot(): Promise<void> {
  const config = loadConfig();
  const log = createLogger();
  const phone = createPhone(log);
  if (!phone.enabled) {
    console.log(TELEGRAM_UNSET);
    return;
  }
  const memory = await startShiftMemory(log);
  const context = { config, log, phone, memory, ledger: () => loadLedger(), save: saveLedger };
  const stopper = createStopper(log, STOP_FILE);
  const release = handleSignals(stopper);
  try {
    await runBot(createBotDeps(context), stopper.signal);
  } finally {
    release();
  }
}

/** Serves the live dashboard, or writes one static snapshot of it. It only reads. */
async function dashboard({ port = DASHBOARD_PORT, exportTo }: CliArgs): Promise<void> {
  const read = createStateReader({ config: loadConfig(), memory: openShiftMemory() });
  if (exportTo !== undefined) {
    const path = join(EXPORT_DIR, exportTo);
    await exportSnapshot(path, loadPage(), read);
    console.log(`Snapshot written to ${path}`);
    return;
  }
  await startDashboard({ port, page: loadPage(), read });
  console.log(`Dashboard on http://127.0.0.1:${port} (Ctrl+C to stop)`);
}

async function work(args: CliArgs): Promise<void> {
  const config = loadConfig();
  const fileLog = createLogger();
  const phone = createPhone(fileLog);
  if (!phone.enabled) fileLog({ agent: "telegram", event: "telegram_disabled" });
  const alerter = createAlerter(phone.send);
  const log = withListener(fileLog, alerter.listener);
  const ledger = loadLedger();
  const stopper = createStopper(log, STOP_FILE);
  const rawMemory = await startShiftMemory(log);
  const memory = guardMemory(rawMemory, log);
  await backfillMemory(ledger, memory, log);
  const save = (): void => saveLedger(ledger);
  const nightState: NightState = { consecutiveUnavailable: 0 };
  const deps = createCycleDeps({ config, log, ledger, stopper, memory, save, night: nightState });
  const cycle = (options: CycleOptions) => runCycle(deps, options);
  const release = handleSignals(stopper);
  // The unguarded memory: the bot must tell the owner when `/forget` failed.
  const context = { config, log, phone, memory: rawMemory, ledger: () => ledger, save };
  const stopBot = startBot(createBotDeps(context));
  const shiftPath = within(STATE_DIR, "shift.json");
  try {
    if (args.command === "once") {
      // Inside a running shift this cycle spends that shift's budget.
      deps.shiftStart = runningShift(shiftPath, deps.now())?.startedAt;
      reportRestart(ledger, log, checkpointDir);
      await cycle(args);
      return;
    }
    const loop = config.loop;
    const night = { cycle, ledger, log, stopper, sleep, checkpointDir, loop, night: nightState };
    const morningReport = async (): Promise<void> => {
      await alerter.flush();
      await publishReport({ ledger, now: deps.now(), send: phone.send });
    };
    const hours = args.hours ?? config.loop.hours;
    const shift = openShift({ path: shiftPath, now: deps.now(), hours, fresh: args.fresh });
    deps.shiftStart = shift.startedAt;
    const pushLogs = createLogPush({ run: runCommand, log, cwd: process.cwd() });
    await runNight(
      { ...night, now: deps.now, report: morningReport, isPaused, pushLogs },
      { hours, endsAt: shift.endsAt, resumed: shift.resumed },
    );
  } finally {
    release();
    await alerter.flush();
    await stopBot();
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
    const log = createLogger();
    const memory = guardMemory(await startShiftMemory(log), log);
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
    console.log(await decide(args, loadLedger(), await startShiftMemory(createLogger())));
  } else if (args.command === "rescore") {
    await rescoreLedger();
  } else if (args.command === "bot") {
    await bot();
  } else if (args.command === "dashboard") {
    await dashboard(args);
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
