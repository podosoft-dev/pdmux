<script lang="ts">
  import { IdentityIcon } from "@pdmux/ui";
  /**
   * The phone's terminal header (2026-12 redesign, B): which session is on screen, and the Git and
   * Files toggles. It replaces the page arrows and the add button: on a phone the grid shows one
   * pane, so moving between panes is choosing a session, and that happens in the session sheet
   * this header opens. It stays while Git or Files is the view, so the toggle that opened them is
   * where it was.
   */
  import CheckIcon from "@lucide/svelte/icons/check";
  import ChevronDownIcon from "@lucide/svelte/icons/chevron-down";
  import FolderTreeIcon from "@lucide/svelte/icons/folder-tree";
  import GitBranchIcon from "@lucide/svelte/icons/git-branch";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import XIcon from "@lucide/svelte/icons/x";
  import StickyNoteIcon from "@lucide/svelte/icons/sticky-note";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Sheet from "#lib/components/ui/sheet/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import type { ShellView } from "../shell-state.svelte.js";
  import type { ListedSession } from "../session-list.js";
  import type { LayoutPreset } from "../layout-store.js";
  import { sessionPhase, type SessionPhase } from "../session-phase.js";
  import SessionPhaseMark from "./session-phase-mark.svelte";
  import SessionRenameForm from "./session-rename-form.svelte";
  import SessionRowMenu from "./session-row-menu.svelte";
  import NeverConnectedFold from "./never-connected-fold.svelte";
  import { standing } from "#lib/hosts/host-filters.js";
  import NoteHistoryLink from "./note-history-link.svelte";
  import PhoneHeadLabel from "./phone-head-label.svelte";
  import { joinIsolated, sessionRun, type TerminalTag } from "@pdmux/core";
  import SessionTerminateDialog from "./session-terminate-dialog.svelte";
  import InfoHint from "./info-hint.svelte";
  import AllNotesLink from "#lib/notes/components/all-notes-link.svelte";
  import { SessionRowActions } from "./session-row-actions.svelte.js";
  import { useShellState } from "../shell-state.svelte.js";

  let {
    current,
    pane = null,
    sessions,
    view,
    notice = null,
    label = "",
    tags = [],
    onView,
    onPick,
    onAdd,
    layouts = null,
  }: {
    /** The session on screen, or null when the grid has none. */
    current: ListedSession | null;
    /** The pane on screen when `current` is null because the list has no row for it (a session shared on its own). */
    pane?: { name: string; host: string } | null;
    /** Every session, the ones that need a person first. */
    sessions: readonly ListedSession[];
    view: ShellView;
    /** A connection problem to say instead of the session's state. */
    notice?: string | null;
    /** The display name the person gave the pane on screen, shown in place of the session's name. */
    label?: string;
    /** Its tags: the chips that fit follow the name, the rest fold into "+N". */
    tags?: readonly TerminalTag[];
    onView: (view: ShellView) => void;
    onPick: (session: ListedSession) => void;
    onAdd: (anchor: HTMLElement) => void;
    /**
     * The saved layouts, to switch between (the tool row's menu makes, renames and deletes them;
     * a phone only switches). Listed when there is more than the built-in one.
     */
    layouts?: { presets: readonly LayoutPreset[]; active: string; onSwitch: (name: string) => void } | null;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.shellNav);
  let open = $state(false);
  const shell = useShellState();
  const rowActions = new SessionRowActions(shell, () => i18n.t, () => true);
  const detailed = $derived(tags.length > 0 || Boolean(current?.run) || Boolean(notice));
  const phase = $derived<SessionPhase>(sessionPhase(current?.activity));
  /** The state to draw beside the session: a notice says more, and there is nothing to draw for "idle". */
  const mark = $derived(!notice && current && phase !== "idle" ? phase : null);
  /** The run as drawn: cleaned of what reorders or hides text; its sentence is what the button's name says (the head is too narrow to show it). */
  const heldRun = $derived(current?.run ? sessionRun({ run: current.run }) : null);
  // Hosts that never connected have no sessions to list: one row at the end says how many (j).
  const neverConnected = $derived(shell.feed.hosts.filter((host) => standing(host) === "never").length);

  /** The notice's word, for a line too short for its sentence: the relay's has one, others keep the sentence. */
  function noticeWord(text: string): string {
    return text === i18n.t.dash.terminal.reconnecting ? i18n.t.pdmux.pane.reconnecting : text;
  }

  function toggle(target: "git" | "files"): void {
    onView(view === target ? "terminal" : target);
  }
