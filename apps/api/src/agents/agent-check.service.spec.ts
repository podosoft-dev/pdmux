import { afterEach, describe, expect, it, spyOn } from "bun:test";

import {
  CHECK_LIMITS,
  CHECK_NO_RECORD_REASONS,
  CHECK_REASONS,
  CHECK_REF_PATTERN,
  CHECK_REMOTE_PATTERN,
  CHECK_TOOL_PATTERN,
} from "@pdmux/core";
import {
  CHECK_REF_PATTERN as PROTOCOL_REF_PATTERN,
  CHECK_REMOTE_PATTERN as PROTOCOL_REMOTE_PATTERN,
  CHECK_TOOL_PATTERN as PROTOCOL_TOOL_PATTERN,
  SESSION_CHECK_LIMITS,
  SESSION_CHECK_NO_RECORD,
  SESSION_CHECK_REASONS,
  type AgentDownstream,
} from "@pdmux/protocol";

import { ProductLogger } from "../logging/product-logger";
import { AgentCheckService, type SessionCheckRequest } from "./agent-check.service";

const HOST = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

const request: SessionCheckRequest = {
  backend: "tmux",
  tmuxId: "$4",
  since: "33333333-3333-4333-8333-333333333333",
  rules: [{ id: "push", kind: "didNot", tool: "Bash", command: "git\\s+push\\s+--token=hunter2" }],
  timeoutMs: 1_000,
};

function service(connected = true): { checks: AgentCheckService; sent: Array<{ hostId: string; frame: AgentDownstream }> } {
  const sent: Array<{ hostId: string; frame: AgentDownstream }> = [];
  const checks = new AgentCheckService({
    sendToHost: (hostId, frame) => {
      sent.push({ hostId, frame });
      return connected;
    },
  });
  return { checks, sent };
}

const spies: Array<{ mockRestore(): void }> = [];
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

describe("AgentCheckService", () => {
  it("[TC-PDAUTO-068] sends the check as its frame, settles on the same host's answer only, and logs counts, never a pattern", async () => {
    const lines: string[] = [];
    spies.push(spyOn(ProductLogger.prototype, "log").mockImplementation((message: unknown) => void lines.push(String(message))));
    const { checks, sent } = service();
    const answered = checks.run(HOST, request);
    expect(sent).toHaveLength(1);
    const frame = sent[0]?.frame;
    if (frame?.type !== "sessionCheck") throw new Error("not a session check frame");
    expect(frame.check).toMatchObject({ ...request });
    const verdicts = [{ id: "push", passed: true, reason: "not-called", count: 0 }];
    // Another host's agent cannot settle this check, even with its id.
    checks.settle(OTHER, { commandId: frame.check.commandId, code: "ok", message: "", verdicts: [{ id: "push", passed: false, reason: "called", count: 1 }] });
    checks.settle(HOST, { commandId: frame.check.commandId, code: "ok", message: "", verdicts });
    expect(await answered).toEqual({ commandId: frame.check.commandId, code: "ok", message: "", verdicts, sent: true });
    expect(lines.join("\n")).not.toContain("hunter2");
    expect(lines.join("\n")).not.toContain("push");
  });

  it("[TC-PDAUTO-069] refuses a check the contract refuses before it leaves, says an offline host, and answers AGENT_SILENT past the deadline", async () => {
    const { checks, sent } = service();
    const bad = await checks.run(HOST, { ...request, rules: [{ id: "Bad id", kind: "git", test: "clean" }] });
    expect(bad).toMatchObject({ code: "CHECK_INVALID", sent: false });
    expect(sent).toHaveLength(0);

    const offline = service(false);
    expect(await offline.checks.run(HOST, request)).toMatchObject({ code: "HOST_OFFLINE", sent: false });

    const silent = await checks.run(HOST, request);
    expect(silent).toMatchObject({ code: "AGENT_SILENT", sent: true, verdicts: [] });
  }, 15_000);

  it("[TC-PDAUTO-070] the definition's limits, patterns and reasons are the contract's", () => {
    expect(CHECK_LIMITS.rules).toBe(SESSION_CHECK_LIMITS.rules);
    expect(CHECK_LIMITS.pattern).toBe(SESSION_CHECK_LIMITS.pattern);
    expect(CHECK_LIMITS.atLeast).toBe(SESSION_CHECK_LIMITS.calls);
    expect(CHECK_LIMITS.ahead).toBe(SESSION_CHECK_LIMITS.ahead);
    expect(CHECK_REF_PATTERN.source).toBe(PROTOCOL_REF_PATTERN.source);
    expect(CHECK_REMOTE_PATTERN.source).toBe(PROTOCOL_REMOTE_PATTERN.source);
    expect(CHECK_TOOL_PATTERN.source).toBe(PROTOCOL_TOOL_PATTERN.source);
    expect([...CHECK_REASONS].sort()).toEqual([...SESSION_CHECK_REASONS].sort());
    expect([...CHECK_NO_RECORD_REASONS].sort()).toEqual([...SESSION_CHECK_NO_RECORD].sort());
  });

  it("[TC-PDAUTO-092] a rule on what the run changed goes out with its scope and the note it compares with", () => {
    const { checks, sent } = service();
    const startNote = "44444444-4444-4444-8444-444444444444";
    void checks.run(HOST, { ...request, startNote, rules: [{ id: "mine", kind: "git", test: "clean", scope: "run" }, { id: "all", kind: "git", test: "clean" }] });
    const frame = sent[0]?.frame;
    if (frame?.type !== "sessionCheck") throw new Error("not a session check frame");
    expect(frame.check.startNote).toBe(startNote);
    expect(frame.check.rules).toEqual([{ id: "mine", kind: "git", test: "clean", scope: "run" }, { id: "all", kind: "git", test: "clean" }]);
    // A check that does not ask sends neither: the frame an older server sent.
    void checks.run(HOST, request);
    const plain = sent[1]?.frame;
    if (plain?.type !== "sessionCheck") throw new Error("not a session check frame");
    expect(plain.check).not.toHaveProperty("startNote");
    expect(plain.check.rules[0]).not.toHaveProperty("scope");
  });

  it("[TC-PDAUTO-093] the server knows every reason a run rule answers, and which of them mean the host cannot tell", () => {
    const run = ["run-clean", "run-uncommitted", "run-unpushed", "run-no-upstream", "run-start-unknown", "run-start-partial"];
    for (const reason of run) expect(CHECK_REASONS).toContain(reason);
    expect(CHECK_NO_RECORD_REASONS.filter((reason) => reason.startsWith("run-")).sort()).toEqual(["run-start-partial", "run-start-unknown"]);
  });
});
