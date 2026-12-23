import type { JobQueue } from "@podosoft/podokit-runtime";

import { FLOW_ADVANCE_JOB, FLOW_SAVED_JOB, FLOW_SESSIONS_JOB, FLOW_START_JOB, FLOW_STEP_JOB, FLOW_SWEEP_JOB, type WorkflowEngine } from "./workflow-engine";

/**
 * How many runs have the end of their sessions looked at at once. ⚠ SLOTS OF ITS OWN, not the one all other jobs share: each look
 * waits for a host's report and for its answer, up to 15 seconds, and no step of any run would go on meanwhile.
 */
const SESSIONS_AT_ONCE = 4;

/**
 * Registers what the engine does for each of its jobs. A job that fails here (the database away, say) leaves its step or run as it was;
 * the sweeper finds it within a minute.
 */
export function registerFlowJobs(queue: Pick<JobQueue, "process">, engine: Pick<WorkflowEngine, "start" | "advance" | "step" | "removeSaved" | "settleSessions" | "sweep">): void {
  void queue.process(FLOW_START_JOB, (payload) => engine.start(payload));
  void queue.process(FLOW_ADVANCE_JOB, (payload) => engine.advance(payload));
  void queue.process(FLOW_STEP_JOB, (payload) => engine.step(payload));
  void queue.process(FLOW_SAVED_JOB, (payload) => engine.removeSaved(payload));
  void queue.process(FLOW_SESSIONS_JOB, (payload) => engine.settleSessions(payload), { concurrency: SESSIONS_AT_ONCE });
  void queue.process(FLOW_SWEEP_JOB, () => engine.sweep());
}
