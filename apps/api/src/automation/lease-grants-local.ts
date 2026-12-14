import type { AgentLocalService } from "../agents/agent-local.service";
import { leaseResource, type AutomationSlots } from "./automation-slots";

/**
 * `pdmux-agent lease can <grant>`: does the lease a workflow run holds on the asking session
 * carry a grant a person's approval attached?
 *
 * ⚠ ONLY ITS OWN SESSION, AND ONLY NOW. The session is the one the agent found from the
 * calling process, on the host whose connection carried the question; nothing in the request
 * names another. The answer is read from the lease at the moment of asking, every time: the
 * agent keeps no answer, so a grant that ended answers "not held" on the next question.
 *
 * Writes nothing and is not audited one by one: attaching a grant and its end are.
 */
export function registerGrantOperations(local: Pick<AgentLocalService, "register">, slots: Pick<AutomationSlots, "grantsOn">): void {
  local.register("grantCheck", async (caller, request) => {
    const grant = request.grantCheck?.grant;
    if (!grant) return { code: "LOCAL_REQUEST_INVALID", message: "grantCheck needs the grant's name" };
    const lease = await slots.grantsOn(leaseResource(caller.hostId, caller.backend, caller.sessionKey));
    // A lease of another organization is not this host's to read; it answers as no lease at all.
    if (!lease || lease.organizationId !== caller.organizationId) {
      return { code: "ok", message: "No workflow run holds a lease on this session.", grantCheck: { held: false } };
    }
    const held = lease.names.includes(grant);
    return { code: "ok", message: held ? "" : `The lease on this session does not hold ${grant}.`, grantCheck: { held } };
  });
}
