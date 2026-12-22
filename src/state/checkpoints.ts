import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { basename } from "node:path";
import type {
  AgentWorkflowCheckpoint,
  AgentWorkflowStreamEventHandler,
} from "@future-agi/omega-core";
import { writeJsonAtomic } from "./ledger.ts";
import type { Log } from "./logger.ts";
import { within } from "./safePath.ts";

export interface SavedCheckpoint {
  workflowRunId: string;
  checkpoint: AgentWorkflowCheckpoint;
}

const latestFile = (dir: string): string => within(dir, "checkpoint.json");
const trailFile = (dir: string): string => within(dir, "checkpoints.jsonl");

function appendTrail(dir: string, line: object): void {
  appendFileSync(trailFile(dir), `${JSON.stringify(line)}\n`);
}

/** Omega `onEvent` handler that persists every checkpoint of one work item (cookbook 39). */
export function checkpointSaver(dir: string, log: Log): AgentWorkflowStreamEventHandler {
  return (event) => {
    const { kind, checkpoint, workflowRunId, timestamp } = event;
    if (kind !== "workflow.checkpointed" || !checkpoint) return;
    mkdirSync(dir, { recursive: true });
    writeJsonAtomic(latestFile(dir), { workflowRunId, checkpoint });
    const summary = {
      phase: checkpoint.phase,
      superstep: checkpoint.superstep,
      completed: checkpoint.completedNodeIds,
      next: checkpoint.nextNodeIds,
      at: timestamp,
    };
    appendTrail(dir, summary);
    log({
      agent: "workflow",
      event: "checkpoint",
      item: basename(dir),
      data: { lastStep: checkpoint.completedNodeIds.at(-1) ?? "none", phase: checkpoint.phase },
    });
  };
}

export function loadCheckpoint(dir: string): SavedCheckpoint | undefined {
  const file = latestFile(dir);
  if (!existsSync(file)) return undefined;
  return JSON.parse(readFileSync(file, "utf8")) as SavedCheckpoint;
}

/** Notes in the trail that a run was resumed at `step`. */
export function recordResume(dir: string, step: string, now = new Date()): void {
  appendTrail(dir, { resume: step, at: now.toISOString() });
}

export interface TrailEntry {
  name: string;
  at: string;
}

interface TrailLine {
  completed?: string[];
  resume?: string;
  at: string | number;
}

/** The steps in the order they completed, with the resumes between them. */
export function readTrail(dir: string): TrailEntry[] {
  if (!existsSync(trailFile(dir))) return [];
  let previous: string[] = [];
  return readFileSync(trailFile(dir), "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap((text) => {
      const { completed, resume, at } = JSON.parse(text) as TrailLine;
      const time = new Date(at).toISOString();
      if (!completed) return [{ name: `resume at ${resume}`, at: time }];
      const added = completed.filter((name) => !previous.includes(name));
      previous = completed;
      return added.map((name) => ({ name, at: time }));
    });
}

/** Forgets the saved run but keeps the item's trail. */
export function resetCheckpoint(dir: string): void {
  rmSync(latestFile(dir), { force: true });
}

export function clearCheckpoint(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}
