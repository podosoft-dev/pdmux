<script lang="ts">
  import type { TerminalSlot } from "@pdmux/core";
  import { toast } from "svelte-sonner";
  import { getI18n } from "#lib/i18n/index.js";
  import { terminalApi } from "../api.js";
  import ConfirmDialog from "./confirm-dialog.svelte";

  let { open = $bindable(false), slot, hostName, onTerminated }: { open?: boolean; slot: TerminalSlot | null; hostName?: string; onTerminated?: (slot: TerminalSlot) => Promise<void> } = $props();
  const i18n = getI18n();
  async function terminate(): Promise<boolean> {
    // Held from here on: the prop may name another session by the time the host answers.
    const target = slot;
    if ((!target?.sessionId && !target?.tmuxId) || !target?.session) return false;
    try { await terminalApi.terminate(target.hostId, target.session, target.sessionId, target.tmuxId); }
    catch { toast.error(i18n.t.pdmux.pane.terminateFailed); return false; }
    await onTerminated?.(target);
    return true;
  }
</script>

<ConfirmDialog bind:open title={i18n.t.pdmux.pane.terminateTitle} warning={i18n.t.pdmux.pane.terminateWarning} confirmLabel={i18n.t.pdmux.pane.terminate} testId="session-terminate-confirm" onConfirm={terminate}>
  {#snippet details()}<p class="break-all font-medium" data-testid="session-terminate-target">{hostName ? `${hostName} · ` : ""}{slot?.session}</p>{/snippet}
</ConfirmDialog>
