<script lang="ts">
  /**
   * The list of every session's chat: what needs the person first, then the newest. It takes the
   * session list's column on a wide screen, so no session is listed twice, and the screen on a phone.
   */
  import { tick, untrack } from "svelte";
  import CheckCheckIcon from "@lucide/svelte/icons/check-check";
  import ChevronLeftIcon from "@lucide/svelte/icons/chevron-left";
  import ClockIcon from "@lucide/svelte/icons/clock";
  import EllipsisIcon from "@lucide/svelte/icons/ellipsis";
  import NotebookTextIcon from "@lucide/svelte/icons/notebook-text";
  import PanelLeftIcon from "@lucide/svelte/icons/panel-left";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import RotateCwIcon from "@lucide/svelte/icons/rotate-cw";
  import SearchIcon from "@lucide/svelte/icons/search";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import AttentionCount from "#lib/dashboard/components/attention-count.svelte";
  import { TERMINALS_PATH } from "#lib/dashboard/shell-paths.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { noteTimes } from "#lib/notes/note-times.js";
  import type { ChatList } from "../chat-list.svelte";
  import { chatKey } from "../model";
  import type { ChatShow, SessionRow } from "../types";
  import ChatListRow from "./chat-list-row.svelte";

  let {
    list, now, selected, hidden = false, phone = false, asOf, canManage, notice = null, onSelect, onNew, onSeeAll, onSearchNotes, onRetention, onMenuOpen, onHide,
  }: {
    list: ChatList;
    now: number;
    /** `chatKey` of the open session. */
    selected: string | null;
    /** Behind the chat on a phone: it stays, so Back finds the same row and place. */
    hidden?: boolean;
    phone?: boolean;
    /** Null until the person's counts were read: there is nothing to mark yet. */
    asOf: string | null;
    canManage: boolean;
    /** Why the address could not be opened. */
    notice?: string | null;
    onSelect: (row: SessionRow) => void;
    onNew: () => void;
    onSeeAll: () => Promise<void>;
    onSearchNotes: () => void;
    onRetention: () => void;
    onMenuOpen: () => void;
    /** Puts the column away, on a window wide enough to choose that. */
    onHide?: () => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.chatList);
  const times = $derived(noteTimes(i18n.locale));

  // Read by name, not by a variable key: the check of explanations counts a key read by variable as the whole namespace.
  const shows = $derived<{ show: ChatShow; label: string }[]>([
    { show: "all", label: copy.all }, { show: "new", label: copy.fresh }, { show: "ai", label: copy.ai }, { show: "notes", label: copy.notes },
  ]);
  const waiting = $derived(list.rows.filter((row) => row.waiting));
  const others = $derived(list.rows.filter((row) => !row.waiting));
  let searching = $state(false);
  const finding = $derived(!phone || searching || list.typed !== "");
  let seeFailed = $state(false);

  async function seeAll(): Promise<void> {
    seeFailed = false;
    try {
      await onSeeAll();
    } catch {
      seeFailed = true;
    }
  }

  // ── The place read ─────────────────────────────────────────────────────────
  let scroller = $state<HTMLElement | null>(null);
  let saved = 0;

  const rowElements = (): HTMLElement[] => [...(scroller?.querySelectorAll<HTMLElement>("[data-chat-key]") ?? [])];

  // New rows move nothing a person reads: the first row in view stays where it is.
  $effect.pre(() => {
    void list.rows;
    const box = scroller;
    if (!box || box.scrollTop === 0) return;
    const top = box.getBoundingClientRect().top;
    const first = untrack(rowElements).find((element) => element.getBoundingClientRect().bottom > top);
    if (!first) return;
    const [key, offset] = [first.dataset.chatKey!, first.getBoundingClientRect().top - top];
    void tick().then(() => {
      const again = rowElements().find((element) => element.dataset.chatKey === key);
      if (again) box.scrollTop += again.getBoundingClientRect().top - box.getBoundingClientRect().top - offset;
    });
  });

  let back: string | null = null;
  $effect(() => {
    if (selected) back = selected;
  });
  let wasHidden = false;
  $effect(() => {
    const now = hidden;
    const box = scroller;
    if (box && wasHidden && !now) {
      void tick().then(() => {
        box.scrollTop = saved;
        rowElements().find((element) => element.dataset.chatKey === back)?.focus({ preventScroll: true });
      });
    }
    wasHidden = now;
  });

  // ── Reading further ────────────────────────────────────────────────────────
  let end = $state<HTMLElement | null>(null);
  $effect(() => {
    // Made again for each page: an end that is still in view would otherwise say nothing more.
    void list.rows.length;
    if (!end || !list.next || list.moreFailed) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) void list.more();
    }, { root: scroller, rootMargin: "0px 0px 240px 0px" });
    observer.observe(end);
    return () => observer.disconnect();
  });
