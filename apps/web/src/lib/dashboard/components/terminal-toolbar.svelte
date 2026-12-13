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
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import type { Snippet } from "svelte";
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
   * the words fold in order, the layout's name first, then the status sentences. A folded word keeps
   * its icon and its accessible name.
   */
  let row = $state<HTMLElement | null>(null);
  let spacer = $state<HTMLElement | null>(null);
  $effect(() => {
    const element = row;
    const gap = spacer;
    void [relayStatus, feedError, compact];
    if (!element || !gap || compact) return;
    const read = (): void => {
      const words = [...element.querySelectorAll<HTMLElement>("[data-pdmux-toolbar-fold]")];
      for (const word of words) word.removeAttribute("data-folded");
      const order = [...words].sort((a, b) => foldRank(a) - foldRank(b));
      const widths = new Map(order.map((word) => [word, word.getBoundingClientRect().width]));
      const columnGap = Number.parseFloat(getComputedStyle(element).columnGap) || 0;
      // What the row lacks with every word whole: the spacer is what it has over.
      let short = element.scrollWidth - element.clientWidth - gap.getBoundingClientRect().width;
      const folded: HTMLElement[] = [];
      for (const word of order) {
        if (short <= 0.5) break;
        const width = widths.get(word) ?? 0;
        if (width === 0) continue;
        word.setAttribute("data-folded", "");
        folded.push(word);
        short -= width + columnGap;
      }
      // A word folded early may fit again in what a longer one left (the layout's name beside the
      // status's icon).
      for (const word of folded.slice(0, -1)) {
        const width = (widths.get(word) ?? 0) + columnGap;
        if (width > -short + 0.5) continue;
        word.removeAttribute("data-folded");
        short += width;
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

  /** Which word folds first: the layout's name, then the status sentences. */
  function foldRank(word: HTMLElement): number {
    return word.dataset.pdmuxToolbarFold === "layout" ? 0 : 1;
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
      : "@container/toolbar border-line-soft flex h-10 min-w-0 shrink-0 flex-nowrap items-center gap-1 overflow-hidden border-b px-2 text-xs pointer-coarse:h-12"}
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
      <span class={["text-muted-foreground text-center tabular-nums", compact ? "min-w-14" : "min-w-8"]} data-testid="page-indicator">
        {fmt(i18n.t.dash.page, { page: page + 1, total: pages })}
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

    <span class="min-w-0 flex-1" bind:this={spacer}></span>

    {#if feedError}{@render status(i18n.t.dash.feedError, "feed-error", TriangleAlertIcon)}{/if}
    {#if relayStatus === "reconnecting"}{@render status(i18n.t.dash.terminal.reconnecting, "relay-status", UnplugIcon)}{/if}

    {#if !compact}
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
              <span class="hidden @min-[34rem]/toolbar:inline" aria-hidden="true" data-pdmux-toolbar-word="panel">{i18n.t.dash.dockShort}</span>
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
              <span class="hidden @min-[34rem]/toolbar:inline" aria-hidden="true" data-pdmux-toolbar-word="panel">{i18n.t.dash.files.short}</span>
            </Button>
          {/snippet}
        </Tooltip.Trigger>
        <Tooltip.Content>{i18n.t.dash.files.toggle}</Tooltip.Content>
      </Tooltip.Root>
      {#if trailing}
        <!-- A rule and a gap set the account tools apart from the panel toggles, and the
             trailing margin keeps the profile off the window edge. -->
        <div class="ms-1 me-1 flex shrink-0 items-center gap-0.5 border-s ps-1" data-testid="toolbar-account">
          {@render trailing()}
        </div>
      {/if}
    {/if}
  </div>
</Tooltip.Provider>
