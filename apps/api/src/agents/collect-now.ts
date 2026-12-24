import { AppException } from "../common/app-exception";
import type { AgentAckService } from "./agent-ack.service";
import type { AgentRegistryService } from "./agent-registry.service";

export type CollectTarget = "heartbeat" | "repos" | "remote";

export interface CollectResult {
  hostId: string;
  what: CollectTarget;
  ackFrames: number;
}

export function isCollectTarget(value: unknown): value is CollectTarget {
  return value === "heartbeat" || value === "repos" || value === "remote";
}

/**
 * Asks a host's connected agent to report now, for the REST route and the MCP tool alike. The
 * caller has already found the host in its scope.
 */
export async function collectNow(
  deps: {
    agentRegistry: Pick<AgentRegistryService, "isConnected" | "sendToHost">;
    agentAck: Pick<AgentAckService, "ackAllRepos">;
  },
  hostId: string,
  what: CollectTarget,
): Promise<CollectResult> {
  if (!deps.agentRegistry.isConnected(hostId)) {
    throw new AppException("HOST_OFFLINE", "No agent is connected to this host", 409);
  }
  // Before the pass, so the agent does not rebuild what is stored already.
  const ackFrames = what === "repos" ? await deps.agentAck.ackAllRepos(hostId) : 0;
  deps.agentRegistry.sendToHost(hostId, { type: "collect", what });
  return { hostId, what, ackFrames };
}
