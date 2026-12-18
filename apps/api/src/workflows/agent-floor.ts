import { compareVersionStrings } from "@pdmux/protocol";

/**
 * The first agent version that understands each thing a workflow step may ask a host for.
 *
 * ⚠ AN OLDER AGENT DOES NOT ANSWER "UNSUPPORTED": it validates every frame against the
 * contract it was built with and drops one it cannot parse, so the step would only time
 * out. The engine checks the host's reported version first and fails the step at once
 * with `AGENT_TOO_OLD`, which names what to do.
 *
 * ⚠ EACH FLOOR CARRIES `-0`, as `MIN_SUPPORTED_AGENT` and `FS_RESOLVE_MIN_AGENT` do. A
 * prerelease sorts below its release, so a bare `0.1.47` would refuse a development build
 * of 0.1.47 (`0.1.47-dev.3+g…`) that has the feature; `-0` is the lowest prerelease.
 */
export const AGENT_FLOOR = {
  /** `dispatch` actions `keys` and `interrupt`. */
  dispatchKeys: "0.1.47-0",
  /** `dispatch` `permissionMode: "plan"`. */
  planMode: "0.1.47-0",
  /** `dispatch` `permissionMode: "planBypass"`. */
  planBypassMode: "0.1.48-0",
  /** `dispatch` `permissionMode: "auto"`, and the mode the CLI shows in its activity. */
  autoMode: "0.1.49-0",
  /** `exec` with `stdin`. */
  execStdin: "0.1.47-0",
  /** `sessionCheck`, and the record of tool calls it reads. */
  sessionCheck: "0.1.49-0",
  /**
   * A check rule's `input`: the first agent that records a tool's input and reads the conditions.
   * ⚠ AN OLDER ONE DOES NOT REFUSE THEM. It drops the field and counts any call of the tool, so a
   * rule with conditions would pass on the wrong call: it is never sent one (`checkFloor`).
   */
  checkInput: "0.1.51-0",
  /**
   * A start's consents (`acceptFolderTrust`, `acceptBypassWarning`) and its judge-only field:
   * the first agent that looks at the folder before trusting it (the home folder and above,
   * what lies below). An older one would trust a parent of every work folder, or ignore the
   * judge and press, so it is sent none of them (`SessionDispatchService`).
   */
  folderLookBelow: "0.1.49-0",
  /**
   * An ask's `id` and `dispatch` `askId`/`answer` on keys: the first agent that names each ask,
   * refuses an answer meant for another (`ASK_CHANGED`) and finds an answer's rows by their words.
   * An older one sends no id, and a step with `questions` gives its questions to a person.
   */
  askMatch: "0.1.49-0",
  /**
   * `dispatch` `permissionMode: "cli"`, a start with no permission flag. An older one is not
   * refused: it is sent `default`, which it starts with no flag too (`sentPermissionMode`).
   */
  cliMode: "0.1.52-0",
  /**
   * An `interrupt` answer's `activity.draftIsLastSent`: the first agent that says whether the text
   * left in the input box after its stop key is exactly the last text it typed there. With an older
   * one, `agent.stop` tells the run's own prompt from a person's text by `humanInputAt` alone.
   */
  draftIsLastSent: "0.1.52-0",
} as const;

export type AgentFloor = keyof typeof AGENT_FLOOR;

/** Whether a host's agent is new enough. An unknown or unreadable version is not. */
export function agentAtLeast(version: string | null | undefined, floor: AgentFloor): boolean {
  if (!version) return false;
  return (compareVersionStrings(version, AGENT_FLOOR[floor]) ?? -1) >= 0;
}

/** The release a floor names, as a person reads it: `0.1.49` for `0.1.49-0`. */
export function agentFloorRelease(floor: AgentFloor): string {
  return AGENT_FLOOR[floor].replace(/-0$/, "");
}

export const AGENT_TOO_OLD = "AGENT_TOO_OLD";

/** The message a step fails with when the host's agent is older than the floor. */
export function agentTooOldMessage(floor: AgentFloor): string {
  return `This step needs agent ${agentFloorRelease(floor)} or newer on the host. Update the agent from the Hosts screen.`;
}

/**
 * The mode a start's frame carries. `cli` goes only to an agent that knows it; an older one would
 * drop the frame, so it is sent `default`, which every agent before `cliMode` starts with no
 * permission flag, as `cli` asks.
 */
export function sentPermissionMode<M extends string>(mode: M | undefined, agentVersion: string | null | undefined): M | "default" {
  if (mode === undefined) return "default";
  return mode === "cli" && !agentAtLeast(agentVersion, "cliMode") ? "default" : mode;
}

/**
 * The floor a dispatch needs, or null when every agent that takes dispatches understands it.
 * One rule for the workflow engine and the REST and MCP paths, which all end in the same frame.
 */
export function dispatchFloor(action: string, request: { permissionMode?: string }): AgentFloor | null {
  if (action === "keys" || action === "interrupt") return "dispatchKeys";
  if (action === "start" && request.permissionMode === "plan") return "planMode";
  if (action === "start" && request.permissionMode === "planBypass") return "planBypassMode";
  if (action === "start" && request.permissionMode === "auto") return "autoMode";
  return null;
}
