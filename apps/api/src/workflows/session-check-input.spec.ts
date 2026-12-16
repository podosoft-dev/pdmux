import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { CHECK_INPUT_FIELD_PATTERN, CHECK_LIMITS, CHECK_NO_RECORD_REASONS, CHECK_REASONS, parseWorkflow, type SessionCheckRule } from "@pdmux/core";
import {
  CHECK_INPUT_FIELD_PATTERN as PROTOCOL_INPUT_FIELD_PATTERN,
  SESSION_CHECK_LIMITS,
  SESSION_CHECK_NO_RECORD,
  SESSION_CHECK_REASONS,
  sessionCheckRuleSchema,
} from "@pdmux/protocol";

import { engineFlow, engineHarness, type EngineHarness } from "./engine.fixture";

/**
 * A `session.check` rule with conditions on a tool's input, through the real engine: what is sent
 * to which agent, and what is kept of the answer. How a host reads the conditions is
 * `agent/internal/check/input_test.go`.
 */

setDefaultTimeout(20_000);

const open: EngineHarness[] = [];
afterEach(async () => {
  for (const h of open.splice(0)) await h.close();
});

const reviewed: SessionCheckRule = {
  id: "review",
  kind: "ran",
  tool: "Skill",
  input: [
    { field: "skill", pattern: "^code-review$" },
    { field: "args", pattern: "^(medium|high|xhigh|max)\\b" },
  ],
  afterLastChange: true,
};
const plain: SessionCheckRule = { id: "any", kind: "ran", tool: "Skill", afterLastChange: true };

const flow = (rules: SessionCheckRule[], branches = false): Record<string, unknown> =>
  engineFlow(
    [
      { id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } },
      { id: "ask", type: "agent.prompt", config: { text: "Review the change at medium" } },
      { id: "check", type: "session.check", config: { since: "ask", rules } },
      { id: "done", type: "notify", config: { title: "Reviewed" } },
      ...(branches ? [{ id: "bad", type: "notify", config: { title: "Not reviewed" } }, { id: "none", type: "notify", config: { title: "No record" } }] : []),
    ],
    [["start", "pick"], ["pick", "ask"], ["ask", "check"], ["check", "done", "pass"], ...(branches ? ([["check", "bad", "fail"], ["check", "none", "no-record"]] as Array<[string, string, string]>) : [])],
  );

/** A run whose prompt was sent, at its check. */
async function checking(rules: SessionCheckRule[], agentVersion: string, branches = false): Promise<{ h: EngineHarness; runId: string }> {
  const h = await engineHarness({ agentVersion });
  open.push(h);
  const { runId } = await h.start(flow(rules, branches));
  await h.finish(0, "done");
  return { h, runId };
}

describe("a rule with input conditions and the host's agent", () => {
  it("[TC-PDAUTO-122] is not sent to an agent that would ignore the conditions: the step fails and names the version", async () => {
    for (const version of ["0.1.49", "0.1.50", "0.1.50-dev.4+gabc"]) {
      const { h, runId } = await checking([plain, reviewed], version);
      expect(h.checks).toEqual([]);
      const check = (await h.steps(runId)).get("check");
      expect(check).toMatchObject({ status: "failed", code: "AGENT_TOO_OLD" });
      expect(check?.message).toContain("agent 0.1.51 or newer");
    }
  });

  it("[TC-PDAUTO-122] is sent whole to one that reads them", async () => {
    for (const version of ["0.1.51-dev.1+gabc", "0.1.51", "0.2.0"]) {
      const { h } = await checking([reviewed], version);
      expect(h.checks.map((request) => request.rules)).toEqual([[reviewed]]);
      expect(sessionCheckRuleSchema.parse(reviewed)).toEqual(reviewed);
    }
  });

  it("[TC-PDAUTO-123] rules without conditions go to an older agent as before", async () => {
    const { h, runId } = await checking([plain], "0.1.49");
    expect(h.checks.map((request) => request.rules)).toEqual([[plain]]);
    await h.answerCheck(0, { verdicts: [{ id: "any", passed: true, reason: "ran", count: 1 }] });
    expect((await h.steps(runId)).get("check")).toMatchObject({ status: "succeeded", branch: "pass" });
  });

  it("[TC-PDAUTO-124] an agent older than 0.1.49 is too old for any check", async () => {
    const { h, runId } = await checking([plain], "0.1.48");
    expect(h.checks).toEqual([]);
    const check = (await h.steps(runId)).get("check");
    expect(check).toMatchObject({ status: "failed", code: "AGENT_TOO_OLD" });
    expect(check?.message).toContain("agent 0.1.49 or newer");
  });
});

