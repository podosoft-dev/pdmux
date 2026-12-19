import type { HostListChange } from "../hosts/hosts.service";
import type { HostEvents } from "./host-events";

/** Claims or notes as a host's leaving concerns them: both end there what the host had in that scope, and tell its screens. */
interface LeavesWithHost {
  hostLeft(hostId: string, organizationId: string): Promise<void>;
}

/**
 * Passes a change of the host list on: to the streams, and to the claims and the notes of the scope.
 * Neither leaves its organization, so a host that moved away ends its own there. A removed host's
 * went with its row, and an edited one may have another name: the screens that show them read again.
 */
export function hostListChanged(change: HostListChange, events: Pick<HostEvents, "publish" | "publishClaimsChanged" | "publishNotesChanged">, claims: LeavesWithHost | null, notes: LeavesWithHost | null): void {
  events.publish(change);
  if (change.type === "host.moved") {
    void claims?.hostLeft(change.hostId, change.scopeId).catch(() => undefined);
    void notes?.hostLeft(change.hostId, change.scopeId).catch(() => undefined);
  } else if (change.type === "host.removed" || change.type === "host.edited") {
    events.publishClaimsChanged(change.scopeId);
    events.publishNotesChanged(change.scopeId);
  }
}
