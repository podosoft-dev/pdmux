import type { MuxActivity } from "@pdmux/protocol";

import type { HostClock } from "../hosts/host-clock";

/**
 * A person's answer to the CLI's own question during a step, for the step's output.
 *
 * The agent reports keys a person typed through a pdmux viewer while the CLI asked (a
 * permission prompt, a choice) as `humanAnswerAt`, apart from `humanInputAt`: an answer
 * stops no lease and takes no `intervened` branch, so a run goes on when a person answers
 * for it. The step keeps that it happened and when; nothing about what was answered. An
 * older agent never reports it, and its keys stay typing, as before.
 *
 * `sinceMs` is when the step's request was sent (or the step started); whole seconds, as
 * the agent reports them, so an answer in the same second counts as after it. Empty when
 * there is none since. `servedAtMs` is when a person's answer through pdmux's own request (not a
 * key) was done, in ms, or null; the later of the two is kept.
 *
 * ⚠ `humanAnswerAt` COMES BY THE HOST'S CLOCK (`clock`) AND STAYS ON THE STEP BY THE SERVER'S, as every other time there.
 */
export function personAnswerOutput(activity: MuxActivity | undefined, sinceMs: number | null, clock: HostClock, servedAtMs: number | null = null): { humanAnswerAt?: string } {
  if (sinceMs === null) return {};
  const at = activity?.humanAnswerAt;
  const typed = at === undefined || (at + 1) * 1000 <= clock.toHost(sinceMs) ? -1 : clock.toServer(at * 1000);
  const served = servedAtMs === null || servedAtMs < sinceMs ? -1 : servedAtMs;
  const latest = Math.max(typed, served);
  return latest < 0 ? {} : { humanAnswerAt: new Date(latest).toISOString() };
}
