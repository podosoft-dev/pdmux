<script lang="ts">
  /**
   * The chat panel and the search of every note, as the shell mounts them, over what the spec answers; and what else
   * says something about a session's notes: its row, its pane's menu, a personal notice and the organization's settings
   * that say what a session takes.
   */
  import { untrack } from "svelte";
  import { Portal } from "bits-ui";
  import { defaultLayout } from "@pdmux/core";
  import InboxIcon from "@lucide/svelte/icons/inbox";
  import { Button } from "../../src/lib/components/ui/button/index.js";
  import LayoutPresetMenu from "../../src/lib/dashboard/components/layout-preset-menu.svelte";
  import TerminalToolbar from "../../src/lib/dashboard/components/terminal-toolbar.svelte";
  import type { TerminalPaneActionContext } from "@pdmux/ui";
  import ChatPanelView from "../../src/lib/chat/components/chat-panel.svelte";
  import NoteHistoryView from "../../src/lib/notes/components/note-history.svelte";
  import NotesKeptHint from "../../src/lib/notes/components/notes-kept-hint.svelte";
  import FleetSettingsForm from "../../src/lib/dashboard/components/fleet-settings-form.svelte";
  import { FLEET_SETTING_FALLBACK } from "../../src/lib/dashboard/fleet-settings";
  import type { FleetSettingsView } from "../../src/lib/dashboard/types";
  import PhoneTerminalHead from "../../src/lib/dashboard/components/phone-terminal-head.svelte";
  import ShellSessionList from "../../src/lib/dashboard/components/shell-session-list.svelte";
  import TerminalPaneActions from "../../src/lib/dashboard/components/terminal-pane-actions.svelte";
  import { provideHostRows, type ShellHostRow } from "../../src/lib/dashboard/host-rows.svelte";
  import { sessionListGroups } from "../../src/lib/dashboard/session-list";
  import { managedSessions } from "../../src/lib/dashboard/session-manager";
  import { provideHostEditor } from "../../src/lib/hosts/host-editor.svelte";
  import NoticePresenter from "../../src/lib/notifications/notice-presenter.svelte";
  import NotificationSettings from "../../src/lib/settings/notification-settings.svelte";
  import { Toaster } from "../../src/lib/components/ui/sonner/index.js";
  import * as Tooltip from "../../src/lib/components/ui/tooltip/index.js";
  import { setIdentityPictures } from "@pdmux/ui";
  import { identityPictureMap } from "../../src/lib/dashboard/identity-pictures";
  import { useShellState } from "./shell.svelte.ts";
  import DesktopLoginDialog from "../../src/lib/desktop/login-dialog.svelte";
  import { provideSignIn } from "../desktop-sign-in";

  const query = new URLSearchParams(location.search);
  const part = query.get("part") ?? "page";
  // What the shell layout hands the icons: the list a server administrator's pictures come in.
  const pictures = identityPictureMap(JSON.parse(query.get("pictures") ?? "[]"));
  setIdentityPictures(() => pictures);
  const shell = useShellState();
  const framed = part === "panel" || part === "notices";
  if (part === "panel") {
    const target = { hostId: "11111111-1111-4111-8111-111111111111", backend: "tmux" as const, sessionKey: "$3", name: query.get("name") ?? "checkout-api", host: "build-01" };
    shell.chat.show(target);
    // What the chat button of the pane with this id does (`terminal-pane-actions.svelte`).
    addEventListener("pane-chat-button", () => shell.chat.toggle({ ...target }));
  }
  let typed = $state("30");

  const services = JSON.parse(query.get("services") ?? "[]") as ShellHostRow["services"];
  const rows = $derived(
    shell.feed.hosts.map((view) => ({ view, host: { id: view.id, name: view.label, state: view.online ? "online" : "offline" }, agents: [], resources: { cpuPct: 22, memPct: 41 }, history: null, services, prefs: {}, collapsed: false, panes: [], activity: null }) as unknown as ShellHostRow),
  );
  provideHostRows(() => rows);
  provideHostEditor();
  const desktop = provideSignIn();
  // `?many`: more hosts than the column holds.
  const listRows = $derived(query.has("many") ? Array.from({ length: 40 }, (_, at) => rows.map((row) => ({ ...row, view: { ...row.view, id: `many-${at}`, label: `build-${at + 10}`, sessions: [] }, host: { ...row.host, id: `many-${at}`, name: `build-${at + 10}` } }))).flat() : rows);
  const listed = $derived.by(() => {
    const groups = sessionListGroups(rows, (row) => row.host.id, managedSessions(shell.feed.hosts, "", "", shell.feed.now), { slots: [], focusId: null });
    return [...groups.attention, ...groups.hosts.flatMap((group) => group.sessions)];
  });
  // What the server said of the organization's settings; `older` leaves out what a server before them does not know.
  const fleet: FleetSettingsView = { ...FLEET_SETTING_FALLBACK, ...(query.has("older") ? { automatedInputDefault: undefined, wakeOnNotesDefault: undefined } : {}), ...(query.has("paused") ? { automationPaused: true } : {}) };
  // The two switches above a session's own: the server's, and the organization's pause.
  const gates = { enabled: !query.has("serverOff"), paused: query.has("paused") };
  const none = (): void => undefined;
  const saved = async (): Promise<void> => undefined;
  // "Fit to this screen": there from the start (`fit`), or once the spec says another screen sets the size (`size-offered`);
  // gone again once it says this screen does (`size-taken`).
  let offered = $state(query.has("fit"));
  addEventListener("size-offered", () => (offered = true));
  addEventListener("size-taken", () => (offered = false));
  const sizeOffer = $derived(offered ? { session: { cols: 180, rows: 48 }, own: { cols: 42, rows: 22 } } : null);
  // The phone header's own line: a display name, tags (comma separated, one colour) and a connection notice.
  const headTags = (query.get("tags") ?? "").split(",").filter(Boolean).map((name) => ({ name, color: "#16a34a" }));
  const actions = { slot: { id: "s1", kind: "attach", hostId: "11111111-1111-4111-8111-111111111111", backend: "tmux", tmuxId: query.has("unnamed") ? undefined : query.has("other") ? "$5" : "$3", session: query.has("other") ? "fix-42-coupon" : "checkout-api" }, index: 0, zoomed: false, get sizeOffer() { return sizeOffer; }, scrollMode: false, canScrollback: true } as unknown as TerminalPaneActionContext;
