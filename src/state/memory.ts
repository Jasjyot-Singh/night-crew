import {
  FileMemoryStore,
  createMemoryRecord,
  type MemoryQuery,
  type MemoryRecord,
} from "@future-agi/omega-memory";
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { writeJsonAtomic } from "./ledger.ts";
import { localDate, type Log } from "./logger.ts";

const DEFAULT_PATH = "state/memory.json";
/** More than a night can write, so a search never cuts a rule's examples short. */
const SEARCH_LIMIT = 1000;

export type Outcome = "passed" | "failed" | "gave_up";
export type Decision = "merged" | "rejected";

export interface OutcomeInput {
  rule: string;
  file: string;
  outcome: Outcome;
  reason?: string;
  attempt: number;
  pr?: number;
}

export interface DecisionInput {
  rule: string;
  file: string;
  pr: number;
  decision: Decision;
  by: string;
}

export interface ExampleInput {
  rule: string;
  file: string;
  before: string;
  after: string;
}

export interface RuleStats {
  successes: number;
  failures: number;
  rejections: number;
}

export const NO_STATS: RuleStats = { successes: 0, failures: 0, rejections: 0 };

/** What Night Crew remembers between shifts. */
export interface ShiftMemory {
  recordOutcome(input: OutcomeInput): Promise<void>;
  recordDecision(input: DecisionInput): Promise<void>;
  recordExample(input: ExampleInput): Promise<void>;
  ruleStats(rule: string): Promise<RuleStats>;
  /** Whether this rule and file have any outcome, or a rejection by a human. */
  has(what: "outcome" | "rejected", rule: string, file: string): Promise<boolean>;
  /** The newest first. */
  examples(rule: string, limit: number): Promise<ExampleInput[]>;
  /** Deletes the memories of one rule, or all of them. */
  forget(rule?: string): Promise<void>;
}

type NewRecord = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;

/** The part of an Omega memory store that Shift Memory uses. */
export interface RecordStore {
  put(record: NewRecord): Promise<unknown>;
  list(): Promise<MemoryRecord[]>;
  search(query: MemoryQuery): Promise<{ record: MemoryRecord }[]>;
  delete(id: string): Promise<boolean>;
}

type Kind = "outcome" | "decision" | "example";

const exampleTag = (rule: string): string => `example:${rule}`;

function record(kind: Kind, content: string, tags: string[], data: object) {
  return {
    kind: "episodic" as const,
    scope: "global" as const,
    content,
    tags,
    importance: 0.5,
    metadata: { type: kind, ...data } as MemoryRecord["metadata"],
  };
}

/** A record without its `undefined` fields, which a store cannot persist. */
const defined = <T extends object>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;

function count(records: MemoryRecord[], key: string, value: string): number {
  return records.filter((r) => r.metadata?.[key] === value).length;
}

/**
 * `open` is asked for every operation: a file store caches what it read, and another process (the
 * `decide` command) may have written since.
 */
export function createShiftMemory(open: () => RecordStore): ShiftMemory {
  const ofRule = async (store: RecordStore, rule?: string): Promise<MemoryRecord[]> => {
    const all = await store.list();
    return rule === undefined ? all : all.filter((r) => r.metadata?.rule === rule);
  };

  return {
    async recordOutcome(input) {
      const { rule, file, outcome, attempt } = input;
      const content = `${rule} ${outcome} in ${file}, attempt ${attempt}`;
      await open().put(record("outcome", content, [rule], defined(input)));
    },
    async recordDecision(input) {
      const { rule, file, pr, decision, by } = input;
      const content = `${rule} in ${file}: pull request ${pr} ${decision} by ${by}`;
      await open().put(record("decision", content, [rule], input));
    },
    async recordExample(input) {
      const { rule, file, before, after } = input;
      const content = `${rule} accepted fix in ${file}\nBefore:\n${before}\nAfter:\n${after}`;
      await open().put(record("example", content, [rule, exampleTag(rule)], input));
    },
    async ruleStats(rule) {
      const records = await ofRule(open(), rule);
      return {
        successes: count(records, "outcome", "passed"),
        // A give-up only sums up failed attempts, which are counted already.
        failures: count(records, "outcome", "failed"),
        rejections: count(records, "decision", "rejected"),
      };
    },
    async has(what, rule, file) {
      const [key, value] = what === "outcome" ? ["type", "outcome"] : ["decision", "rejected"];
      const records = await ofRule(open(), rule);
      return records.some((r) => r.metadata?.file === file && r.metadata[key] === value);
    },
    async examples(rule, limit) {
      const found = await open().search({
        text: rule,
        scopes: ["global"],
        tags: [exampleTag(rule)],
        limit: SEARCH_LIMIT,
      });
      return found
        .map((hit) => hit.record)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, limit)
        .map((r) => r.metadata as unknown as ExampleInput)
        .map(({ file, before, after }) => ({ rule, file, before, after }));
    },
    async forget(rule) {
      const store = open();
      for (const { id } of await ofRule(store, rule)) await store.delete(id);
    },
  };
}

