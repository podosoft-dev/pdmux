import type { SessionDispatchService } from "../automation/session-dispatch.service";
import type { HostsService } from "../hosts/hosts.service";
import type { TerminalRelayService } from "./terminal-relay.service";

/**
 * What every host view says of a session beyond its host's last report: how its switches stand and who holds it, and how
 * many panes show it now. What picks a session by itself leaves one alone that somebody opened since that report.
 */
export function addSessionFacts(
  hosts: Pick<HostsService, "addViewExtension">,
  dispatches: Pick<SessionDispatchService, "decorate">,
  relay: Pick<TerminalRelayService, "countOpenPanes">,
): void {
  hosts.addViewExtension((organizationId, views) => dispatches.decorate(organizationId, views));
  hosts.addViewExtension(async (_organizationId, views) => relay.countOpenPanes(views));
}
