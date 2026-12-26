<script lang="ts">
  /** Responsive product chrome above the terminal grid. */
  import type { GridMode, TerminalLayout } from "@pdmux/core";
  import { GRID_SIZE } from "@pdmux/core";
  import SquareIcon from "@lucide/svelte/icons/square";
  import ColumnsIcon from "@lucide/svelte/icons/columns-2";
  import Grid2Icon from "@lucide/svelte/icons/grid-2x2";
  import Grid3Icon from "@lucide/svelte/icons/grid-3x3";
  import PanelLeftIcon from "@lucide/svelte/icons/panel-left";
  import GitBranchIcon from "@lucide/svelte/icons/git-branch";
  import FolderTreeIcon from "@lucide/svelte/icons/folder-tree";
  import MessageSquareIcon from "@lucide/svelte/icons/message-square";
  import ChevronLeftIcon from "@lucide/svelte/icons/chevron-left";
  import ChevronRightIcon from "@lucide/svelte/icons/chevron-right";
  import SquareTerminalIcon from "@lucide/svelte/icons/square-terminal";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import TriangleAlertIcon from "@lucide/svelte/icons/triangle-alert";
  import UnplugIcon from "@lucide/svelte/icons/unplug";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as ToggleGroup from "#lib/components/ui/toggle-group/index.js";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.js";
  import * as Tooltip from "#lib/components/ui/tooltip/index.js";
  import { figure } from "#lib/chat/model.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import type { Snippet } from "svelte";
  import NoteHistoryLink from "./note-history-link.svelte";
  import type { RelayStatus } from "../terminal-relay";

  let {
    layout,
    pages,
    page,
    relayStatus = "idle",
    feedError = null,
    compact = false,
    onMode,
    onPage,
    onToggleSidebar,
    listOpen,
    onToggleDock,
    onToggleFiles,
    chatOpen = false,
    chatCount = 0,
    onToggleChat,
    onAdd,
    layoutMenu,
    trailing,
  }: {
    layout: TerminalLayout;
    pages: number;
    page: number;
    relayStatus?: RelayStatus;
    feedError?: string | null;
    /** A phone keeps only paging and the primary add action in this row. */
    compact?: boolean;
    onMode: (mode: GridMode) => void;
    onPage: (delta: number) => void;
    onToggleSidebar: () => void;
    /** Whether the session list is on screen, floating or beside the terminals (`ShellState.listOpen`). */
    listOpen: boolean;
    onToggleDock: () => void;
    onToggleFiles: () => void;
    chatOpen?: boolean;
    /** Sessions with something I have not seen. Shown only while the chat is closed. */
    chatCount?: number;
    /** The chat panel's button; without it there is none. */
    onToggleChat?: () => void;
    onAdd: (anchor: HTMLElement) => void;
    /** The saved-layout menu (`LayoutPresetMenu`), after the add button. Full toolbar only. */
    layoutMenu?: Snippet;
    /**
     * The approval inbox, language, theme and profile, after the panel toggles. The page passes
     * them only while the host column (which carries them) is hidden. Drawn only on the full
     * toolbar; a compact one leaves them in the column.
     */
    trailing?: Snippet;
  } = $props();

  const i18n = getI18n();
  const modes = Object.keys(GRID_SIZE) as GridMode[];
  const modeLabel = (mode: GridMode): string => i18n.t.dash.mode[mode];

  function getSelectedMode(): string {
    return layout.mode;
  }

  /** Whether a column beside the terminals takes width from this row (`data-dock`). */
  const tight = $derived(Boolean(onToggleChat) && (chatOpen || layout.dockOpen || layout.filesOpen));
  const counted = $derived(chatOpen ? 0 : chatCount);
  const chatName = $derived(counted > 0 ? fmt(i18n.t.chatPane.unseen, { count: figure(counted) }) : i18n.t.chatPane.toggle);
  const modeIcon = { tab: SquareIcon, split2: ColumnsIcon, split4: Grid2Icon, split9: Grid3Icon } as const;
  const CurrentModeIcon = $derived(modeIcon[layout.mode] ?? SquareIcon);

  function selectMode(value: string): void {
    const mode = value as GridMode;
    if (!modes.includes(mode) || mode === layout.mode) return;
    onMode(mode);
  }

  /**
   * ⚠ A WORD IS WHOLE OR FOLDED TO ITS ICON, NEVER A STUB (2026-12-13). The status sentence and the
   * layout's name used to truncate, and on a touch tablet the row's 44px controls left them two
   * letters and an ellipsis: the relay's sentence 28 of 128px at 600x960, the layout's name 10 of
   * 43px at 890x626. Now every control in the row keeps its width, and this measures what the row
   * has: each foldable word is drawn for a moment (no paint in between), and while the row is short
   * they fold in order: the layout's name, the status sentences, the words of the panel buttons, all at
   * once, and last the four split buttons into their menu. With a number on the chat button, a row at
   * 890x626 that was reconnecting was still 12px short, and at 768px, with every word away, 50px. A
   * folded word keeps its icon and its accessible name.
   */
  let row = $state<HTMLElement | null>(null);
  $effect(() => {
    const element = row;
    void [relayStatus, feedError, compact];
    if (!element || compact) return;
    const read = (): void => {
      const steps = foldSteps([...element.querySelectorAll<HTMLElement>("[data-pdmux-toolbar-fold]")]);
      for (const step of steps) fold(step, false);
      // Measure the whole row after each fold. An icon's minimum width and its own gap can
      // make the space reclaimed different from the width of the word.
      const short = (): boolean => element.scrollWidth > element.clientWidth;
      const folded: HTMLElement[][] = [];
      for (const step of steps) {
        if (!short()) break;
        if (!step.some((word) => word.getClientRects().length)) continue;
        fold(step, true);
        folded.push(step);
      }
      for (const step of folded.slice(0, -1)) {
        fold(step, false);
        if (short()) fold(step, true);
      }
    };
    read();
    const observer = new ResizeObserver(read);
    observer.observe(element);
    // A new layout name or status is a new width; the row's own size does not change with it.
    const changes = new MutationObserver(read);
    changes.observe(element, { subtree: true, childList: true, characterData: true });
    return () => {
      observer.disconnect();
      changes.disconnect();
    };
  });

  function fold(step: HTMLElement[], on: boolean): void {
    for (const word of step) word.toggleAttribute("data-folded", on);
  }

  /** What folds together, first to last: the layout's name, each status sentence, the panel buttons' words, the split buttons. */
  function foldSteps(words: HTMLElement[]): HTMLElement[][] {
    const of = (kind: string): HTMLElement[] => words.filter((word) => word.dataset.pdmuxToolbarFold === kind);
    return [of("layout"), ...of("status").map((word) => [word]), of("panel"), of("modes")];
  }