describe("what comes back of a rule with input conditions", () => {
  it("[TC-PDAGENT-395] a call the host kept no input of takes no-record, and without that line the step fails", async () => {
    const unsure = { verdicts: [{ id: "review", passed: false, reason: "input-not-recorded", count: 1 }] };
    const wired = await checking([reviewed], "0.1.51", true);
    await wired.h.answerCheck(0, unsure);
    expect((await wired.h.steps(wired.runId)).get("check")).toMatchObject({ status: "succeeded", branch: "no-record" });

    const bare = await checking([reviewed], "0.1.51");
    await bare.h.answerCheck(0, unsure);
    expect((await bare.h.steps(bare.runId)).get("check")).toMatchObject({ status: "failed", code: "CHECK_NO_RECORD" });
  });

  it("[TC-PDAUTO-121] the step, the run and the audit keep the verdict and no word of an input", async () => {
    const words = "hunter2 medium src/secret.ts";
    const { h, runId } = await checking([reviewed], "0.1.51", true);
    // An agent has no field for it; one that put the words in the text it may send is not quoted.
    await h.answerCheck(0, {
      message: `checked: ${words}`,
      verdicts: [{ id: "review", passed: false, reason: words, count: 1, input: { args: words } } as never],
    });
    const check = (await h.steps(runId)).get("check");
    expect(check?.output).toEqual({ branch: "fail", passed: 0, verdicts: [{ id: "review", passed: false, reason: "unknown", count: 1 }] });
    const steps = [...(await h.steps(runId)).values()];
    expect(JSON.stringify([steps, await h.run(runId), h.audits])).not.toContain("hunter2");
  });
});

describe("saving a rule with input conditions", () => {
  const issues = (rule: Record<string, unknown>): string[] => {
    const parsed = parseWorkflow(flow([{ ...reviewed, ...rule } as SessionCheckRule]));
    return parsed.ok ? [] : parsed.issues.map((issue) => `${issue.code} ${issue.path.slice(issue.path.indexOf(".rules[0]") + 9)}`);
  };

  it("[TC-PDAUTO-125] a pattern the host cannot run is refused at the condition", () => {
    expect(issues({})).toEqual([]);
    expect(issues({ input: [{ field: "skill", pattern: "(?=code)" }] })).toEqual(["CHECK_PATTERN_INVALID .input[0].pattern"]);
    expect(issues({ input: [{ field: "skill", pattern: "a" }, { field: "args", pattern: "((a{100}){100}){5}" }] })).toEqual(["CHECK_PATTERN_INVALID .input[1].pattern"]);
    expect(issues({ input: [{ field: "skill", pattern: "(" }] })).toEqual(["CHECK_PATTERN_INVALID .input[0].pattern"]);
    expect(issues({ input: [{ field: "skill", pattern: "" }] })).toEqual(["CHECK_PATTERN_INVALID .input[0].pattern"]);
  });

  it("[TC-PDPROTO-062] the definition's bounds, field names and reasons are the contract's", () => {
    expect(CHECK_LIMITS.inputs).toBe(SESSION_CHECK_LIMITS.inputs);
    expect(CHECK_LIMITS.pattern).toBe(SESSION_CHECK_LIMITS.pattern);
    expect(CHECK_INPUT_FIELD_PATTERN.source).toBe(PROTOCOL_INPUT_FIELD_PATTERN.source);
    expect([...CHECK_REASONS].sort()).toEqual([...SESSION_CHECK_REASONS].sort());
    expect([...CHECK_NO_RECORD_REASONS].sort()).toEqual([...SESSION_CHECK_NO_RECORD].sort());
    expect(SESSION_CHECK_NO_RECORD).toContain("input-not-recorded");
  });
});
