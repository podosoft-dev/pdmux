<script lang="ts">
  /**
   * The three ways to reach the session a run works on.
   *
   * - View terminal: a dialog with the dashboard's own `TerminalGrid` in one cell, as the
   *   detached `/terminal` window draws it — on the shell's relay, so no second socket.
   * - Open in dashboard: the cell that already shows the session, through the same
   *   `openPane` a host card's pane number uses. When no cell shows it, it has to be added,
   *   and that changes the layout every screen of this account shows — so it asks first,
   *   then writes it with the picker's own `pickerApply`.
   * - New window: the same `/terminal` address a pane's detach opens.
   */
  import { MediaQuery } from "svelte/reactivity";
  import ExternalLinkIcon from "@lucide/svelte/icons/external-link";
  import LayoutDashboardIcon from "@lucide/svelte/icons/layout-dashboard";
  import SquareTerminalIcon from "@lucide/svelte/icons/square-terminal";
  import "@pdmux/ui/styles.css";
  import "@xterm/xterm/css/xterm.css";
  import { TerminalGrid } from "@pdmux/ui";
  import { defaultLayout, firstEmptyIndex, focusSlot, pickerApply, SHELL_STACKED_QUERY, type TerminalLayout } from "@pdmux/core";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Dialog from "#lib/components/ui/dialog/index.js";
  import DialogClose from "#lib/popups/dialog-close.svelte";
  import ConfirmDialog from "#lib/dashboard/components/confirm-dialog.svelte";
  import { gridHosts } from "#lib/dashboard/map.js";
  import { openPane } from "#lib/dashboard/mobile-view.svelte.js";
  import { useShellState } from "#lib/dashboard/shell-state.svelte.js";
  import { terminalApi } from "#lib/dashboard/api.js";
  import { pictureSender } from "#lib/dashboard/session-picture.js";
  import { readTerminalHistory } from "#lib/dashboard/terminal-history.js";
  import { terminalWindowUrl } from "#lib/dashboard/terminal-window.js";
  import { uiTranslate } from "#lib/dashboard/ui-i18n.js";
  import { desktopTerminalSurface } from "#lib/desktop/terminal-preferences.svelte.js";
  import InfoHint, { focusPastHint } from "#lib/dashboard/components/info-hint.svelte";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { findSessionPane, sessionSlotTarget, type RunSession } from "../run-model";
  import { runSessionReadOnly } from "../share-access.js";

  let { session, run = null }: {
    session: RunSession;
    /** The run the session is of: one a team shares with me opens read only (`runSessionReadOnly`). */
    run?: { sharing?: unknown } | null;
  } = $props();

  const shell = useShellState();
  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows.session);
  const sendPicture = pictureSender(terminalApi.picture, () => i18n.t.dash.terminal.picture);
  const t = $derived(uiTranslate(i18n.t));
  const stacked = new MediaQuery(SHELL_STACKED_QUERY);
  const target = $derived(sessionSlotTarget(session));
  const label = $derived(fmt(copy.label, { session: session.sessionName, host: session.hostLabel }));

  let viewOpen = $state(false);
  let addOpen = $state(false);
  // A cell id of its own, so it never collides with a dashboard cell the relay knows.
  let layout = $state<TerminalLayout>(defaultLayout());
  const hosts = $derived(gridHosts(shell.feed.hosts));
  const hostById = $derived(new Map(shell.feed.hosts.map((host) => [host.id, host])));

  function view(): void {
    layout = { ...defaultLayout(), mode: "tab", sidebarOpen: false, dockOpen: false, focusId: "workflow-session", slots: [{ id: "workflow-session", ...target }] };
    viewOpen = true;
  }

  async function openInDashboard(): Promise<void> {
    const index = findSessionPane(shell.layout.slots, session);
    if (index >= 0) await openPane(shell, index, stacked.current);
    else addOpen = true;
  }

  async function addToDashboard(): Promise<boolean> {
    const index = firstEmptyIndex(shell.layout);
    shell.apply(pickerApply(shell.layout, index, target));
    await openPane(shell, index, stacked.current);
    return true;
  }
</script>

<div class="flex flex-wrap gap-2" data-testid="workflow-session-actions" data-host-id={session.hostId} data-session={session.sessionName}>
  <Button size="sm" variant="outline" class="tap-target" onclick={view} data-testid="workflow-session-view">
    <SquareTerminalIcon class="size-4" aria-hidden="true" />{copy.view}
  </Button>
  <Button size="sm" variant="outline" class="tap-target" onclick={openInDashboard} data-testid="workflow-session-dashboard">
    <LayoutDashboardIcon class="size-4" aria-hidden="true" />{copy.dashboard}
  </Button>
  <!-- The phone shell has no second window to open: the session row menu hides this action by the same stacked-shell condition. -->
  {#if !stacked.current}
    <Button size="sm" variant="outline" class="tap-target" onclick={() => window.open(terminalWindowUrl(target), "_blank", "noopener")} data-testid="workflow-session-window">
      <ExternalLinkIcon class="size-4" aria-hidden="true" />{copy.window}
    </Button>
  {/if}
</div>

<Dialog.Root bind:open={viewOpen}>
  <Dialog.Content showCloseButton={false} class="flex h-[min(42rem,90dvh)] w-full max-w-[min(64rem,calc(100vw-1rem))] flex-col gap-3 p-3 sm:max-w-[min(64rem,calc(100vw-2rem))] sm:p-4" onOpenAutoFocus={focusPastHint} data-testid="workflow-session-dialog">
    <Dialog.Header class="shrink-0 pe-8">
      <div class="flex min-w-0 items-center gap-1">
        <Dialog.Title class="min-w-0 truncate text-sm">{label}</Dialog.Title>
        <span class="-my-3 inline-flex"><InfoHint {label} text={copy.dialogHelp} /></span>
      </div>
      <Dialog.Description class="text-xs"><span class="sr-only">{copy.dialogHelp} </span>{copy.dialogTyping}</Dialog.Description>
    </Dialog.Header>
    {#if viewOpen}
      <div class="pdmux pdmux-panel min-h-0 flex-1 overflow-hidden" data-testid="workflow-session-terminal">
        <TerminalGrid
          createSurface={desktopTerminalSurface}
          {layout}
          {hosts}
          adapter={shell.relay}
          {t}
          onReadHistory={readTerminalHistory}
          onPicture={sendPicture}
          onClose={() => (viewOpen = false)}
          onDetach={(slot) => window.open(terminalWindowUrl(slot), "_blank", "noopener")}
          onFocus={(slotId: string) => (layout = focusSlot(layout, slotId))}
          onZoom={(slotId: string) => (layout = focusSlot(layout, slotId))}
          transport={shell.relayStatus}
          readOnlyFor={(slot) => runSessionReadOnly(run ?? {}, hostById.get(slot.hostId), shell.sharedSessions, { hostId: slot.hostId, ...(slot.sessionId ? { sessionId: slot.sessionId } : {}) })}
          transportFor={(hostId: string) => shell.hostTransports[hostId] ?? "idle"}
          connectionLostFor={(hostId: string) => shell.paneCutOff(hostId)}
        />
      </div>
    {/if}
    <DialogClose />
  </Dialog.Content>
</Dialog.Root>

<ConfirmDialog
  bind:open={addOpen}
  title={copy.addTitle}
  warning={copy.addWarning}
  confirmLabel={copy.addConfirm}
  tone="default"
  testId="workflow-session-add"
  onConfirm={addToDashboard}
/>
