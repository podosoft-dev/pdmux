<script lang="ts">
  import { ApiError } from "@podosoft/podokit-api-client";
  import { onMount, tick, untrack } from "svelte";
  import ChevronLeftIcon from "@lucide/svelte/icons/chevron-left";
  import SquareTerminalIcon from "@lucide/svelte/icons/square-terminal";
  import UnplugIcon from "@lucide/svelte/icons/unplug";
  import SearchIcon from "@lucide/svelte/icons/search";
  import SendIcon from "@lucide/svelte/icons/send";
  import { DISPATCH_TEXT_MAX } from "@pdmux/core";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Textarea } from "#lib/components/ui/textarea/index.js";
  import { conversationsApi as api } from "./api";
  import { mergeMessages, providers, validPrompt, stateLabel, type Answer, type Message, type Summary, type Target } from "./model";
  import { failure, receipt, type Result } from "./dispatch";
  import Request from "./Request.svelte";
  import Reply from "./Reply.svelte";

  let { id, onBack, onTerminal, drafts, onRefresh, locked = $bindable(false) }: {
    id: string;
    onBack?: () => void;
    onTerminal: (target: Target) => void;
    drafts: Map<string, string>;
    onRefresh: () => void;
    locked: boolean;
  } = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.conversations);
  let row = $state.raw<Summary>();
  let messages = $state.raw<Message[]>([]);
  let before = $state<string | null>(null);
  let loading = $state(false);
  let olderFailed = $state(false);
  let offline = $state(false);
  let gone = $state(false);
  let confirming = $state(false);
  let draft = $state(untrack(() => drafts.get(id) ?? ""));
  let finding = $state(false);
  let query = $state("");
  let scroll = $state<HTMLElement>();
  let active = true;
  let sequence = 0;
  let result = $state<Result | "disconnectFailed">();
  let answered = $state("");
  const frozen = $derived(offline || locked || result === "uncertain" || confirming);
  const writable = $derived(!frozen && row?.connected && row.state === "idle");
  const visible = $derived(query ? messages.filter((message) => message.text.toLowerCase().includes(query.trim().toLowerCase())) : messages);

  function revoked(cause: unknown): boolean {
    if (!(cause instanceof ApiError) || (cause.statusCode !== 403 && cause.statusCode !== 404)) return false;
    ++sequence;
    row = undefined;
    messages = [];
    before = null;
    gone = true;
    confirming = false;
    finding = false;
    result = undefined;
    query = "";
    draft = "";
    drafts.delete(id);
    return true;
  }

  async function read(): Promise<void> {
    const request = ++sequence;
    try {
      const page = await api.history(id);
      if (!active || request !== sequence) return;
      const bottom = !row || !scroll || scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 48;
      const last = messages.at(-1)?.id;
      // A last page with no predecessor is authoritative, even if only its oldest messages expired.
      if (!row || page.messages.at(-1)?.id !== last || (!page.next && messages[0]?.id !== page.messages[0]?.id)) {
        // Only append what the CLI reported. The dispatch itself is never a message.
        const overlap = page.next && last && page.messages.some((item) => item.id === last);
        messages = overlap ? mergeMessages(messages, page.messages) : page.messages;
        if (!overlap) before = page.next;
        if (result === "done") result = undefined;
      }
      gone = false;
      row = page.conversation;
      offline = false;
      if (bottom && !query) {
        await tick();
        if (scroll) scroll.scrollTop = scroll.scrollHeight;
      }
    } catch (cause) {
      if (request === sequence) offline = !revoked(cause);
    }
  }

  async function older(): Promise<void> {
    if (loading || !before) return;
    const cursor = before;
    loading = true;
    olderFailed = false;
    try {
      const page = await api.history(id, cursor);
      if (!active || before !== cursor) return;
      const top = scroll ? scroll.scrollHeight - scroll.scrollTop : 0;
      messages = mergeMessages(page.messages, messages);
      before = page.next;
      await tick();
      if (scroll && !query) scroll.scrollTop = scroll.scrollHeight - top;
    } catch (cause) {
      olderFailed = !revoked(cause);
    } finally {
      loading = false;
    }
  }

  onMount(() => {
    void read();
    const timer = setInterval(() => { if (!document.hidden && !locked) void read(); }, 3000);
    return () => {
      active = false;
      if (draft) drafts.set(id, draft);
      else drafts.delete(id);
      clearInterval(timer);
    };
  });

  function terminal(): void {
    if (row) onTerminal({ hostId: row.hostId, backend: row.backend, sessionKey: row.sessionKey });
  }

  async function send(answer?: Answer): Promise<void> {
    if (frozen || !row?.connected) return;
    if (answer ? (row.state !== "waiting" || row.ask?.id !== answer.askId || answered === answer.askId) : (!writable || !validPrompt(draft))) return;
    locked = true;
    ++sequence;
    result = undefined;
    try {
      const { dispatch } = await (answer ? api.answer(id, answer) : api.send(id, draft));
      result = await receipt(dispatch, () => active);
    } catch (cause) {
      if (!revoked(cause)) result = failure(cause);
    } finally {
      if (result === "done") {
        if (answer) answered = answer.askId;
        else draft = "";
      }
      if (active && !gone) {
        await read();
        onRefresh();
      }
      locked = false;
    }
  }

  async function disconnect(): Promise<void> {
    if (locked || !row) return;
    locked = true;
    ++sequence;
    try {
      await api.disconnect(id);
      row = { ...row, connected: false };
      result = undefined;
      onRefresh();
    } catch (cause) {
      if (!revoked(cause)) result = "disconnectFailed";
    } finally {
      locked = false;
      confirming = false;
    }
  }
