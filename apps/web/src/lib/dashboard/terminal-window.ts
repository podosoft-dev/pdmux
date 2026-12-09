import type { TerminalSlot } from "@pdmux/core";

/**
 * The `/terminal` window for one target: the address a pane's "detach" and a workflow
 * session's "new window" open. The window reads its target back from these parameters.
 */
export function terminalWindowUrl(slot: Pick<TerminalSlot, "hostId" | "kind" | "session" | "backend" | "sessionId" | "tmuxId" | "label" | "tags">): string {
  const params = new URLSearchParams({ host: slot.hostId, kind: slot.kind });
  if (slot.session) params.set("session", slot.session);
  if (slot.backend) params.set("backend", slot.backend);
  if (slot.sessionId) params.set("sessionId", slot.sessionId);
  if (slot.tmuxId) params.set("tmuxId", slot.tmuxId);
  if (slot.label) params.set("label", slot.label);
  if (slot.tags?.length) params.set("tags", JSON.stringify(slot.tags));
  return `/terminal?${params.toString()}`;
}
