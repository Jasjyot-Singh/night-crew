import {
  FileMemoryStore,
  createMemoryRecord,
  type MemoryQuery,
  type MemoryRecord,
} from "@future-agi/omega-memory";
import { existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { writeJsonAtomic } from "./ledger.ts";
import type { Log } from "./logger.ts";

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

/**
 * Shift Memory in a file, with Omega's lexical recall only (no embedding model). Where
 * `FileMemoryStore` cannot write, the records go to `<name>.fallback.json`, which stays in use
 * once it exists so that nothing is forgotten.
 */
export function openShiftMemory(path = DEFAULT_PATH): ShiftMemory {
  const fallback = path.replace(/\.json$/, ".fallback.json");
  return createShiftMemory(() => {
    if (existsSync(fallback) || !canSymlink(path)) return jsonStore(fallback);
    return new FileMemoryStore(path, { embedder: null, lexical: true });
  });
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
    examples: (rule, limit) => guard("examples", [], () => memory.examples(rule, limit)),
    forget: (rule) => guard("forget", undefined, () => memory.forget(rule)),
  };
}
