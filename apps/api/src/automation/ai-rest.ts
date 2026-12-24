import { aiRests, uuidOf, type AutomationSlots } from "./automation-slots";

/**
 * An AI that failed on a host is left alone there for ten minutes, and on every host once it failed on two (`aiHosts` of `@pdmux/core`),
 * so that the next run tries another instead of failing the same way.
 *
 * ⚠ IT IS SAID TO HAVE FAILED, NOT TO BE USED UP. A CLI that did not start, or a turn that ended in a failure, does not say why: a model
 * that does not answer and a sign-in that ran out look the same. Only a measured account counts as used up.
 */
export const AI_REST_MS = 10 * 60_000;
/**
 * `judge-failed`: an `agent.judge` it was asked in ended in an error, or took too long. ⚠ THAT ONE IS FOR JUDGES AND RUNS WITHOUT A SCREEN
 * ONLY (`restsFor`): an option that its CLI refuses, or a question that takes long, says nothing of the sessions it works in.
 */
export const AI_REST_CAUSES = ["start-failed", "turn-failed", "judge-failed"] as const;
export type AiRestCause = (typeof AI_REST_CAUSES)[number];

export interface AiRest {
  hostId: string;
  why: AiRestCause;
  until: string;
  /** The run it failed in. */
  runId: string | null;
}

/** The hosts among `rests` where an AI rests for a session, or for a step without one (`alone`), which a session's failure counts for too. */
export const restsFor = (rests: readonly AiRest[], alone: boolean): Set<string> => new Set(rests.filter(({ why }) => alone || why !== "judge-failed").map(({ hostId }) => hostId));

/** One row for an AI and a host, and one for its judges there, however often it fails: a failure while it rests begins the ten minutes anew. */
export async function restAi(slots: AutomationSlots, { aiId, organizationId, hostId, runId, why }: { aiId: string; organizationId: string; hostId: string; runId: string; why: AiRestCause }, now: number): Promise<void> {
  const holderId = uuidOf(`${aiRests(aiId)}${hostId}${why === "judge-failed" ? "/judge" : ""}`);
  await slots.release(holderId);
  // Another failure of this moment wrote it down first, and that one will do.
  await slots.claim([{ resource: `${aiRests(aiId)}${hostId}/${why}`, organizationId, hostId, kind: "flow", holderId, runId, expiresAt: new Date(now + AI_REST_MS) }]);
}

/** Where the AIs of a scope rest now, by the AI's id. */
export async function restingAis(slots: AutomationSlots, organizationId: string): Promise<Map<string, AiRest[]>> {
  const found = new Map<string, AiRest[]>();
  for (const { resource, hostId, runId, expiresAt } of await slots.beginning("ai-rest:", organizationId)) {
    const [aiId = "", , why] = resource.slice("ai-rest:".length).split("/");
    const rests = found.get(aiId) ?? [];
    found.set(aiId, rests);
    rests.push({ hostId, why: AI_REST_CAUSES.find((cause) => cause === why) ?? "start-failed", until: expiresAt.toISOString(), runId: runId ?? null });
  }
  return found;
}

/** A person says the AI may be used again. How many hosts it rested on. */
export async function wakeAi(slots: AutomationSlots, aiId: string): Promise<number> {
  const rows = await slots.beginning(aiRests(aiId));
  for (const { holderId } of rows) await slots.release(holderId);
  return new Set(rows.map(({ hostId }) => hostId)).size;
}
