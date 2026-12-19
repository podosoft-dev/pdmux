import { answerSignIns, apiKeyTogether, type JudgeApiKey } from "./judge-login";
import { ANSWERING_STEPS, attemptCosts, attemptSignIns } from "./judge-attempts";
import { isCost, sumCosts } from "./reported-cost";
import type { StepView } from "./workflows.service";

/**
 * What a run's detail says of its costs beside `judgeCostUsd` (`judgeCost`). Like that sum, each counts every attempt and
 * leaves out the steps the run took over: the run before has those.
 */
const own = (steps: readonly StepView[]): StepView[] => steps.filter((step) => !step.carriedFromRunId);

/** What the run's commands reported to have cost (`exec-report.ts`); null when none did. Never part of `judgeCostUsd`. */
export function commandCost(steps: readonly StepView[]): number | null {
  const costs = own(steps).flatMap((step) => (step.nodeType === "host.exec" ? attemptCosts(step.output) : []));
  const total = sumCosts(costs.filter(isCost));
  return total === null ? null : Math.round(total * 1e6) / 1e6;
}

/** What the run's `agent.run` steps cost, as their CLI estimated; null when none said. Never part of `judgeCostUsd`. */
export function agentRunCost(steps: readonly StepView[]): number | null {
  const total = sumCosts(own(steps).flatMap((step) => (step.nodeType === "agent.run" ? attemptCosts(step.output) : [])).filter(isCost));
  return total === null ? null : Math.round(total * 1e6) / 1e6;
}

/** Whether the answers `judgeCostUsd` sums ran with an API key, as their CLI said; null when that is not known. */
export function judgeApiKey(steps: readonly StepView[]): JudgeApiKey | null {
  return apiKeyTogether(
    own(steps).flatMap((step) => (step.nodeType === "agent.judge" ? attemptSignIns(step.output) : ANSWERING_STEPS.has(step.nodeType) ? answerSignIns(step.output) : [])),
  );
}