</script>

<Tooltip.Provider>
  {#snippet parts()}
  {#if part === "page"}
    <main class="flex h-dvh min-w-0 flex-col" data-testid="part"><NoteHistoryView /></main>
  {:else if part === "kept"}
    <main class="p-4" data-testid="part"><input aria-label="days" bind:value={typed} /><NotesKeptHint {typed} saved={30} /></main>
  {:else if part === "list"}
    <main class="bg-background text-foreground flex h-dvh min-w-0 *:w-60" data-testid="part"><ShellSessionList rows={listRows} connection="online" canManage={false} power={{} as never} t={(_key, fallback) => fallback ?? ""} onUpdateAgent={none} onToggleCollapse={none} onMove={none} /></main>
  {:else if part === "toolbar"}
    <main class="bg-background text-foreground min-w-0" data-testid="part">
      <TerminalToolbar layout={defaultLayout()} page={0} pages={2} listOpen relayStatus="reconnecting" feedError="offline" onMode={none} onPage={none} onToggleSidebar={none} onToggleDock={none} onToggleFiles={none} onAdd={none}>
        {#snippet layoutMenu()}
          <LayoutPresetMenu presets={[]} active="default" onSwitch={saved} onCreate={saved} onRename={saved} onDelete={saved} />
        {/snippet}
        {#snippet trailing()}
          <!-- Reserve the approvals inbox's full footprint when workflows are enabled. -->
          <Button variant="ghost" size="icon" class="pointer-coarse:size-11" aria-label="Inbox"><InboxIcon /></Button>
        {/snippet}
      </TerminalToolbar>
    </main>
  {:else if part === "head"}
    <main class="bg-background text-foreground h-dvh min-w-0" data-testid="part"><PhoneTerminalHead current={listed[0] ?? null} sessions={listed} view="terminal" label={query.get("label") ?? ""} tags={headTags} notice={query.get("notice")} onView={none} onPick={none} onAdd={none} /></main>
    {#if query.has("actions")}
      <Portal to="#pdmux-phone-pane-actions"><TerminalPaneActions source={shell} standalone={query.has("standalone")} {actions} {gates} host={shell.feed.hosts[0]} slim compact onRenameSession={none} onEditPresentation={none} /></Portal>
    {/if}
  {:else if part === "pane"}
    <main class="bg-background text-foreground flex min-w-0 justify-end p-4" data-testid="part"><TerminalPaneActions source={shell} standalone={query.has("standalone")} {actions} {gates} host={shell.feed.hosts[0]} slim={!query.has("standalone")} compact={innerWidth < 900} onRenameSession={none} onEditPresentation={none} /></main>
  {:else if part === "fleet"}
    <main class="bg-background text-foreground flex h-dvh min-w-0 flex-col gap-4 overflow-y-auto p-6" data-testid="part"><FleetSettingsForm data={{ fleet, fleetOk: true, canManage: !query.has("member") }} hosts={[]} serverFeatures={false} inputEnabled={gates.enabled} /></main>
  {:else if part === "notices"}
    <main class="bg-background text-foreground h-dvh min-w-0 overflow-y-auto" data-testid="part"><NotificationSettings /></main>
    <NoticePresenter userId="u1" waiting={0} />
  {:else}
    <main class="bg-background h-dvh" data-testid="part"></main>
  {/if}
  {/snippet}
  <!-- The chat stands beside the parts that open one; the others are measured as the shell draws them. -->
  {#if framed}
    <div class="pdmux pdmux-chat-window bg-background text-foreground h-dvh">
      <div class="pdmux-panel min-h-0 min-w-0 flex-1 overflow-auto">{@render parts()}</div>
      <ChatPanelView source={shell} list={false} />
    </div>
  {:else}
    {@render parts()}
  {/if}
  <!-- What a button, a menu item or a notice opened is named here. -->
  {#if shell.chat.open}<p data-testid="chat-target" data-watching={shell.inbox.watching}>{shell.chat.target?.sessionKey} {shell.chat.target?.name} {shell.chat.target?.host}</p>{/if}
</Tooltip.Provider>
{#if desktop}<DesktopLoginDialog session={desktop} />{/if}
<Toaster />