/** Omega records in a plain JSON file; its search only filters by tag. */
function jsonStore(file: string): RecordStore {
  const read = (): MemoryRecord[] =>
    existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as MemoryRecord[]) : [];
  return {
    async put(record) {
      writeJsonAtomic(file, [...read(), createMemoryRecord(record)]);
    },
    list: async () => read(),
    async search({ tags = [] }) {
      const found = read().filter((r) => r.tags.some((tag) => tags.includes(tag)));
      return found.map((record) => ({ record }));
    },
    async delete(id) {
      const all = read();
      const kept = all.filter((r) => r.id !== id);
      writeJsonAtomic(file, kept);
      return kept.length < all.length;
    },
  };
}

/** `FileMemoryStore` locks with a symlink, which Windows may refuse to an ordinary user. */
export function canSymlink(path: string): boolean {
  const probe = `${path}.${process.pid}.probe`;
  mkdirSync(dirname(path), { recursive: true });
  try {
    symlinkSync("probe", probe);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return false;
    throw error;
  }
  unlinkSync(probe);
  return true;
}

const fallbackPath = (path: string): string => path.replace(/\.json$/, ".fallback.json");

const omegaStore = (path: string): RecordStore =>
  new FileMemoryStore(path, { embedder: null, lexical: true });

/**
 * Shift Memory in a file, with Omega's lexical recall only (no embedding model). Where
 * `FileMemoryStore` cannot write, the records go to `<name>.fallback.json`, which stays in use
 * until `startShiftMemory` has migrated it so that nothing is forgotten.
 */
export function openShiftMemory(path = DEFAULT_PATH, canLink = canSymlink): ShiftMemory {
  const fallback = fallbackPath(path);
  return createShiftMemory(() =>
    existsSync(fallback) || !canLink(path) ? jsonStore(fallback) : omegaStore(path),
  );
}

/** A record without what a store assigns itself, with its keys in a fixed order. */
function identity({ content, tags, metadata }: MemoryRecord): string {
  const sorted = Object.entries(metadata ?? {}).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify([content, tags, sorted]);
}

/** Copies the records `target` does not have yet; returns how many. */
async function copyRecords(source: RecordStore, target: RecordStore): Promise<number> {
  const present = new Map<string, number>();
  for (const key of (await target.list()).map(identity)) present.set(key, (present.get(key) ?? 0) + 1);
  // Oldest first, so that the newest stays the newest.
  const records = (await source.list()).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  let copied = 0;
  for (const found of records) {
    const key = identity(found);
    const left = present.get(key) ?? 0;
    if (left > 0) {
      present.set(key, left - 1);
      continue;
    }
    const { id: _id, createdAt: _createdAt, updatedAt: _updatedAt, ...input } = found;
    await target.put(input);
    copied += 1;
  }
  return copied;
}

/** A name for the migrated file that does not overwrite an earlier one. */
function migratedPath(path: string, now: Date): string {
  const base = path.replace(/\.json$/, `.fallback.migrated-${localDate(now)}`);
  let candidate = `${base}.json`;
  for (let n = 2; existsSync(candidate); n += 1) candidate = `${base}-${n}.json`;
  return candidate;
}

async function migrate(path: string, log: Log, now: Date): Promise<void> {
  const fallback = fallbackPath(path);
  try {
    const count = await copyRecords(jsonStore(fallback), omegaStore(path));
    const renamed = migratedPath(path, now);
    renameSync(fallback, renamed);
    log({ agent: "memory", event: "memory_migrated", data: { count, renamed } });
  } catch (error) {
    // The fallback file stays, and with it the fallback backend.
    const message = error instanceof Error ? error.message : String(error);
    const data = { operation: "migrate", error: message };
    log({ agent: "memory", event: "memory_failed", level: "warn", data });
  }
}

export interface StartMemoryOptions {
  path?: string;
  canLink?: (path: string) => boolean;
  now?: () => Date;
}

/**
 * `openShiftMemory` for the start of a process: moves a fallback file into the real store where
 * symlinks work now, and logs which backend is used.
 */
export async function startShiftMemory(
  log: Log,
  { path = DEFAULT_PATH, canLink = canSymlink, now = () => new Date() }: StartMemoryOptions = {},
): Promise<ShiftMemory> {
  const linkable = canLink(path);
  if (linkable && existsSync(fallbackPath(path))) await migrate(path, log, now());
  const backend = linkable && !existsSync(fallbackPath(path)) ? "omega-file" : "fallback";
  log({ agent: "memory", event: "memory_backend", data: { backend } });
  return openShiftMemory(path, canLink);
}

/** Memory must never stop a fix: a failing call logs a warning and answers as if nothing is known. */
export function guardMemory(memory: ShiftMemory, log: Log): ShiftMemory {
  async function guard<T>(operation: string, fallback: T, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const data = { operation, error: message };
      log({ agent: "memory", event: "memory_failed", level: "warn", data });
      return fallback;
    }
  }
  return {
    recordOutcome: (input) => guard("recordOutcome", undefined, () => memory.recordOutcome(input)),
    recordDecision: (input) => guard("recordDecision", undefined, () => memory.recordDecision(input)),
    recordExample: (input) => guard("recordExample", undefined, () => memory.recordExample(input)),
    ruleStats: (rule) => guard("ruleStats", NO_STATS, () => memory.ruleStats(rule)),
    // Answers "yes" when unknown, so that nothing is recorded twice.
    has: (what, rule, file) => guard("has", true, () => memory.has(what, rule, file)),
    examples: (rule, limit) => guard("examples", [], () => memory.examples(rule, limit)),
    forget: (rule) => guard("forget", undefined, () => memory.forget(rule)),
  };
}
