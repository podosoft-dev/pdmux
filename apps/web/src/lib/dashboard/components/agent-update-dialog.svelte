<script lang="ts">
  /**
   * The modal chrome around the shared confirmation body.
   *
   * Everything that decides anything — the pane counts, the second step gated on
   * `shellPanes > 0`, the probation sentence — is in `agent-update-confirm.svelte`,
   * because the sidebar popover shows the same thing and a second implementation
   * would be a second, weaker door to the same destructive action.
   */
  import ConfirmFrame from "#lib/popups/confirm-frame.svelte";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import type { PaneSlot } from "#lib/dashboard/agent-update.js";
  import type { HostView } from "#lib/dashboard/types.js";
  import AgentUpdateConfirm from "./agent-update-confirm.svelte";

  let {
    open = $bindable(false),
    host,
    /** The terminal panes this browser has open, so the count includes what is on screen. */
    slots = [],
    onConfirm,
  }: {
    open?: boolean;
    host: HostView | null;
    slots?: readonly PaneSlot[];
    onConfirm: (host: HostView) => void | Promise<void>;
  } = $props();

  const i18n = getI18n();
</script>

<!-- The one confirm's frame (design contract §6 rule 4). Every agent update asks here: the host
     list, the host page and the list column's host menu (it was a popover there). -->
<ConfirmFrame bind:open title={fmt(i18n.t.dash.agent.updateTitle, { label: host?.label ?? "" })} testId="agent-update-dialog">
  <AgentUpdateConfirm
    {host}
    {slots}
    onCancel={() => (open = false)}
    onConfirm={async (target) => {
      await onConfirm(target);
      open = false;
    }}
  />
</ConfirmFrame>
