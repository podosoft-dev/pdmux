import type { AgentRegistryService } from "../agents/agent-registry.service";
import type { LiveOutputs, LivePart } from "../agents/live-output";
import { REPORT_LINE_MAX, WITHHELD } from "./exec-report";
import { withoutTranscripts } from "./exec-attempts";
import type { WorkflowStep } from "./workflow.entity";

/**
 * What the run page is told of a command that runs.
 *
 * - `live`: what it printed so far. Nothing yet is an empty text.
 * - `unsupported`: the host's agent cannot send it. The output is there when the command ends.
 * - `ended`: no more comes. The step is not a command, or it no longer waits for one.
 */
export interface LiveStepView {
  state: "live" | "unsupported" | "withheld" | "ended";
  /** Whether the host's agent is connected: without it nothing new comes. */
  connected: boolean;
  /** Given back as `since`, so that a text that did not change is not sent again. */
  version: string | null;
  /** True when the text is the one `since` names; it is then left out. */
  unchanged?: true;
  stdout?: LivePart[];
  stderr?: LivePart[];
}

const ENDED: LiveStepView = { state: "ended", connected: false, version: null };

/**
 * A stream for a reader who does not get where a conversation is kept, by the rule of the run's detail (`withoutTranscripts`).
 *
 * ⚠ A LINE THAT IS STILL BEING WRITTEN IS NOT YET KNOWN. Where its start is missing too, it may be the rest of such a report line,
 * and the rule tells that by the line's end. Until the end is there the line is withheld, if it is short enough to be one.
 */
function withheldParts(parts: readonly LivePart[]): LivePart[] {
  return parts.map((part, index) => {
    const unfinished = part.missing && index === parts.length - 1 && !part.text.includes("\n") && part.text.length <= REPORT_LINE_MAX;
    if (unfinished && part.text !== "") return { ...part, text: WITHHELD };
    return { ...part, text: String(withoutTranscripts({ stdout: part.text, truncated: part.missing }).stdout) };
  });
}

/**
 * A step's output while its command runs, for somebody who may read the output in the run's detail. `withheld` is that detail's
 * own distinction: a member through a team share and below `operate` does not learn where a conversation is kept.
 */
export function liveStepView(
  step: Pick<WorkflowStep, "nodeType" | "status" | "dispatchId" | "hostId">,
  from: { live: Pick<LiveOutputs, "read">; registry: Pick<AgentRegistryService, "isConnected" | "commandAbility"> },
  reader: { withheld: boolean; since?: string | undefined },
): LiveStepView {
  if ((step.nodeType !== "host.exec" && step.nodeType !== "agent.run") || (step.status !== "running" && step.status !== "waiting" && step.status !== "queued")) return ENDED;
  const connected = step.hostId !== null && from.registry.isConnected(step.hostId);
  const { asked, text } = step.dispatchId ? from.live.read(step.dispatchId) : { asked: null, text: null };
  // ⚠ NOT KNOWN IS NOT "TOO OLD": only an agent that is connected and said so is.
  const unsupported = asked === false || (asked === null && step.hostId !== null && from.registry.commandAbility(step.hostId)?.execOutput === false);
  if (unsupported) return { state: "unsupported", connected, version: null };
  // ⚠ EVERY RUN OF CLAUDE BEGINS BY NAMING ITS FOLDER AND THE ACCOUNT'S: such a reader gets none of it, and is told so. "None yet" would be untrue.
  if (reader.withheld && step.nodeType === "agent.run") return { state: "withheld", connected, version: null };
  if (!text) return { state: "live", connected, version: null, stdout: [], stderr: [] };
  if (reader.since === text.version) return { state: "live", connected, version: text.version, unchanged: true };
  const shown = (parts: LivePart[]): LivePart[] => (reader.withheld ? withheldParts(parts) : parts);
  return { state: "live", connected, version: text.version, stdout: shown(text.stdout), stderr: shown(text.stderr) };
}
