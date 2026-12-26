<script lang="ts">
  /**
   * Every session's chat in one place: the list, and beside it (on a phone, instead of it) the chosen
   * session's chat. The address names what is open: `?session=<host>/<backend>/<key>`, `?view=history`
   * for the search of every note, and `?id=<chat>` as older links wrote it.
   */
  import { onMount, untrack } from "svelte";
  import { MediaQuery } from "svelte/reactivity";
  import { afterNavigate, goto } from "$app/navigation";
  import { page } from "$app/state";
  import { ApiError } from "@podosoft/podokit-api-client";
  import { SHELL_STACKED_QUERY } from "@pdmux/core";
  import ChevronLeftIcon from "@lucide/svelte/icons/chevron-left";
  import MessagesSquareIcon from "@lucide/svelte/icons/messages-square";
  import PanelLeftIcon from "@lucide/svelte/icons/panel-left";
  import { chatApi } from "#lib/chat/api.js";
  import { ChatList } from "#lib/chat/chat-list.svelte.js";
  import { sessionOf, sessionQuery, type SessionAddress } from "#lib/chat/chat-list-model.js";
  import ChatListColumn from "#lib/chat/components/chat-list.svelte";
  import ChatRetention from "#lib/chat/components/chat-retention.svelte";
  import ChatView from "#lib/chat/components/chat-view.svelte";
  import { chatKey, sessionAt, targetOf } from "#lib/chat/model.js";
  import type { ChatTarget } from "#lib/chat/types.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { conversationsApi } from "#lib/conversations/api.js";
  import ConnectForm from "#lib/conversations/ConnectForm.svelte";
  import type { Summary, Target } from "#lib/conversations/model.js";
  import { revealChat } from "#lib/conversations/reveal.js";
  import { CONVERSATIONS_PATH } from "#lib/dashboard/shell-paths.js";
  import { useShellState } from "#lib/dashboard/shell-state.svelte.ts";
  import { getI18n } from "#lib/i18n/index.js";
  import NoteHistoryView from "#lib/notes/components/note-history.svelte";

  const shell = useShellState();
  const i18n = getI18n();
  const copy = $derived(i18n.t.chatList);
  const data = $derived(page.data as { user?: { id?: string } | null; shellHint?: boolean });
  const stacked = new MediaQuery(SHELL_STACKED_QUERY, untrack(() => data.shellHint ?? false));
  const list = new ChatList();

  // ── The address ────────────────────────────────────────────────────────────
  const address = $derived(sessionOf(page.url.searchParams));
  const key = $derived(address ? chatKey(address) : null);
  const history = $derived(page.url.searchParams.get("view") === "history");
  const oldId = $derived(page.url.searchParams.get("id"));
  /** Whether Back leads to the list: a phone opens a chat as a step of its own. */
  let pushed = false;
  let connecting = $state(false);
  let locked = $state(false);
  let missing = $state<"gone" | "failed" | null>(null);
  /** This page's own moves on their way. */
  let own = 0;

  function open(query: URLSearchParams, replace: boolean): void {
    pushed = !replace;
    const text = query.toString();
    own += 1;
    void goto(text ? `${CONVERSATIONS_PATH}?${text}` : CONVERSATIONS_PATH, { replace, reset: false }).finally(() => (own -= 1));
  }
  // Any other move is a person's, as Open on a notice: it leads out of a new conversation, also to the session
  // underneath it, whose address is the one there already.
  afterNavigate(() => {
    if (own > 0) return;
    connecting = false;
    list.became = null;
    leavePast();
  });

  function select(ref: SessionAddress): void {
    connecting = false;
    missing = null;
    // The row that is pressed wins over the end of the session that was open.
    list.became = null;
    leavePast();
    open(sessionQuery(ref), !stacked.current);
  }

  function backToList(): void {
    if (connecting) connecting = false;
    else if (pushed) {
      pushed = false;
      window.history.back();
    } else open(new URLSearchParams(), true);
  }

  // A link from before sessions were addressed names one of the session's AI chats.
  $effect(() => {
    const id = oldId;
    if (!id) return;
    untrack(() => void openChat(id));
  });
  async function openChat(chat: string): Promise<void> {
    try {
      const { session } = await chatApi.session({ chat });
      if (page.url.searchParams.get("id") !== chat) return;
      if (session) return open(sessionQuery(targetOf(session)), true);
      missing = "gone";
    } catch (cause) {
      missing = cause instanceof ApiError && cause.statusCode === 404 ? "gone" : "failed";
    }
    open(new URLSearchParams(), true);
  }

  // ── The open session ───────────────────────────────────────────────────────
  const row = $derived(key ? list.rows.find((one) => chatKey(one) === key) : undefined);
  /** The open session as last known: the list's row, else its own read. A filter or search may drop the row. */
  let known = $state.raw<{ key: string; target: ChatTarget } | null>(null);
  /**
   * The open session is over and its id is another's by now, but something is left in its box. ⚠ NOTHING ELSE LEADS TO
   * THAT: with no note and no AI chat it has no row and no address of its own. It stays until the person goes elsewhere.
   */
  const past = $derived(known?.key === key && known?.target.life !== undefined);
  $effect(() => {
    list.keep = key;
    list.became = null;
  });
  $effect(() => {
    if (row && key && list.became?.from !== key && !past) known = { key, target: targetOf(row) };
  });
  // The open session ended: its address names the end from then on. ⚠ ONCE, AS IT ENDS: later the id may be another
  // session's, and an address without the end is then that one's.
  $effect(() => {
    const became = list.became;
    if (!became) return;
    untrack(() => {
      const ended = became.from === key ? list.rows.find((one) => chatKey(one) === became.key) : undefined;
      if (!ended) return;
      shell.chat.endedAs(became.from, became.key, opened);
      const step = pushed;
      open(sessionQuery(targetOf(ended)), true);
      pushed = step;
    });
  });
  // tmux gives a number again: what is known under it is of the session before.
  let life: { key: string | null; now: number } = { key: null, now: 0 };
  /** Which of the sessions with the address's id is open: the one before, until the list said what became of it. */
  let opened = 0;
  $effect(() => {
    const [at, now] = [key, address ? shell.chat.life(address) : 0];
    untrack(() => {
      // Another address has another count: only one that grows while it is open says that the session is another.
      const another = life.key === at && life.now !== now;
      life = { key: at, now };
      const unread = known?.key !== at;
      if (!another || unread) opened = now;
      if (!another || !address || !at || unread) return;
      const ref = address;
      const before = { ...known!.target, life: opened };
      known = shell.chat.boxOf(before).left ? { key: at, target: before } : null;
      // The list says what became of the session that was read here; without that, it is the one that has the id now.
      void list.refresh().then(() => {
        if (key !== at || list.became?.from === at || past) return;
        opened = life.now;
        if (!known) void readOne(ref, at);
      });
    });
  });
  /** To the session that has the id now, which has the same address. */
  function leavePast(): void {
    if (!past || !address || !key) return;
    known = null;
    opened = life.now;
    if (!row) void readOne(address, key);
  }
  $effect(() => {
    const [ref, at] = [address, key];
    if (!ref || !at || untrack(() => row || known?.key === at)) return;
    untrack(() => void readOne(ref, at));
  });
  async function readOne(ref: SessionAddress, at: string): Promise<void> {
    try {
      const { session } = await chatApi.session(ref);
      if (key !== at) return;
      if (session) known = { key: at, target: targetOf(session) };
      else {
        // Nothing is said in it yet, or there is no such session: its host knows, by a report read after the question.
        const hostOf = () => shell.feed.hosts.find((one) => one.id === ref.hostId);
        if (!sessionAt(hostOf(), ref)) await shell.feed.refresh();
        if (key !== at) return;
        const host = hostOf();
        const runs = sessionAt(host, ref);
        if (runs === null && !shell.feed.stale) {
          missing = "gone";
          return open(new URLSearchParams(), true);
        }
        known = { key: at, target: { ...ref, name: runs?.name ?? ref.sessionKey, host: host?.label ?? null } };
      }
    } catch (cause) {
      if (key !== at) return;
      missing = cause instanceof ApiError && cause.statusCode === 404 ? "gone" : "failed";
      open(new URLSearchParams(), true);
    }
  }
  const target = $derived(known && known.key === key ? known.target : null);

  // ── What the list reads ────────────────────────────────────────────────────
  let settings = $state.raw<{ retentionDays: number; canManage: boolean } | null>(null);
  let retention = $state(false);
  async function readSettings(): Promise<void> {
    try {
      const { retentionDays, canManage } = await conversationsApi.list();
      settings = { retentionDays, canManage };
    } catch {
      // The menu asks again when it opens.
    }
  }
  let lastRead: string | null = null;
  onMount(() => {
    lastRead = shell.inbox.asOf;
    void list.read();
    void readSettings();
    return () => list.stop();
  });
  $effect(() => {
    const asOf = shell.inbox.asOf;
    untrack(() => {
      if (asOf === lastRead) return;
      // The first answer is no change: the list was read when the page opened.
      const first = lastRead === null;
      lastRead = asOf;
      if (!first) list.changed();
    });
  });

  async function seeAll(): Promise<void> {
    await shell.inbox.seeAll();
    await list.refresh();
  }

  function connected(chat: Summary): void {
    select(chat);
    void list.read();
  }

  const terminal = (to: Target): void => revealChat(shell, to, i18n.t.conversationNav.gone);

  // ── What is on screen ──────────────────────────────────────────────────────
  const mainOpen = $derived(connecting || history || address !== null);
  const columnShown = $derived(stacked.current || shell.overlay || shell.layout.sidebarOpen);
