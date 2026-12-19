import { describe, expect, it } from "bun:test";

import { AGENT_RUN_ANSWER_MAX, AGENT_RUN_GRACE_MS, agentRunCommand, jobTimeLeft, readAgentRunEnd, transcriptPlace } from "./agent-run";
import { FakeHost, RUN_CONVERSATION, STREAM } from "./agent-run.fixture";
import { withoutTranscripts } from "./exec-attempts";
import { nextOutput } from "./judge-attempts";
import { agentRunCost, commandCost } from "./run-costs";
import { liveStepView } from "./live-step";
import { runForReadKey } from "./run-redaction";
import { judgeCost, type StepView } from "./workflows.service";

const host = new FakeHost();
const ID = "33333333-3333-4333-8333-333333333333";
const ended = (fields: Parameters<FakeHost["state"]>[1]) => readAgentRunEnd(host.state(ID, { state: "exited", exitCode: 0, stdout: STREAM, ...fields }));
const lines = STREAM.trimEnd().split("\n");
const CUT = "\n… 120000 bytes cut …\n";
const result = (change: Record<string, unknown>): string => [...lines.slice(0, -1), JSON.stringify({ ...(JSON.parse(lines.at(-1) ?? "{}") as object), ...change })].join("\n");

describe("what an agent.run ends with", () => {
  it("[TC-PDAUTO-384] the answer, the conversation, the turns, the cost and the sign-in of a real run", () => {
    expect(ended({})).toMatchObject({ problem: null, said: { answer: "done", answerCut: false, conversationId: RUN_CONVERSATION, turns: 2, costUsd: 0.00410228, apiKeySource: "none", exitCode: 0 } });
  });

  it("[TC-PDAUTO-384] an error, a non-zero exit and no result are failures that keep what is known", () => {
    expect(ended({ stdout: result({ is_error: true, result: "Not logged in" }) })).toMatchObject({ problem: { code: "AGENT_RUN_FAILED", message: "Not logged in" }, said: { costUsd: 0.00410228, conversationId: RUN_CONVERSATION } });
    expect(ended({ exitCode: 1 })?.problem?.code).toBe("AGENT_RUN_FAILED");
    const none = ended({ exitCode: 1, stdout: lines.slice(0, -1).join("\n"), stderr: "killed" });
    expect(none).toMatchObject({ problem: { code: "AGENT_RUN_NO_RESULT" }, said: { conversationId: RUN_CONVERSATION, stderr: "killed" } });
    expect(none?.said.costUsd).toBeUndefined();
  });

  it("[TC-PDAUTO-384] a result line that was cut is said to be cut, and no earlier one is taken for it", () => {
    const cut = ended({ truncated: true, stdout: `${STREAM}${CUT}lt":"half of an answer","is_error":false}\n` });
    expect(cut?.problem).toMatchObject({ code: "AGENT_RUN_NO_RESULT" });
    expect(cut?.problem?.message).toContain("too long");
    expect(cut?.said.answer).toBeUndefined();
  });

  it("[TC-PDAUTO-384] a long answer is cut between characters and says so", () => {
    const said = ended({ stdout: result({ result: `${"a".repeat(AGENT_RUN_ANSWER_MAX - 1)}😀😀` }) })?.said;
    expect(said?.answerCut).toBe(true);
    expect(String(said?.answer)).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  it("[TC-PDAUTO-384] where its conversation is kept follows from its folder and its id, also when it was cut short", () => {
    expect(ended({})?.said.transcriptPath).toBe(`~/.claude/projects/-home-me-work/${RUN_CONVERSATION}.jsonl`);
    const stopped = readAgentRunEnd(host.state(ID, { state: "stopped", exitCode: 143, stdout: lines.slice(0, 4).join("\n") }));
    expect(stopped?.said.transcriptPath).toBe(`~/.claude/projects/-home-me-work/${RUN_CONVERSATION}.jsonl`);
    expect(ended({ stdout: lines.slice(3).join("\n") })?.said.transcriptPath).toBeUndefined();
  });

  it("[TC-PDAUTO-432] a job whose end was lost keeps what its output still says, its cost among it, and no exit code", () => {
    const lost = (stdout: string) => readAgentRunEnd(host.state(ID, { state: "lost", stdout, stderr: "boom", message: "The job's supervisor is gone" }));
    expect(lost(lines.slice(0, 4).join("\n"))?.said).toEqual({ conversationId: RUN_CONVERSATION, transcriptPath: `~/.claude/projects/-home-me-work/${RUN_CONVERSATION}.jsonl`, apiKeySource: "none", stderr: "boom" });
    expect(lost(STREAM)?.said).toMatchObject({ answer: "done", costUsd: expect.any(Number) });
    for (const stdout of ["", STREAM]) expect(lost(stdout)).toMatchObject({ state: "lost", problem: null });
    expect(lost(STREAM)?.said).not.toHaveProperty("exitCode");
    expect(readAgentRunEnd(host.state(ID, { state: "unknown" }))?.said).toEqual({});
  });

  it("[TC-PDAUTO-384] no place is said where the rule is not known to hold", () => {
    const at = (cwd: unknown, id: string | null = ID) => transcriptPlace(`{"type":"system","subtype":"init","cwd":${JSON.stringify(cwd)},"session_id":"${id ?? ID}"}`, id);
    expect(at("/srv/My App_v1.2/ü")).toBe(`~/.claude/projects/-srv-My-App-v1-2--/${ID}.jsonl`);
    expect(at(`/${"a".repeat(199)}`)).toContain(`/-${"a".repeat(199)}/`);
    for (const cwd of [`/${"a".repeat(200)}`, "relative", "", null, 7]) expect(at(cwd)).toBeNull();
    for (const id of [null, "-".repeat(36), `${ID.slice(0, 35)}/`, "../../x"]) expect(at("/srv", id)).toBeNull();
    // Another conversation's first line, and one that is no first line of Claude's at all.
    expect(transcriptPlace(`{"type":"system","subtype":"init","cwd":"/srv","session_id":"44444444-4444-4444-8444-444444444444"}`, ID)).toBeNull();
    expect(transcriptPlace(`{"type":"user","cwd":"/srv","session_id":"${ID}"}\n{"type":"system","subtype":"init","cwd":"/cut`, ID)).toBeNull();
  });

  it("[TC-PDAUTO-384] who may not learn a command's place learns none of an attempt here", () => {
    const transcriptPath = String(ended({})?.said.transcriptPath);
    const held = nextOutput("agent.run", { costUsd: 0.5, conversationId: ID, transcriptPath }, { at: new Date(0), code: "AGENT_RUN_FAILED", message: "x" });
    expect((held?.previousAttempts as unknown[])[0]).toMatchObject({ transcriptPath });
    expect(JSON.stringify(withoutTranscripts({ ...held, transcriptPath }))).not.toContain(".claude");
  });

  it("[TC-PDAUTO-384] its cost is a sum of its own over every attempt, and a read key gets none of it", () => {
    const held = nextOutput("agent.run", { costUsd: 0.5, conversationId: ID }, { at: new Date(0), code: "AGENT_RUN_FAILED", message: "x" });
    const step = { nodeType: "agent.run", output: { ...held, answer: "private", costUsd: 0.25 }, carriedFromRunId: null, code: null, message: null } as unknown as StepView;
    expect([agentRunCost([step]), judgeCost([step]), commandCost([step])]).toEqual([0.75, null, null]);
    expect((held?.previousAttempts as unknown[])[0]).toMatchObject({ conversationId: ID, costUsd: 0.5 });
    const read = runForReadKey({ inputs: {}, steps: [step], agentRunCostUsd: 0.75 });
    expect([read.agentRunCostUsd as number | null, read.steps[0]?.output]).toEqual([null, null]);
  });

  it("[TC-PDAUTO-384] its live output is a command's, but a reader who may not learn the place gets no text", () => {
    const text = { version: "v", stdout: [{ text: STREAM, missing: false }], stderr: [] };
    const from = { live: { read: () => ({ asked: true, text }) }, registry: { isConnected: () => true, commandAbility: () => null } };
    const step = { nodeType: "agent.run", status: "waiting" as const, dispatchId: ID, hostId: ID };
    expect(JSON.stringify(liveStepView(step, from, { withheld: false }))).toContain("session_id");
    expect(JSON.stringify(liveStepView(step, from, { withheld: true }))).not.toContain("session_id");
  });

  it("[TC-PDAUTO-385] the command names the mode, never the prompt, and bypass is the CLI's own flag", () => {
    expect(agentRunCommand({ prompt: "s3cret", timeLimitMinutes: 5, model: "haiku", permissionMode: "bypass" })).toEqual({
      command: "claude", timeoutMs: 300_000, args: ["-p", "--output-format", "stream-json", "--verbose", "--permission-prompts", "none", "--dangerously-skip-permissions", "--model", "haiku"],
    });
    expect(agentRunCommand({ timeLimitMinutes: 5, permissionMode: "cli" }).args).not.toContain("--permission-mode");
  });

  it("[TC-PDAUTO-383] the host's limit is always the first of the two", () => {
    const deadline = 10 * 60_000 + AGENT_RUN_GRACE_MS;
    for (const now of [0, 60_000, 9 * 60_000]) expect(now + (jobTimeLeft(10 * 60_000, deadline, now) ?? 0) + AGENT_RUN_GRACE_MS).toBeLessThanOrEqual(deadline);
    expect(jobTimeLeft(10 * 60_000, deadline, 10 * 60_000)).toBeNull();
  });
});
