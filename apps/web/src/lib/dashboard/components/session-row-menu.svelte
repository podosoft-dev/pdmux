<script lang="ts">
  /**
   * A session row's `⋯` menu: rename (in place), open or go to its pane, show output, its notes
   * (with the unread count), open in a window (not on a phone, which has no windows), and
   * terminate after a separator. The desktop
   * list and the phone's session sheet draw this one menu with one set of handlers
   * (`SessionRowActions`), so a session is managed the same way wherever its row is.
   */
  import EllipsisIcon from "@lucide/svelte/icons/ellipsis";
  import ExternalLinkIcon from "@lucide/svelte/icons/external-link";
  import LocateIcon from "@lucide/svelte/icons/locate";
  import PencilIcon from "@lucide/svelte/icons/pencil";
  import ScrollTextIcon from "@lucide/svelte/icons/scroll-text";
  import SquarePlusIcon from "@lucide/svelte/icons/square-plus";
  import MessageSquareIcon from "@lucide/svelte/icons/message-square";
  import StickyNoteIcon from "@lucide/svelte/icons/sticky-note";
  import XIcon from "@lucide/svelte/icons/x";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import type { ListedSession } from "../session-list.js";
  import { canRename } from "../session-rename.js";
  import { terminalWindowUrl } from "../terminal-window.js";
  import type { SessionRowActions } from "./session-row-actions.svelte.js";

  let {
    session,
    actions,
    phone = false,
    triggerClass = "",
    onBeforeAction,
  }: {
    session: ListedSession;
    actions: SessionRowActions;
    /** The sheet's 44px trigger opening downwards, and no window item. */
    phone?: boolean;
    triggerClass?: string | (string | false | null | undefined)[];
    /** Called before an item acts: the sheet closes itself first, except to rename in place. */
    onBeforeAction?: (kind: "rename" | "open" | "output" | "notes" | "terminate") => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.shellNav.list);
  const renamable = $derived(canRename(session.slot));
  const notable = $derived(actions.noteRef(session) !== null);
  const unread = $derived(actions.unreadNotes(session));
  const act = (kind: "rename" | "open" | "output" | "notes" | "terminate", run: () => void): void => {
    onBeforeAction?.(kind);
    run();
  };
</script>

<DropdownMenu.Root>
  <DropdownMenu.Trigger>
    {#snippet child({ props })}
      <Button
        {...props}
        variant="ghost"
        size="icon-sm"
        class={[phone ? "size-11 shrink-0" : "size-6 pointer-coarse:size-11", triggerClass]}
        aria-label={fmt(copy.sessionMenu, { session: session.name })}
        data-pdmux-session-menu={session.name}
      >
        <EllipsisIcon class="size-4" aria-hidden="true" />
      </Button>
    {/snippet}
  </DropdownMenu.Trigger>
  <DropdownMenu.Content side={phone ? "bottom" : "right"} align={phone ? "end" : "start"} class="w-56" data-testid="session-menu">
    {#if renamable}
      <DropdownMenu.Item class="pointer-coarse:min-h-11" onSelect={() => act("rename", () => actions.startRename(session))} data-testid="session-menu-rename">
        <PencilIcon aria-hidden="true" />{i18n.t.sessionRename.title}{#if !phone}<DropdownMenu.Shortcut>F2</DropdownMenu.Shortcut>{/if}
      </DropdownMenu.Item>
    {/if}
    <DropdownMenu.Item class="pointer-coarse:min-h-11" onSelect={() => act("open", () => void actions.open(session))} data-testid="session-menu-open">
      {#if session.pane && !phone}
        <LocateIcon aria-hidden="true" />{fmt(copy.goToPane, { n: session.pane })}
      {:else if phone}
        <LocateIcon aria-hidden="true" />{i18n.t.shellNav.phone.show}
      {:else}
        <SquarePlusIcon aria-hidden="true" />{copy.openInPane}
      {/if}
    </DropdownMenu.Item>
    <DropdownMenu.Item class="pointer-coarse:min-h-11" onSelect={() => act("output", () => void actions.showOutput(session))} data-testid="session-menu-output">
      <ScrollTextIcon aria-hidden="true" />{i18n.t.pdmux.pane.history}
    </DropdownMenu.Item>
    {#if notable}
      <DropdownMenu.Item class="pointer-coarse:min-h-11" onSelect={() => act("notes", () => actions.openChat(session))} data-testid="session-menu-chat">
        <MessageSquareIcon class="size-4" aria-hidden="true" />{i18n.t.conversationNav.ai}
      </DropdownMenu.Item>
      <DropdownMenu.Item class="pointer-coarse:min-h-11" onSelect={() => act("notes", () => actions.openNotes(session))} data-testid="session-menu-notes" data-pdmux-notes-unread={unread}>
        <StickyNoteIcon aria-hidden="true" />{unread > 0 ? fmt(i18n.t.notes.menuCount, { n: unread }) : i18n.t.notes.menu}
      </DropdownMenu.Item>
    {/if}
    {#if !phone}
      <DropdownMenu.Item class="pointer-coarse:min-h-11" onSelect={() => window.open(terminalWindowUrl(session.slot), "_blank", "noopener")} data-testid="session-menu-window">
        <ExternalLinkIcon aria-hidden="true" />{i18n.t.pdmux.pane.detach}
      </DropdownMenu.Item>
    {/if}
    {#if renamable}
      <DropdownMenu.Separator />
      <DropdownMenu.Item variant="destructive" class="pointer-coarse:min-h-11" onSelect={() => act("terminate", () => actions.terminate(session))} data-testid="session-menu-terminate">
        <XIcon aria-hidden="true" />{i18n.t.pdmux.pane.terminate}
      </DropdownMenu.Item>
    {/if}
  </DropdownMenu.Content>
</DropdownMenu.Root>
