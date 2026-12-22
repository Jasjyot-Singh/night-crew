import { readFileSync } from "node:fs";
import type { RuleRisk } from "./types.ts";

type Check<T> = (value: unknown, name: string) => T;
type Shape = Record<string, Check<unknown>>;
type Checked<S extends Shape> = { [K in keyof S]: ReturnType<S[K]> };

function invalid(name: string, expected: string, value: unknown): Error {
  const problem = value === undefined ? "is missing" : `must be ${expected}`;
  return new Error(`Invalid config: "${name}" ${problem}`);
}

function check<T>(expected: string, accepts: (value: unknown) => value is T): Check<T> {
  return (value, name) => {
    if (!accepts(value)) throw invalid(name, expected, value);
    return value;
  };
}

const isText = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

const text = check("a non-empty string", isText);
const textList = check(
  "an array of non-empty strings",
  (v): v is string[] => Array.isArray(v) && v.every(isText),
);
const positive = check("a positive number", (v): v is number => isNumber(v) && v > 0);
const count = check(
  "a positive integer",
  (v): v is number => Number.isInteger(v) && (v as number) > 0,
);
const nonNegative = check("a number of 0 or more", (v): v is number => isNumber(v) && v >= 0);
const DEFAULT_PUSH_LOGS_MINUTES = 60;
const pushMinutes: Check<number> = (value, name) =>
  value === undefined ? DEFAULT_PUSH_LOGS_MINUTES : nonNegative(value, name);
const DEFAULT_ITEMS_PER_CYCLE = 2;
const itemsPerCycle: Check<number> = (value, name) =>
	value === undefined ? DEFAULT_ITEMS_PER_CYCLE : count(value, name);
const repoName = check(
  'a repository name like "owner/name"',
  (v): v is string => typeof v === "string" && /^[\w.-]+\/[\w.-]+$/.test(v),
);
const httpUrl = check(
  "an http(s) URL",
  (v): v is string => typeof v === "string" && /^https?:\/\/\S+$/.test(v),
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function section<S extends Shape>(shape: S): Check<Checked<S>> {
  return (value, name) => {
    if (!isRecord(value)) throw invalid(name || "(root)", "an object", value);
    const entries = Object.entries(shape).map(([key, checkField]) => [
      key,
      checkField(value[key], name ? `${name}.${key}` : key),
    ]);
    return Object.fromEntries(entries) as Checked<S>;
  };
}

const textRecord = check(
  "an object with string values",
  (v): v is Record<string, string> =>
    isRecord(v) && Object.values(v).every((entry) => typeof entry === "string"),
);

const optionalTextRecord: Check<Record<string, string>> = (value, name) =>
  value === undefined ? {} : textRecord(value, name);

const RISKS: ReadonlySet<unknown> = new Set<RuleRisk>(["low", "medium", "high"]);
const riskRecord = check(
  'an object with "low", "medium" or "high" values',
  (v): v is Record<string, RuleRisk> =>
    isRecord(v) && Object.values(v).every((entry) => RISKS.has(entry)),
);
const ruleRisk: Check<Record<string, RuleRisk>> = (value, name) =>
  value === undefined ? {} : riskRecord(value, name);

const DEFAULT_LOW_RISK_PATHS = ["examples/"];
const lowRiskPaths: Check<string[]> = (value, name) =>
  value === undefined ? [...DEFAULT_LOW_RISK_PATHS] : textList(value, name);

const configShape = section({
  target: section({
    repo: repoName,
    baseBranch: text,
    localPath: text,
    worktreesPath: text,
    installCommand: text,
    testCommand: text,
    testTimeoutSec: positive,
  }),
  sonar: section({ baseUrl: httpUrl, organization: text, projectKey: text }),
  policy: section({
    allowedRules: textList,
    excludedPaths: textList,
    testedPaths: textList,
    maxIssuesPerItem: count,
    maxFilesChanged: count,
    maxChangedLines: count,
    recentChangeHours: nonNegative,
    ruleRisk,
    lowRiskPaths,
  }),
  budgets: section({ tirionCallsPerNight: count, prsPerNight: count, maxAttempts: count }),
  loop: section({
    cycleMinutes: positive,
    heartbeatMinutes: positive,
    hours: positive,
    pushLogsMinutes: pushMinutes,
		itemsPerCycle,
  }),
  tirion: section({
    command: text,
    timeoutSec: count,
    extraArgs: textList,
    env: optionalTextRecord,
  }),
});

export type Config = ReturnType<typeof configShape>;
export type TargetConfig = Config["target"];
export type PolicyConfig = Config["policy"];

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot read config file ${path}: ${detail}`, { cause: error });
  }
}

/** Loads and validates the config; `SONAR_ORG` and `TIRION_PATH` override their fields. */
export function loadConfig(
  path = "nightcrew.config.json",
  env: NodeJS.ProcessEnv = process.env,
): Config {
  const config = configShape(readJson(path), "");
  return {
    ...config,
    sonar: { ...config.sonar, organization: env.SONAR_ORG || config.sonar.organization },
    tirion: { ...config.tirion, command: env.TIRION_PATH || config.tirion.command },
  };
}
