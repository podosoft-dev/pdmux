import { describe, expect, it } from "bun:test";

import { judgeCost } from "./workflows.service.js";

type Steps = Parameters<typeof judgeCost>[0];

const step = (nodeType: string, output: Record<string, unknown> | null, carriedFromRunId: string | null = null): Steps[number] =>
  ({ nodeType, output, carriedFromRunId }) as unknown as Steps[number];

describe("[TC-PDFLOW-707] a run's AI cost counts judge steps and the AI's answers to the CLI", () => {
  it("adds what both reported, every pass", () => {
    expect(judgeCost([step("agent.judge", { costUsd: 0.04 }), step("agent.task", { costUsd: 0.037304 }), step("agent.task", { costUsd: 0.01 })])).toBe(0.087304);
  });

  it("says nothing when only rules answered, or nothing reported a cost", () => {
    expect(judgeCost([step("agent.task", { decisions: [{}], costUsd: 0 }), step("agent.task", null), step("agent.judge", { costUsd: null })])).toBeNull();
  });

  it("leaves out a carried-over step, and a cost another kind of step puts out", () => {
    expect(judgeCost([step("agent.task", { costUsd: 0.5 }, "earlier"), step("host.exec", { costUsd: 9 }), step("agent.judge", { costUsd: 0 })])).toBe(0);
  });
});