</script>

{#snippet status(text: string, testId: string, Icon: typeof UnplugIcon)}
  {#if compact}
    <span class="text-status-danger" title={text} data-testid={testId}>{text}</span>
  {:else}
    <span class="text-status-danger flex shrink-0 items-center gap-1.5" role="img" aria-label={text} title={text} data-testid={testId}>
      <Icon class="size-4 shrink-0" aria-hidden="true" />
      <span class="whitespace-nowrap data-folded:hidden" aria-hidden="true" data-pdmux-toolbar-fold="status">{text}</span>
    </span>
  {/if}
{/snippet}

<Tooltip.Provider delayDuration={300}>
  <!-- ⚠ ONE 40px ROW AT EVERY DESKTOP WIDTH (2026-12 redesign, B). It used to wrap: at 1280 with
       the column and the dock open it took two rows, and the second held one icon. Nothing here
       may wrap; the panel labels drop to icons when the row is narrow (container query), and the
       layout's name and the status sentences fold to their icons as the row measures (below).
       A COARSE POINTER GETS 44px CONTROLS IN A 48px ROW: the desktop shell starts at 600px now (an
       upright tablet, an unfolded foldable phone), where a finger is the pointer. When the row is
       too narrow even for icons, the four split buttons fold into one menu (`app.extensions.css`,
       `data-pdmux-toolbar-modes`). Words go first, then that fold; there is never a second row. -->
  <div
    class={compact
      ? "flex min-h-11 min-w-0 flex-wrap items-center gap-1.5 text-xs"
      : [
          "@container/toolbar border-line-soft flex h-10 min-w-0 shrink-0 flex-nowrap items-center gap-1 overflow-hidden border-b px-2 text-xs pointer-coarse:h-12 pointer-coarse:max-[750px]:gap-0 pointer-coarse:max-[750px]:px-0",
          // With a column open a 1200px window leaves the row under 500px: a finger's controls then touch.
          tight && "pointer-coarse:gap-0 pointer-coarse:px-0",
        ]}
    data-testid="terminal-toolbar"
    bind:this={row}
  >
    {#if !compact}
      <Tooltip.Root>
        <Tooltip.Trigger>
          {#snippet child({ props })}
            <Button
              {...props}
              variant={listOpen ? "secondary" : "ghost"}
              size="icon-sm"
              class="size-8 pointer-coarse:size-11"
              aria-label={i18n.t.dash.sidebarToggle}
              aria-pressed={listOpen}
              data-testid="toggle-sidebar"
              onclick={onToggleSidebar}
            >
              <PanelLeftIcon class="size-4" />
            </Button>
          {/snippet}
        </Tooltip.Trigger>
        <Tooltip.Content>{i18n.t.dash.sidebarToggle}</Tooltip.Content>
      </Tooltip.Root>

      <ToggleGroup.Root
        type="single"
        bind:value={getSelectedMode, selectMode}
        class="shrink-0"
        aria-label={i18n.t.dash.mode.label}
        data-pdmux-toolbar-modes="inline"
        data-pdmux-toolbar-fold="modes"
      >
        {#each modes as mode (mode)}
          <Tooltip.Root>
            <Tooltip.Trigger>
              {#snippet child({ props })}
                <ToggleGroup.Item
                  {...props}
                  value={mode}
                  class="size-8 px-0 pointer-coarse:size-11"
                  aria-label={modeLabel(mode)}
                  data-testid={`mode-${mode}`}
                >
                  {#if mode === "tab"}
                    <SquareIcon class="size-4" />
                  {:else if mode === "split2"}
                    <ColumnsIcon class="size-4" />
                  {:else if mode === "split4"}
                    <Grid2Icon class="size-4" />
                  {:else}
                    <Grid3Icon class="size-4" />
                  {/if}
                </ToggleGroup.Item>
              {/snippet}
            </Tooltip.Trigger>
            <Tooltip.Content>{modeLabel(mode)}</Tooltip.Content>
          </Tooltip.Root>
        {/each}
      </ToggleGroup.Root>

      <!-- The same four splits as one menu, for a row too narrow for the buttons. -->
      <DropdownMenu.Root>
        <DropdownMenu.Trigger>
          {#snippet child({ props })}
            <Button
              {...props}
              variant="ghost"
              size="icon-sm"
              class="size-8 shrink-0 pointer-coarse:size-11"
              aria-label={`${i18n.t.dash.mode.label}: ${modeLabel(layout.mode)}`}
              title={`${i18n.t.dash.mode.label}: ${modeLabel(layout.mode)}`}
              data-pdmux-toolbar-modes="menu"
              data-pdmux-toolbar-fold="modes"
              data-testid="mode-menu"
            >
              <CurrentModeIcon class="size-4" />
            </Button>
          {/snippet}
        </DropdownMenu.Trigger>
        <DropdownMenu.Content align="start" class="w-48" data-testid="mode-menu-content">
          <DropdownMenu.RadioGroup bind:value={getSelectedMode, selectMode}>
            {#each modes as mode (mode)}
              {@const Icon = modeIcon[mode]}
              <DropdownMenu.RadioItem value={mode} class="pointer-coarse:min-h-11" data-testid={`mode-menu-${mode}`}>
                <Icon aria-hidden="true" />{modeLabel(mode)}
              </DropdownMenu.RadioItem>
            {/each}
          </DropdownMenu.RadioGroup>
        </DropdownMenu.Content>
      </DropdownMenu.Root>
    {/if}

    <div class="flex shrink-0 items-center gap-0.5">
      <Tooltip.Root>
        <Tooltip.Trigger>
          {#snippet child({ props })}
            <Button
              {...props}
              variant={compact ? "outline" : "ghost"}
              size="icon"
              class={compact ? "size-11" : "size-8 pointer-coarse:size-11"}
              aria-label={i18n.t.dash.prevPage}
              data-testid="page-prev"
              disabled={pages <= 1}
              onclick={() => onPage(-1)}
            >
              <ChevronLeftIcon class="size-4" />
            </Button>
          {/snippet}
        </Tooltip.Trigger>
        <Tooltip.Content>{i18n.t.dash.prevPage}</Tooltip.Content>
      </Tooltip.Root>
      <span class={["text-muted-foreground text-center tabular-nums", compact ? "min-w-14" : "min-w-8 pointer-coarse:@max-[560px]/toolbar:min-w-6"]} data-testid="page-indicator">
        {#if compact}
          {fmt(i18n.t.dash.page, { page: page + 1, total: pages })}
        {:else}
          <!-- A finger's row under 560px has no room for the word once the relay's icon joins it. -->
          <span class={tight ? "pointer-coarse:hidden" : "pointer-coarse:@max-[560px]/toolbar:hidden"}>{fmt(i18n.t.dash.page, { page: page + 1, total: pages })}</span><span class={["hidden", tight ? "pointer-coarse:inline" : "pointer-coarse:@max-[560px]/toolbar:inline"]}>{page + 1}/{pages}</span>
        {/if}
      </span>
      <Tooltip.Root>
        <Tooltip.Trigger>
          {#snippet child({ props })}
            <Button
              {...props}
              variant={compact ? "outline" : "ghost"}
              size="icon"
              class={compact ? "size-11" : "size-8 pointer-coarse:size-11"}
              aria-label={i18n.t.dash.nextPage}
              data-testid="page-next"
              disabled={pages <= 1}
              onclick={() => onPage(1)}
            >
              <ChevronRightIcon class="size-4" />
            </Button>
          {/snippet}
        </Tooltip.Trigger>
        <Tooltip.Content>{i18n.t.dash.nextPage}</Tooltip.Content>
      </Tooltip.Root>
    </div>

    {#if compact}
      <Button
        size="lg"
        class="h-11 min-w-11 px-3"
        aria-label={i18n.t.dash.addTerminal}
        data-testid="add-terminal"
        onclick={(event: MouseEvent) => onAdd(event.currentTarget as HTMLElement)}
      >
        <SquareTerminalIcon class="size-4" />
        <PlusIcon class="size-4" />
        <span class="max-[359px]:hidden">{i18n.t.dash.addTerminal}</span>
      </Button>
    {:else}
      <Tooltip.Root>
        <Tooltip.Trigger>
          {#snippet child({ props })}
            <Button
              {...props}
              variant="ghost"
              size="icon-sm"
              class="size-8 pointer-coarse:size-11"
              aria-label={i18n.t.dash.addTerminal}
              data-testid="add-terminal"
              onclick={(event: MouseEvent) => onAdd(event.currentTarget as HTMLElement)}
            >
              <PlusIcon class="size-4" />
            </Button>
          {/snippet}
        </Tooltip.Trigger>
        <Tooltip.Content>{i18n.t.dash.addTerminal}</Tooltip.Content>
      </Tooltip.Root>
      {#if layoutMenu}{@render layoutMenu()}{/if}
    {/if}

    <span class="min-w-0 flex-1"></span>

    {#if feedError}{@render status(i18n.t.dash.feedError, "feed-error", TriangleAlertIcon)}{/if}
    {#if relayStatus === "reconnecting"}{@render status(i18n.t.dash.terminal.reconnecting, "relay-status", UnplugIcon)}{/if}

    {#if !compact}
      <!-- Its word is the chat button's own, so beside that button it is its icon. A finger's row under 560px has no
           room for it at all, and the list on screen has its own entry. -->
      <span class={["contents", onToggleChat && listOpen && "pointer-coarse:@max-[560px]/toolbar:hidden"]}><NoteHistoryLink iconOnly={Boolean(onToggleChat)} /></span>
      <Tooltip.Root>
        <Tooltip.Trigger>
          {#snippet child({ props })}
            <Button
              {...props}
              variant={layout.dockOpen ? "secondary" : "ghost"}
              size="sm"
              class="h-8 shrink-0 gap-1.5 px-2 pointer-coarse:h-11 pointer-coarse:min-w-11"
              aria-label={i18n.t.dash.dockToggle}
              aria-pressed={layout.dockOpen}
              data-testid="toggle-dock"
              onclick={onToggleDock}
            >
              <GitBranchIcon class="size-4" />
              <span class="hidden @min-[43rem]/toolbar:inline data-folded:hidden" aria-hidden="true" data-pdmux-toolbar-word="panel" data-pdmux-toolbar-fold="panel">{i18n.t.dash.dockShort}</span>
            </Button>
          {/snippet}
        </Tooltip.Trigger>
        <Tooltip.Content>{i18n.t.dash.dockToggle}</Tooltip.Content>
      </Tooltip.Root>
      <Tooltip.Root>
        <Tooltip.Trigger>
          {#snippet child({ props })}
            <Button
              {...props}
              variant={layout.filesOpen ? "secondary" : "ghost"}
              size="sm"
              class="h-8 shrink-0 gap-1.5 px-2 pointer-coarse:h-11 pointer-coarse:min-w-11"
              aria-label={i18n.t.dash.files.toggle}
              aria-pressed={layout.filesOpen}
              data-testid="toggle-files"
              onclick={onToggleFiles}
            >
              <FolderTreeIcon class="size-4" />
              <span class="hidden @min-[43rem]/toolbar:inline data-folded:hidden" aria-hidden="true" data-pdmux-toolbar-word="panel" data-pdmux-toolbar-fold="panel">{i18n.t.dash.files.short}</span>
            </Button>
          {/snippet}
        </Tooltip.Trigger>
        <Tooltip.Content>{i18n.t.dash.files.toggle}</Tooltip.Content>
      </Tooltip.Root>
      {#if onToggleChat}
        <Tooltip.Root>
          <Tooltip.Trigger>
            {#snippet child({ props })}
              <Button
                {...props}
                variant={chatOpen ? "secondary" : "ghost"}
                size="sm"
                class="relative h-8 shrink-0 gap-1.5 px-2 pointer-coarse:h-11 pointer-coarse:min-w-11"
                aria-label={chatName}
                aria-pressed={chatOpen}
                data-testid="toggle-chat"
                onclick={onToggleChat}
              >
                <MessageSquareIcon class="size-4" />
                <span class="hidden @min-[43rem]/toolbar:inline data-folded:hidden" aria-hidden="true" data-pdmux-toolbar-word="panel" data-pdmux-toolbar-fold="panel">{i18n.t.chatPane.button}</span>
                {#if counted > 0}
                  <!-- Over the icon where the words are folded away: the number takes no width from a narrow row. -->
                  <span class="bg-muted text-foreground absolute top-0 right-0 min-w-4 rounded-full px-1 text-center text-2xs leading-4 tabular-nums pointer-coarse:top-1 pointer-coarse:right-1 @min-[43rem]/toolbar:static @min-[43rem]/toolbar:min-w-5 @min-[43rem]/toolbar:leading-5 data-folded:absolute data-folded:min-w-4 data-folded:leading-4" aria-hidden="true" data-pdmux-toolbar-fold="panel" data-pdmux-toolbar-count data-testid="chat-count">{figure(counted)}</span>
                {/if}
              </Button>
            {/snippet}
          </Tooltip.Trigger>
          <Tooltip.Content>{chatName}</Tooltip.Content>
        </Tooltip.Root>
      {/if}
      {#if trailing}
        <!-- A rule and a gap set the account tools apart from the panel toggles, and the
             trailing margin keeps the profile off the window edge. -->
        <div class="ms-1 me-1 flex shrink-0 items-center gap-0.5 border-s ps-1 pointer-coarse:@max-[580px]/toolbar:ms-0 pointer-coarse:@max-[580px]/toolbar:ps-0" data-testid="toolbar-account">
          {@render trailing()}
        </div>
      {/if}
    {/if}
  </div>
</Tooltip.Provider>
