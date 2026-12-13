import { compareVersionStrings } from "@pdmux/protocol";

/**
 * The first agent version that understands each thing a workflow step may ask a host for.
 *
 * ⚠ AN OLDER AGENT DOES NOT ANSWER "UNSUPPORTED": it validates every frame against the
 * contract it was built with and drops one it cannot parse, so the step would only time
 * out. The engine checks the host's reported version first and fails the step at once
 * with `AGENT_TOO_OLD`, which names what to do.
 */
export const AGENT_FLOOR = {
  /** `dispatch` actions `keys` and `interrupt`. */
  dispatchKeys: "0.1.47",
  /** `dispatch` `permissionMode: "plan"`. */
  planMode: "0.1.47",
  /** `exec` with `stdin`. */
  execStdin: "0.1.47",
} as const;

export type AgentFloor = keyof typeof AGENT_FLOOR;

/** Whether a host's agent is new enough. An unknown or unreadable version is not. */
export function agentAtLeast(version: string | null | undefined, floor: AgentFloor): boolean {
  if (!version) return false;
  return (compareVersionStrings(version, AGENT_FLOOR[floor]) ?? -1) >= 0;
}

export const AGENT_TOO_OLD = "AGENT_TOO_OLD";

/** The message a step fails with when the host's agent is older than the floor. */
export function agentTooOldMessage(floor: AgentFloor): string {
  return `This step needs agent ${AGENT_FLOOR[floor]} or newer on the host. Update the agent from the Hosts screen.`;
}

/**
 * The floor a dispatch needs, or null when every agent that takes dispatches understands it.
 * One rule for the workflow engine and the REST and MCP paths, which all end in the same frame.
 */
export function dispatchFloor(action: string, request: { permissionMode?: string }): AgentFloor | null {
  if (action === "keys" || action === "interrupt") return "dispatchKeys";
  if (action === "start" && request.permissionMode === "plan") return "planMode";
  return null;
}
