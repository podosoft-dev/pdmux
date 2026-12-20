import { setSystemTime } from "bun:test";
import { join } from "node:path";

import { Host } from "../hosts/host.entity";
import { conversationHost, type ConversationHost } from "./conversation-host.fixture";
import { HOST } from "./engine.fixture";
import { CONVERSATION_FLOOR_MS, type StepConversation } from "./step-conversation";
import { OWNER_SCOPE, plainFlow, teamFixture, type TeamFixture } from "./team-workflow.fixture";
import { WorkflowStep } from "./workflow.entity";

/** A run whose step says where its conversation is kept, with the file on a host's disk and the route that is asked for it. */

export const SAID = "S3CRET-WORDS";
export const PLACE = ".claude/projects/app/1f0c.jsonl";
export const line = (value: unknown): string => `${JSON.stringify(value)}\n`;
export const answer = (text: string): string => line({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
export const prompt = (text: string): string => line({ type: "user", message: { role: "user", content: text } });
/** The floor between two questions of a reader has passed. */
export const later = (): void => void setSystemTime(new Date(Date.now() + CONVERSATION_FLOOR_MS));
export const words = (conversation: StepConversation | undefined): string[] => (conversation?.entries ?? []).map((entry) => ("text" in entry ? entry.text : entry.kind));

export interface Open {
  f: TeamFixture;
  host: ConversationHost;
  workflowId: string;
  runId: string;
  stepId: string;
  path: string;
  ask(path?: string): Promise<{ status: number; code?: string; body: string; conversation?: StepConversation }>;
}

/** A run of the owner's whose one step ended and said where its conversation is kept; `place` is made absolute unless it is. */
export async function opened(output: (home: string) => Record<string, unknown> = (home) => ({ exitCode: 0, transcriptPath: join(home, PLACE) }), over: Partial<WorkflowStep> = {}): Promise<Open> {
  const host = await conversationHost();
  await host.put(PLACE, prompt("What is in it?") + answer(SAID));
  const f = await teamFixture({ agentFiles: host.files });
  const workflowId = await f.save(plainFlow());
  f.as("owner");
  const { run } = (await (await f.start(workflowId)).json()) as { run: { id: string } };
  const stepId = crypto.randomUUID();
  await f.db.getRepository(Host).insert({ id: HOST, organizationId: OWNER_SCOPE, label: "build-1" });
  await f.db.getRepository(WorkflowStep).insert({
    id: stepId, runId: run.id, organizationId: OWNER_SCOPE, nodeId: "build", nodeType: "host.exec", status: "succeeded", attempt: 0, wakes: 0, branch: null, output: output(host.home), code: null, message: null,
    hostId: HOST, wakeKind: null, wakeKey: null, deadlineAt: null, wakeAt: null, dispatchId: null, decision: null, carriedFromRunId: null, cleanup: false, pass: 0, startedAt: new Date(), finishedAt: new Date(), ...over,
  } as never);
  const path = `/workflows/runs/${run.id}/steps/${stepId}/conversation`;
  return {
    f, host, workflowId, runId: run.id, stepId, path,
    async ask(asked = path) {
      const response = await f.request("GET", asked);
      const body = await response.text();
      const read = JSON.parse(body) as { conversation?: StepConversation; error?: { code: string } };
      return { status: response.status, body, ...(read.error ? { code: read.error.code } : {}), ...(read.conversation ? { conversation: read.conversation } : {}) };
    },
  };
}