</script>

{#snippet toggles(where: "head" | "sheet")}
  {#each [["git", GitBranchIcon, copy.phone.git], ["files", FolderTreeIcon, copy.phone.files]] as const as [id, Icon, label] (id)}
    <Button
      variant="ghost"
      size="icon"
      class={["size-11 shrink-0", where === "head" && (id === "files" ? (detailed ? "@max-[248px]/phonebar:hidden" : "@max-[220px]/phonebar:hidden") : "@max-[204px]/phonebar:hidden"), view === id ? "bg-state-selected text-foreground" : "text-muted-foreground"]}
      aria-label={label}
      aria-pressed={view === id}
      data-testid={`phone-toggle-${id}${where === "sheet" ? "-sheet" : ""}`}
      onclick={() => {
        toggle(id);
        if (where === "sheet") open = false;
      }}
    >
      <Icon class="size-5" aria-hidden="true" />
    </Button>
  {/each}
{/snippet}

<!-- Measure what the pane leaves the session and the shortcuts. The pane can also offer a
     resize or VM controls. On the shortest lines Git and Files stay available in the sheet. -->
<header class="bg-background border-line-soft flex h-11 shrink-0 items-center border-b px-1" data-pdmux-region="phone-head" data-testid="phone-terminal-head">
  <div class="@container/phonebar flex min-w-0 flex-1 items-center">
  <!-- The name first and whole (2026-12 review, a). The host sits beside it on a line that wraps
       away (and is clipped) once both do not fit, so it goes before the name loses a letter; the
       state is an icon here, its word in the button's name.
       ⚠ NO PADDING WITH TAGS, A RUN OR A NOTICE, AND NEVER AN ANIMATED ONE. At 390px beside the chat link
       and "fit to this screen" the line was 151px, and the name at its floor with an 8-character run's
       chip needs 150px on a Mac and 153px on Linux: there the chip was drawn, then folded once the size
       button came. A padding that moves also has the line measured, and its chips folded, half way. -->
  <Button
    variant="ghost"
    class={["h-11 min-w-0 flex-1 justify-start gap-2 font-normal transition-colors", detailed ? "px-0" : "px-2 @max-[360px]/phonebar:px-1"]}
    aria-label={current
      ? [fmt(copy.phone.current, { session: label || current.name, host: current.hostName }), label ? current.name : "", heldRun ? fmt(heldRun.dryRun ? i18n.t.pdmux.pane.runHeldDry : i18n.t.pdmux.pane.runHeld, { label: joinIsolated([heldRun.label], "") }) : "", heldRun?.tags.length ? fmt(i18n.t.pdmux.pane.runTags, { tags: joinIsolated(heldRun.tags, ", ") }) : "", tags.length ? fmt(i18n.t.pdmux.pane.tags, { tags: tags.map((tag) => tag.name).join(", ") }) : "", notice ?? (phase !== "idle" ? i18n.t.pdmux.pane.phase[phase] : ""), copy.phone.sessions].filter(Boolean).join(" — ")
      : [pane ? fmt(copy.phone.current, { session: pane.name, host: pane.host }) : "", notice ?? "", copy.phone.sessions].filter(Boolean).join(" — ")}
    aria-haspopup="dialog"
    data-testid="phone-session-button"
    onclick={() => (open = true)}
  >
    <span class="inline-flex size-4 shrink-0 @max-[376px]/phonebar:hidden" data-testid="phone-session-kind"><IdentityIcon icon={current?.icon ?? "terminal"} class="text-muted-foreground size-4" /></span>
    {#if detailed}
      <!-- With tags, a run or a notice the fit function shares the line: the name keeps its floor, the chips
           are whole or "+N", the notice steps down to a word or its icon, and the state icon gives way to the
           run's chip unless it asks for a person. With tags the host is left to the accessible name and the
           session sheet. -->
      <PhoneHeadLabel name={label || current?.name || pane?.name || copy.phone.noSession} {tags} run={current?.run ?? null} host={current?.hostName ?? pane?.host ?? ""} notice={notice ? { text: notice, word: noticeWord(notice) } : null} phase={mark} />
    {:else}
      <span class="flex h-5 min-w-0 flex-wrap items-baseline gap-x-2 overflow-hidden" data-testid="phone-session-label">
        <span class="text-foreground max-w-full min-w-0 truncate text-sm leading-5 font-medium" data-testid="phone-session-name">{label || current?.name || pane?.name || copy.phone.noSession}</span>
        {#if current || pane}<span class="text-muted-foreground text-xs leading-5 whitespace-nowrap" data-testid="phone-session-host">{#if current?.identity}<IdentityIcon {...current.identity} class="me-1 size-3 @max-[407px]/phonebar:hidden" />{/if}{current?.hostName ?? pane?.host}</span>{/if}
      </span>
      <ChevronDownIcon class="text-muted-foreground size-4 shrink-0 @max-[248px]/phonebar:hidden" aria-hidden="true" />
      {#if mark}<SessionPhaseMark phase={mark} iconOnly class="ms-auto" />{/if}
    {/if}
  </Button>
  <NoteHistoryLink phone iconOnly={detailed} />
  {@render toggles("head")}
  </div>
  <!-- The shown pane's own buttons (output, keys, its menu) land here: `terminals/+page.svelte`. -->
  <span class="flex shrink-0 items-center" id="pdmux-phone-pane-actions" data-testid="phone-pane-actions"></span>
</header>

<Sheet.Root bind:open>
  <!-- The primitive's close is a 16px mark in the corner, under the add button: a 44px close of
       our own ends the header instead (and the scrim and Escape still close). -->
  <Sheet.Content side="bottom" showCloseButton={false} class="max-h-[80dvh] gap-0 p-0" data-testid="phone-session-sheet">
    <Sheet.Header class="flex-row items-center gap-1 border-b px-4 py-2">
      <Sheet.Title class="flex-1 text-base">{copy.phone.sessionsTitle}</Sheet.Title>
      {@render toggles("sheet")}
      <Button
        variant="ghost"
        size="icon"
        class="size-11"
        aria-label={i18n.t.dash.addTerminal}
        data-testid="phone-add-terminal"
        onclick={(event: MouseEvent) => {
          open = false;
          onAdd(event.currentTarget as HTMLElement);
        }}
      >
        <PlusIcon class="size-5" aria-hidden="true" />
      </Button>
      <Button variant="ghost" size="icon" class="size-11" aria-label={i18n.t.pdmux.history.close} data-testid="phone-session-close" onclick={() => (open = false)}>
        <XIcon class="size-5" aria-hidden="true" />
      </Button>
    </Sheet.Header>
    <div class="min-h-0 flex-1 overflow-y-auto" data-testid="phone-session-scroll">
    <ul class="py-1" data-testid="phone-session-list">
      {#each sessions as session (session.key)}
        {@const rowPhase = sessionPhase(session.activity)}
        {@const notes = shell.notes.unread(session.slot)}
        <li class={["flex min-w-0 items-center pe-1", session.selected ? "bg-state-selected" : ""]}>
          {#if rowActions.renaming === session.key}
            <div class="min-w-0 flex-1">
              <SessionRenameForm {session} actions={rowActions} class="flex h-14 items-center gap-3 px-4" noteClass="px-4 pb-2 text-xs" inputClass="h-11 text-base" />
            </div>
          {:else}
            <button
              type="button"
              class={["flex h-14 min-w-0 flex-1 items-center gap-3 ps-4 pe-2 text-start", session.selected ? "" : "active:bg-state-hover"]}
              aria-current={session.selected ? "true" : undefined}
              data-pdmux-phone-session={session.name}
              onclick={() => {
                open = false;
                onPick(session);
              }}
            >
              <IdentityIcon icon={session.icon ?? "terminal"} class="text-muted-foreground size-4 shrink-0" />
              <span class="flex min-w-0 flex-1 flex-col">
                <span class={["truncate text-ui font-medium", session.online ? "text-foreground" : "text-muted-foreground"]}>{session.name}</span>
                <span class="text-muted-foreground truncate text-xs">{#if session.identity}<IdentityIcon {...session.identity} class="me-1 size-3" />{/if}{session.hostName}{session.pane ? ` · ${fmt(copy.list.pane, { n: session.pane })}` : ""}</span>
              </span>
              {#if rowPhase !== "idle"}<SessionPhaseMark phase={rowPhase} age={session.activity?.age} />{/if}
              {#if notes > 0}
                <span class={["flex shrink-0 items-center gap-0.5 text-xs tabular-nums", session.resting ? "text-foreground" : "text-muted-foreground"]} data-pdmux-notes={notes} data-pdmux-notes-waiting={session.resting}>
                  <StickyNoteIcon class="size-3.5" aria-hidden="true" /><span aria-hidden="true">{notes}</span><span class="sr-only">{notes === 1 ? i18n.t.notes.rowMarkOne : fmt(i18n.t.notes.rowMark, { n: notes })}</span>
                </span>
              {/if}
            </button>
            {#if session.online}
              <!-- The desktop row's menu (2026-12 review, g): with the session manager gone, this
                   sheet is where a phone renames, reads and ends a session. -->
              <SessionRowMenu {session} actions={rowActions} phone onBeforeAction={(kind) => { if (kind !== "rename") open = false; }} />
            {/if}
          {/if}
        </li>
      {/each}
      {#if neverConnected > 0}
        <li><NeverConnectedFold align="session" count={neverConnected} class="h-14 gap-3 px-4 text-ui" /></li>
      {/if}
    </ul>
    {#if layouts && layouts.presets.length > 1}
      {@const layoutCopy = i18n.t.dash.layouts}
      <section class="border-line-soft border-t py-1" aria-labelledby="phone-layouts-title" data-testid="phone-layout-section">
        <div class="flex min-w-0 items-center gap-1 px-4">
          <h3 id="phone-layouts-title" class="text-muted-foreground min-w-0 text-xs font-medium">{layoutCopy.title}</h3>
          <InfoHint label={layoutCopy.title} text={layoutCopy.phoneHint} />
        </div>
        <ul data-testid="phone-layout-list">
          {#each layouts.presets as preset (preset.name)}
            {@const selected = preset.name === layouts.active}
            <li>
              <button
                type="button"
                class={["flex h-11 w-full min-w-0 items-center gap-3 px-4 text-start", selected ? "bg-state-selected" : "active:bg-state-hover"]}
                aria-current={selected ? "true" : undefined}
                data-pdmux-layout={preset.name}
                data-testid="phone-layout-item"
                onclick={() => {
                  open = false;
                  layouts?.onSwitch(preset.name);
                }}
              >
                <CheckIcon class={["size-4 shrink-0", selected ? "" : "invisible"]} aria-hidden="true" />
                <span class="text-ui min-w-0 flex-1 truncate" title={preset.label ?? layoutCopy.defaultName}>{preset.label ?? layoutCopy.defaultName}</span>
              </button>
            </li>
          {/each}
        </ul>
      </section>
    {/if}
    </div>
    <!-- The sheet's last row, fixed under its list as the desktop column's is. -->
    <div class="border-line-soft shrink-0 border-t py-1 pb-[calc(0.25rem+env(safe-area-inset-bottom))]">
      <AllNotesLink class="active:bg-state-hover h-11 gap-3 px-4 [&>svg]:size-4" onclick={() => (open = false)} />
    </div>
  </Sheet.Content>
</Sheet.Root>

<SessionTerminateDialog bind:open={rowActions.terminateOpen} slot={rowActions.terminating?.slot ?? null} hostName={rowActions.terminating?.hostName} onTerminated={(slot) => shell.sessionTerminated(slot)} />
