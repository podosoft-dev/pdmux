import { describe, expect, it } from "bun:test";
import type { QueryRunner } from "typeorm";
import { getMetadataArgsStorage } from "typeorm";
import { AddWorkflowStepHookNote1792950000000 } from "../migrations/1792950000000-AddWorkflowStepHookNote";
import { runForReadKey } from "./run-redaction";
import { WorkflowStep } from "./workflow.entity";
import type { StepView } from "./workflows.service";

const note = {
  program: "claude",
  state: "partial" as const,
  found: 10,
  expected: 11,
  missing: ["Interrupt"],
  fallbacks: [{ code: "boxBack" as const, seconds: 3 }],
  hostId: "host-1",
};

describe("[TC-PDFLOW-627] a step's hook note and a read-tier key", () => {
  it("[TC-PDFLOW-627] is carried for those who may read step records and withheld from a read key, like the output", () => {
    const step = { id: "s1", nodeId: "wait", nodeType: "agent.wait", status: "succeeded", output: { ended: "stop" }, hookNote: note } as unknown as StepView;
    const run = { inputs: { a: 1 }, steps: [step] };
    expect(run.steps[0]?.hookNote).toEqual(note);
    const read = runForReadKey(run);
    expect(read.steps[0]?.hookNote).toBeNull();
    expect(read.steps[0]?.output).toBeNull();
    expect(read.steps[0]?.status).toBe("succeeded");
  });
});

describe("[TC-PDFLOW-628] the hook note column", () => {
  it("[TC-PDFLOW-628] is added nullable and without a default, apart from the output, and dropped on the way down", async () => {
    const queries: string[] = [];
    const runner = { query: (sql: string): Promise<unknown[]> => (queries.push(sql), Promise.resolve([])) } as unknown as QueryRunner;
    await new AddWorkflowStepHookNote1792950000000().up(runner);
    expect(queries).toEqual([`ALTER TABLE "workflow_steps" ADD COLUMN "hookNote" jsonb`]);
    await new AddWorkflowStepHookNote1792950000000().down(runner);
    expect(queries.at(-1)).toBe(`ALTER TABLE "workflow_steps" DROP COLUMN "hookNote"`);
    const column = getMetadataArgsStorage().columns.find((entry) => entry.target === WorkflowStep && entry.propertyName === "hookNote");
    expect(column?.options).toMatchObject({ type: "jsonb", nullable: true });
    expect(column?.options).not.toHaveProperty("default");
  });
});