</script>

<section class="flex min-h-0 min-w-0 flex-1 flex-col">
  <header class="flex shrink-0 items-center gap-1 border-b p-2">
    {#if onBack}
      <Button disabled={locked} variant="ghost" size="icon" class="shrink-0 pointer-coarse:size-11" aria-label={copy.back} title={copy.back} onclick={onBack}><ChevronLeftIcon /></Button>
    {/if}
    {#if row}
      <div class="min-w-0 flex-1 px-1">
        <h2 class="truncate text-sm font-medium" title={row.name}>{row.name}</h2>
        <p class="text-muted-foreground truncate text-xs" title={row.hostLabel}>{providers[row.provider]} · {row.hostLabel}</p>
      </div>
      <Button variant="ghost" size="icon" class="shrink-0 pointer-coarse:size-11" title={copy.find} aria-label={copy.find} aria-pressed={finding} onclick={() => { finding = !finding; query = ""; }}><SearchIcon /></Button>
      {#if row.connected && row.state !== "ended"}
        <Button variant="ghost" size="icon" class="shrink-0 pointer-coarse:size-11" title={copy.terminal} aria-label={copy.terminal} onclick={terminal}><SquareTerminalIcon /></Button>
      {/if}
      {#if row.connected}
        <Button disabled={locked} variant="ghost" size="icon" class="shrink-0 pointer-coarse:size-11" title={copy.disconnect} aria-label={copy.disconnect} onclick={() => confirming = true}><UnplugIcon /></Button>
      {/if}
    {:else}
      <span role="status">{gone ? copy.gone : offline ? copy.failed : copy.loading}</span>
    {/if}
  </header>

  {#if confirming}
    <div class="grid max-h-[50%] shrink-0 gap-2 overflow-auto border-b p-3">
      <p>{copy.disclosure}</p>
      <div class="flex gap-2">
        <Button variant="outline" size="sm" class="tap-target" disabled={locked} onclick={() => confirming = false}>{copy.cancel}</Button>
        <Button variant="destructive" size="sm" class="tap-target" disabled={locked} onclick={disconnect}>{copy.disconnect}</Button>
      </div>
    </div>
  {:else if finding}
    <div class="border-b p-2">
      <Input type="search" class="tap-target" placeholder={copy.searchText} aria-label={copy.searchText} bind:value={query} />
    </div>
  {/if}
  {#if offline}
    <div class="text-status-danger flex items-center justify-between gap-2 border-b px-3 py-1" role="alert">
      {copy.offline}
      <Button variant="outline" size="sm" class="tap-target" onclick={read}>{copy.retry}</Button>
    </div>
  {/if}

  <div class="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3" bind:this={scroll} data-testid="conversation-scroll">
    <div class="mx-auto grid max-w-3xl gap-5 py-4">
      {#if before}
        <Button variant="outline" size="sm" class="tap-target justify-self-center" disabled={loading} onclick={older}>{loading ? copy.loading : copy.history}</Button>
        {#if olderFailed}<p class="text-status-danger" role="alert">{copy.loadFailed}</p>{/if}
      {/if}
      {#each visible as item (item.id)}
        {@const person = item.role === "user"}
        <article class={["grid min-w-0 gap-1.5", person && "max-w-[92%] justify-self-end"]} data-testid="conversation-message">
          <header class={["text-muted-foreground flex items-center gap-2 text-xs", person && "justify-end"]}>
            <span class="font-medium">{person ? copy.user : row && providers[row.provider]}</span>
            <time datetime={item.createdAt} class="tabular-nums">{new Date(item.createdAt).toLocaleString(i18n.locale, { dateStyle: "short", timeStyle: "short" })}</time>
          </header>
          <div class={["min-w-0 text-sm leading-relaxed select-text", person && "bg-muted rounded-xl px-3 py-2"]} dir="auto">
            {#if person}<p class="whitespace-pre-wrap wrap-anywhere">{item.text}</p>{:else}<Reply text={item.text} />{/if}
          </div>
        </article>
      {:else}
        {#if row}<p class="text-muted-foreground text-center">{query ? copy.noResults : copy.begin}</p>{/if}
      {/each}
    </div>
  </div>

  {#if row}
    <div class="text-muted-foreground flex shrink-0 items-center gap-2 border-t px-3 py-1.5 text-xs" role="status">
      <span class={["size-2 shrink-0 rounded-full", row.connected && row.state === "idle" ? "bg-status-success" : "bg-muted-foreground"]}></span>
      {stateLabel(row, copy.state)}
    </div>
    {#if locked || result}
      <div class="flex max-h-[25%] shrink-0 flex-wrap items-center gap-2 overflow-y-auto px-3 pb-2 text-xs" role="status">
        {#if locked}{copy.pending}
        {:else if result}
          <span class={result !== "done" ? "text-status-danger" : "text-muted-foreground"}>{result === "done" ? copy.sent : copy[result]}</span>
          {#if result === "uncertain"}
            <Button variant="outline" size="sm" class="tap-target" onclick={() => result = undefined}>{copy.reviewed}</Button>
          {/if}
        {/if}
      </div>
    {/if}
    {#if row.connected && row.state === "waiting"}
      {#key row.ask?.id}
        <Request {row} disabled={frozen || answered === row.ask?.id} submit={send} open={terminal} />
      {/key}
    {:else if row.connected && row.state !== "ended"}
      <div class="mx-auto w-full max-w-3xl px-3 pb-3">
        <div class="flex items-end gap-2">
          <Textarea rows={2} class="max-h-36 min-h-11 resize-none" aria-label={copy.draft} placeholder={copy.draft}
            bind:value={draft} readonly={locked} onkeydown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229 && !event.repeat) {
                event.preventDefault();
                void send();
              }
            }} />
          <Button class="pointer-coarse:size-11" size="icon" aria-label={copy.send} title={copy.send} disabled={!writable || !validPrompt(draft)} onclick={() => send()}><SendIcon /></Button>
        </div>
        {#if draft.trim() && !validPrompt(draft)}
          <p class="text-status-danger pt-1 text-xs">{fmt(copy.invalid, { bytes: DISPATCH_TEXT_MAX })}</p>
        {:else}
          <p class="text-muted-foreground pt-1 text-xs pointer-coarse:hidden">{copy.hint}</p>
        {/if}
      </div>
    {/if}
  {/if}
</section>
