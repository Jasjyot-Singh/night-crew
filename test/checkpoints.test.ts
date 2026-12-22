import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  outputStep,
  toolStep,
} from "@future-agi/omega-core";
import { describe, expect, it, vi } from "vitest";
import { checkpointSaver, clearCheckpoint, loadCheckpoint } from "../src/state/checkpoints.ts";
import { useTempCwd } from "./helpers.ts";

const temp = useTempCwd();

function fakeWorkflow(failSecond: { value: boolean }) {
  const calls: string[] = [];
  const tools = new ToolRegistry();
  for (const name of ["first", "second"]) {
    tools.register({
      name,
      description: name,
      inputSchema: { type: "object" },
      annotations: { readOnly: true },
      execute: async () => {
        if (name === "second" && failSecond.value) throw new Error("network down");
        calls.push(name);
        return { ok: true };
      },
    });
  }
  const { workflow } = defineWorkflow({
    name: "fake",
    steps: [inputStep(), toolStep("one", "first"), toolStep("two", "second"), outputStep()],
  });
  return { calls, workflow, runtime: new OmegaRuntime({ tools }) };
}

describe("checkpoints", () => {
  it("saves each checkpoint and resumes a failed run from it", async () => {
    const dir = join(temp(), "item-a");
    const log = vi.fn();
    const failSecond = { value: true };
    const { calls, workflow, runtime } = fakeWorkflow(failSecond);
    const runner = new AgentWorkflowRunner({
      runtime,
      journal: false,
      onEvent: checkpointSaver(dir, log),
    });

    // Omega reports a failed step in the result; it does not reject.
    expect((await runner.run(workflow, { input: "go" })).status).toBe("failed");
    const saved = loadCheckpoint(dir);
    expect(saved?.workflowRunId).toBeTruthy();
    expect(saved?.checkpoint.phase).toBe("failed");
    const lines = readFileSync(join(dir, "checkpoints.jsonl"), "utf8").trim().split("\n");
    expect(JSON.parse(lines.at(-1) ?? "")).toMatchObject({
      phase: "failed",
      completed: expect.arrayContaining(["one"]),
      next: [],
      at: expect.any(String),
    });
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "checkpoint",
        item: "item-a",
        data: { lastStep: "one", phase: "failed" },
      }),
    );
    expect(existsSync(join(dir, "checkpoint.json.tmp"))).toBe(false);

    failSecond.value = false;
    if (!saved) throw new Error("no checkpoint");
    const output = await runner.resume(workflow, { input: "go" }, { checkpoint: saved.checkpoint });
    expect(output.status).toBe("succeeded");
    expect(calls).toEqual(["first", "second"]);
  });

  it("ignores other events", async () => {
    const dir = join(temp(), "item-b");
    await checkpointSaver(dir, vi.fn())({
      kind: "workflow.started",
      timestamp: "t",
      workflowId: "w",
      workflowRunId: "r",
      traceId: "t",
    });
    expect(existsSync(dir)).toBe(false);
  });

  it("returns undefined without a checkpoint and clears the directory", async () => {
    const dir = join(temp(), "item-c");
    expect(loadCheckpoint(dir)).toBeUndefined();
    const { workflow, runtime } = fakeWorkflow({ value: false });
    const onEvent = checkpointSaver(dir, vi.fn());
    await new AgentWorkflowRunner({ runtime, journal: false, onEvent }).run(workflow, {
      input: "go",
    });
    expect(loadCheckpoint(dir)).toBeDefined();
    clearCheckpoint(dir);
    expect(existsSync(dir)).toBe(false);
  });
});