</script>

{#snippet rows(items: SessionRow[])}
  <ul class="grid grid-cols-1 gap-0.5">
    {#each items as row (chatKey(row))}
      <li class="min-w-0"><ChatListRow {row} words={list.words} {now} {times} current={!phone && chatKey(row) === selected} {onSelect} /></li>
    {/each}
  </ul>
{/snippet}

<div class={["bg-sidebar text-sidebar-foreground flex min-h-0 min-w-0 flex-col", phone ? "w-full" : "border-line-soft w-[clamp(232px,calc(100%-480px),372px)] shrink-0 border-e", hidden && "hidden"]} data-testid="chat-list-column">
  <header class="flex h-11 shrink-0 items-center gap-1 border-b ps-1 pe-1 min-[900px]:h-12" data-testid="chat-list-head">
    <Button href={TERMINALS_PATH} variant="ghost" size="icon" class="tap-target size-8 shrink-0" aria-label={i18n.t.notes.backToTerminals} title={i18n.t.notes.backToTerminals}>
      <ChevronLeftIcon class="size-4" aria-hidden="true" />
    </Button>
    <h1 class="min-w-0 flex-1 truncate text-base font-semibold">{i18n.t.conversationNav.title}</h1>
    {#if phone}
      <Button variant={finding ? "secondary" : "ghost"} size="icon" class="tap-target size-8 shrink-0" aria-label={copy.search} aria-pressed={finding} onclick={() => { searching = !finding; if (!searching) list.search(""); }} data-testid="chat-list-search-toggle">
        <SearchIcon class="size-4" aria-hidden="true" />
      </Button>
    {:else}
      {#if onHide}
        <Button variant="ghost" size="icon" class="hidden size-8 shrink-0 pointer-coarse:size-11 min-[1200px]:inline-flex" aria-label={copy.hideList} title={copy.hideList} onclick={onHide} data-testid="chat-list-hide">
          <PanelLeftIcon class="size-4" aria-hidden="true" />
        </Button>
      {/if}
      <Button variant="ghost" size="icon" class="tap-target size-8 shrink-0" aria-label={copy.newChat} title={copy.newChat} onclick={onNew} data-testid="chat-list-new">
        <PlusIcon class="size-4" aria-hidden="true" />
      </Button>
    {/if}
    <DropdownMenu.Root onOpenChange={(open) => { if (open) onMenuOpen(); }}>
      <DropdownMenu.Trigger>
        {#snippet child({ props })}
          <Button {...props} variant="ghost" size="icon" class="tap-target size-8 shrink-0" aria-label={copy.menu} title={copy.menu} data-testid="chat-list-menu"><EllipsisIcon class="size-4" aria-hidden="true" /></Button>
        {/snippet}
      </DropdownMenu.Trigger>
      <DropdownMenu.Content align="end" class="min-w-52">
        {#if phone}
          <DropdownMenu.Item class="min-h-9 pointer-coarse:min-h-11" onSelect={onNew} data-testid="chat-list-menu-new"><PlusIcon aria-hidden="true" />{copy.newChat}</DropdownMenu.Item>
        {/if}
        <DropdownMenu.Item class="min-h-9 pointer-coarse:min-h-11" disabled={!asOf} onSelect={() => void seeAll()} data-testid="chat-list-see-all"><CheckCheckIcon aria-hidden="true" />{copy.seeAll}</DropdownMenu.Item>
        <DropdownMenu.Item class="min-h-9 pointer-coarse:min-h-11" onSelect={onSearchNotes} data-testid="chat-list-search-notes"><NotebookTextIcon aria-hidden="true" />{copy.searchNotes}</DropdownMenu.Item>
        {#if canManage}
          <DropdownMenu.Separator />
          <DropdownMenu.Item class="min-h-9 pointer-coarse:min-h-11" onSelect={onRetention} data-testid="chat-list-retention"><ClockIcon aria-hidden="true" />{i18n.t.conversations.retention}</DropdownMenu.Item>
        {/if}
      </DropdownMenu.Content>
    </DropdownMenu.Root>
  </header>

  <div class="grid shrink-0 gap-1 px-2 pt-2 pb-1">
    {#if notice}<p class="text-status-warning px-1 text-xs" role="alert" data-testid="chat-list-notice">{notice}</p>{/if}
    {#if finding}
      <Input type="search" maxlength={200} class="h-8 text-base! min-[900px]:text-sm! pointer-coarse:h-11" aria-label={copy.search} placeholder={copy.search} value={list.typed} oninput={(event) => list.search(event.currentTarget.value)} data-testid="chat-list-search" />
    {/if}
    <div class="flex items-center gap-1 overflow-x-auto py-0.5 [scrollbar-width:none]" role="group" aria-label={copy.filters}>
      {#each shows as { show, label } (show)}
        <Button variant={list.show === show ? "secondary" : "ghost"} size="sm" class="tap-target shrink-0 rounded-full px-2.5" aria-pressed={list.show === show} onclick={() => list.filter(show)} data-testid={`chat-show-${show}`}>{label}</Button>
      {/each}
    </div>
    {#if seeFailed}<p class="text-status-danger px-1 text-xs" role="alert">{copy.seeAllFailed}</p>{/if}
  </div>

  <div bind:this={scroller} class="relative min-h-0 flex-1 overflow-y-auto overscroll-contain px-1 pb-2 [overflow-anchor:none]" onscroll={() => (saved = scroller?.scrollTop ?? 0)} data-testid="chat-list" data-status={list.status}>
    {#if list.status === "reading"}
      <p class="text-muted-foreground px-2 py-3 text-sm" role="status" data-testid="chat-list-reading">{copy.reading}</p>
    {:else if list.status === "failed"}
      <div class="grid justify-items-start gap-2 px-2 py-3">
        <p class="text-status-danger text-sm" role="alert" data-testid="chat-list-failed">{copy.failed}</p>
        <Button variant="outline" size="sm" class="tap-target" onclick={() => { list.status = "reading"; void list.read(); }} data-testid="chat-list-retry"><RotateCwIcon class="size-3.5" aria-hidden="true" />{i18n.t.notes.retry}</Button>
      </div>
    {:else if list.rows.length === 0 && !list.next}
      {#if list.words || list.show !== "all"}
        <p class="text-muted-foreground px-2 py-3 text-sm break-words" data-testid="chat-list-nothing">{list.words ? fmt(copy.nothingFound, { words: list.words }) : copy.nothingOfKind}</p>
      {:else}
        <div class="grid justify-items-start gap-2 px-2 py-3" data-testid="chat-list-none">
          <p class="text-sm font-medium">{copy.none}</p>
          <p class="text-muted-foreground text-sm">{copy.noneHint}</p>
          <Button variant="outline" size="sm" class="tap-target" onclick={onNew}><PlusIcon class="size-3.5" aria-hidden="true" />{copy.newChat}</Button>
        </div>
      {/if}
    {:else}
      {#if waiting.length > 0}
        <h2 class="text-muted-foreground flex items-center gap-1.5 px-2 pt-2 pb-1 text-xs font-medium" data-testid="chat-list-waiting">
          {copy.needsYou}<AttentionCount count={waiting.length} />
        </h2>
        {@render rows(waiting)}
        {#if others.length > 0}<h2 class="text-muted-foreground px-2 pt-3 pb-1 text-xs font-medium">{copy.recent}</h2>{/if}
      {/if}
      {@render rows(others)}
      {#if list.next}
        <div bind:this={end} class="grid justify-items-center gap-1 px-2 py-2">
          <Button variant="outline" size="sm" class="tap-target" disabled={list.readingMore} onclick={() => void list.more()} data-testid="chat-list-more">{copy.more}</Button>
          {#if list.moreFailed}<p class="text-status-danger text-xs" role="alert">{copy.moreFailed}</p>{/if}
        </div>
      {/if}
    {/if}
  </div>
</div>
