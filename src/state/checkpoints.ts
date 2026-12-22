import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import type {
  AgentWorkflowCheckpoint,
  AgentWorkflowStreamEventHandler,
} from "@future-agi/omega-core";
import { writeJsonAtomic } from "./ledger.ts";
import type { Log } from "./logger.ts";

export interface SavedCheckpoint {
  workflowRunId: string;
  checkpoint: AgentWorkflowCheckpoint;
}

const latestFile = (dir: string): string => join(dir, "checkpoint.json");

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
    appendFileSync(join(dir, "checkpoints.jsonl"), `${JSON.stringify(summary)}\n`);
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

export function clearCheckpoint(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}