</script>

<svelte:head><title>{i18n.t.conversationNav.title} · PDMux</title></svelte:head>

{#snippet lead()}
  {#if stacked.current}
    <Button variant="ghost" size="icon" class="size-11 shrink-0" aria-label={copy.back} title={copy.back} onclick={backToList} data-testid="chat-back">
      <ChevronLeftIcon class="size-5" aria-hidden="true" />
    </Button>
  {:else if !columnShown}
    <Button variant="ghost" size="icon" class="size-8 shrink-0 pointer-coarse:size-11" aria-label={copy.showList} title={copy.showList} onclick={() => shell.toggleList()} data-testid="chat-list-show">
      <PanelLeftIcon class="size-4" aria-hidden="true" />
    </Button>
  {/if}
{/snippet}

{#snippet bar(title: string)}
  <header class="flex h-11 shrink-0 items-center gap-2 border-b ps-1 pe-3 min-[900px]:h-12">
    {@render lead()}
    <h2 class="min-w-0 flex-1 truncate ps-2 text-base font-semibold">{title}</h2>
    {#if !stacked.current}
      <Button variant="ghost" size="sm" class="tap-target" onclick={() => { connecting = false; open(new URLSearchParams(), true); }} data-testid="chat-page-close">{copy.close}</Button>
    {/if}
  </header>
{/snippet}

<div class="flex h-full min-h-0 min-w-0" data-pdmux-region="page" data-testid="chat-page">
  {#if columnShown}
    <ChatListColumn
      {list}
      now={shell.feed.now}
      selected={list.became && list.became.from === key ? list.became.key : past ? null : key}
      phone={stacked.current}
      hidden={stacked.current && mainOpen}
      asOf={shell.inbox.asOf}
      canManage={settings?.canManage ?? false}
      notice={missing === "gone" ? i18n.t.conversationNav.gone : missing === "failed" ? copy.openFailed : null}
      onSelect={(chosen) => select(targetOf(chosen))}
      onNew={() => { connecting = true; missing = null; if (!settings) void readSettings(); }}
      onSeeAll={seeAll}
      onSearchNotes={() => { connecting = false; open(new URLSearchParams({ view: "history" }), !stacked.current); }}
      onRetention={() => (retention = true)}
      onMenuOpen={() => void readSettings()}
      onHide={shell.overlay ? undefined : () => shell.toggleList()}
    />
  {/if}
  {#if !stacked.current || mainOpen}
    <section class="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="chat-main">
      {#if connecting}
        {@render bar(copy.newChat)}
        {#if settings}
          <ConnectForm days={settings.retentionDays} onConnected={connected} onCancel={() => (connecting = false)} onTerminal={terminal} bind:locked />
        {:else}
          <p class="text-muted-foreground p-4 text-sm" role="status">{i18n.t.conversations.loading}</p>
        {/if}
      {:else if history}
        {@render bar(copy.searchNotes)}
        <NoteHistoryView />
      {:else if target}
        <ChatView source={shell} {target} {lead} onTerminal={target.endedAt || target.chat || past ? undefined : terminal} />
      {:else}
        {#if !columnShown}<div class="p-1">{@render lead()}</div>{/if}
        <div class="text-muted-foreground m-auto grid max-w-sm justify-items-center gap-2 p-4 text-center text-sm">
          {#if address}
            <p role="status">{i18n.t.chat.reading}</p>
          {:else}
            <MessagesSquareIcon class="size-5" aria-hidden="true" />
            <p data-testid="chat-choose">{copy.choose}</p>
          {/if}
        </div>
      {/if}
    </section>
  {/if}
</div>

<ChatRetention bind:open={retention} current={settings?.retentionDays ?? 30} onSaved={(days) => { if (settings) settings = { ...settings, retentionDays: days }; }} />
