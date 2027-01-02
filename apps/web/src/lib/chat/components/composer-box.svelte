<script lang="ts">
  import { onMount, tick, untrack } from "svelte";
  import ArrowUpIcon from "@lucide/svelte/icons/arrow-up";
  import SparklesIcon from "@lucide/svelte/icons/sparkles";
  import StickyNoteIcon from "@lucide/svelte/icons/sticky-note";
  import { DISPATCH_TEXT_MAX } from "@pdmux/core";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Textarea } from "#lib/components/ui/textarea/index.js";
  import { conversationsApi } from "#lib/conversations/api.js";
  import { providers, validPrompt, type Answer, type Summary, type Target } from "#lib/conversations/model.js";
  import ComposerLeft from "./composer-left.svelte";
  import TagChips from "./tag-chips.svelte";
  import TagPicker from "./tag-picker.svelte";
  import TagResults from "./tag-results.svelte";
  import Request from "#lib/conversations/Request.svelte";
  import ConnectForm from "#lib/conversations/ConnectForm.svelte";
  import { noteDraftProblem, noteSendFailure } from "#lib/notes/notes-model.js";
  import { counted } from "#lib/notes/thread-model.js";
  import type { ChatSource } from "../chat-source";
  import type { ChatThread } from "../chat-thread.svelte";
  import { aiHold, canConnect, isTyped, stateNow, waitsFor } from "../composer-model";
  import type { Destination } from "../composer-state.svelte";
  import { chatKey, noteRefOf } from "../model";
  import { failureSentence } from "../outgoing-reason";
  import { choices, isTaken, queryAt, resolve, tagKey, takes, withoutQuery, type Choice, type Known, type Query } from "../tag-model";

  let { source, thread, onSent, onTerminal }: {
    source: ChatSource;
    thread: ChatThread;
    /** `held`: the server holds it for the AI, and the thread shows it. */
    onSent?: (held: boolean) => void;
    onTerminal?: (target: Target) => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.chatComposer);
  const words = $derived(i18n.t.conversations);

  // ⚠ ONE SESSION FOR THE LIFE OF THIS COMPONENT (the key in `chat-composer.svelte`).
  const box = untrack(() => source.chat.boxOf(thread.target));

  const target = $derived(thread.target);
  const ref = $derived(noteRefOf(target));
  const host = $derived(source.feed.hosts.find((one) => one.id === target.hostId));
  const chat = $derived(thread.conversations.find((one) => one.connected));
  const hold = $derived(aiHold({ reading: thread.status === "reading", host, ref: target, chat }));
  // While the chats are still being read, a session whose host reports an AI is taken to have one.
  const to = $derived<Destination>(box.to ?? (chat || (thread.status === "reading" && canConnect(host, target)) ? "ai" : "note"));
  const muted = $derived(source.notes.of(ref)?.muted === true);
  const noteProblem = $derived(noteDraftProblem(box.text, i18n.t.notes));
  const typeable = $derived(to === "ai" ? validPrompt(box.text) : !noteProblem.empty && !noteProblem.message);
  const held = $derived(to === "ai" ? hold !== null || box.uncertain : muted);
  const sendable = $derived(!box.busy && !held && typeable);
  const asking = $derived(chat?.state === "waiting");
  const lastKey = $derived(thread.items.at(-1)?.key);
  // A delivery is said until the message it became is on screen.
  const said = $derived(box.outcome && (box.outcome.result !== "done" || box.outcome.after === lastKey) ? box.outcome.result : null);

  // ── The tags: who it is for instead of this session ───────────────────────
  const tagWords = $derived(i18n.t.chatTags);
  const uid = $props.id();
  const listId = `${uid}-tags`;
  /** Every connected AI chat, read as the list opens and again as it is sent. Null: not read yet. */
  let chats = $state.raw<readonly Summary[] | null>(null);
  const knownNow = (): Known => ({ hosts: source.feed.hosts, chats: chats ?? [], muted: (one) => source.notes.of(noteRefOf(one))?.muted === true });
  const tagged = $derived(box.tags.length > 0);
  const reach = $derived(tagged && chats !== null ? resolve(box.tags, knownNow()).to : []);
  const manyHosts = $derived(new Set(reach.map((one) => one.hostId)).size > 1);
  /** This session is tagged itself, and the words before may be in its AI already. */
  const unsureHere = $derived(box.uncertain && reach.some((one) => one.ai && chatKey(one) === chatKey(target)));
  const reachSendable = $derived(!box.busy && !unsureHere && reach.length > 0 && !!box.text.trim() && takes(box.text, reach));

  async function readChats(): Promise<void> {
    chats = (await conversationsApi.list()).conversations;
  }
  async function look(): Promise<Known> {
    await Promise.all([readChats(), source.notes.refresh()]);
    return knownNow();
  }
  $effect(() => {
    if (!tagged || chats !== null) return;
    untrack(() => void readChats().catch(() => (box.tagProblem = "unread")));
  });

  /** The @ word at the caret, and the one a person closed the list of. */
  let query = $state.raw<Query | null>(null);
  let closedAt = $state<number | null>(null);
  /** ⚠ The row itself: a place in the list is another session's as soon as a host reports one above it. */
  let active = $state<string | null>(null);
  const offered = $derived(query && query.from !== closedAt && !box.busy ? choices(knownNow(), query.text, target.hostId).filter((one) => !isTaken(box.tags, one.tag)) : []);
  const picking = $derived(offered.length > 0);
  const at = $derived(Math.max(0, offered.findIndex((one) => tagKey(one.tag) === active)));
  const activate = (row: number): void => void (active = offered[row] ? tagKey(offered[row].tag) : null);

  /** ⚠ A Korean letter still being composed is the browser's. */
  let composing = false;
  /** ⚠ Safari reports a letter being composed while it still has it selected: the caret is behind it. */
  function caretOf(element: HTMLTextAreaElement): number | null {
    return composing || element.selectionStart === element.selectionEnd ? element.selectionEnd : null;
  }

  function caretMoved(): void {
    const caret = field && document.activeElement === field ? caretOf(field) : null;
    const next = field && caret !== null ? queryAt(field.value, caret) : null;
    if (next?.from === query?.from && next?.text === query?.text && next?.to === query?.to) return;
    if (!next) closedAt = null;
    // A new word: who has an AI chat may have changed since the last one. What is known is offered meanwhile.
    if (next && next.from !== query?.from) void readChats().catch(() => undefined);
    query = next;
    // The first one that fits, and that one from then on.
    activate(0);
  }

  async function pick({ tag }: Choice): Promise<void> {
    // Taking the word away under a letter that is being composed would bring it back.
    if (composing) {
      field?.blur();
      await tick();
      field?.focus({ preventScroll: true });
    }
    const word = query ?? (field ? queryAt(field.value, field.selectionStart) : null);
    query = null;
    const rest = word ? withoutQuery(box.text, word) : { text: box.text, caret: box.text.length };
    box.write(rest.text, to);
    box.tag(tag);
    await tick();
    field?.focus({ preventScroll: true });
    field?.setSelectionRange(rest.caret, rest.caret);
  }

  /** True when the list took the key. */
  function pickKey(event: KeyboardEvent): boolean {
    if (!picking || event.altKey || event.ctrlKey || event.metaKey) return false;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") activate((at + (event.key === "ArrowDown" ? 1 : offered.length - 1)) % offered.length);
    else if (event.key === "Escape") closedAt = query?.from ?? null;
    else if ((event.key === "Enter" && !event.shiftKey) || (event.key === "Tab" && !event.shiftKey)) void pick(offered[at]!);
    else return false;
    event.preventDefault();
    return true;
  }

  function tagLine(): Line {
    if (box.tagProblem) return wrong(box.tagProblem === "unread" ? tagWords.unread : tagWords.nobody);
    if (chats === null) return plain(copy.checking);
    if (reach.length === 0) return wrong(tagWords.nobody);
    if (unsureHere) return wrong(words.uncertain);
    if (box.text.trim() && !takes(box.text, reach)) {
      return wrong(reach.some((one) => one.ai) && !validPrompt(box.text) ? fmt(words.invalid, { bytes: DISPATCH_TEXT_MAX }) : noteProblem.message);
    }
    return plain(reach.some((one) => chatKey(one) === chatKey(target)) ? "" : tagWords.onlyThere);
  }

  const placeholder = $derived.by(() => {
    if (tagged) return tagWords.placeholder;
    if (to === "note") return fmt(copy.notePlaceholder, { name: target.name });
    return chat ? fmt(copy.aiPlaceholder, { ai: providers[chat.provider] }) : copy.anyAiPlaceholder;
  });

  type Line = { text: string; danger: boolean };
  const plain = (text: string): Line => ({ text, danger: false });
  const wrong = (text: string): Line => ({ text, danger: true });

  function noteLine(): Line {
    if (box.noteError) return wrong(box.noteError);
    if (muted) return plain(i18n.t.notes.acceptingOff);
    return noteProblem.message ? wrong(noteProblem.message) : plain(copy.noteHint);
  }

  /** Named one by one, so that nothing else of that part of the catalogue counts as drawn here. */
  const failures = $derived({
    stale: words.stale, refused: words.refused, uncertain: words.uncertain, intervened: words.intervened,
    leased: words.leased, duplicate: words.duplicate, automation: words.automation, full: words.full,
  });

  function aiLine(): Line {
    if (said) return said === "done" ? plain(words.sent) : wrong(failureSentence(box.outcome?.code ?? "", i18n.t) || failures[said]);
    if (hold === "reading") return plain(words.loading);
    if (hold === "leased") return plain(words.leased);
    if (hold) return plain(copy[hold]);
    if (box.text.trim() && !validPrompt(box.text)) return wrong(fmt(words.invalid, { bytes: DISPATCH_TEXT_MAX }));
    return plain(chat?.takesPrompts ? queuedHint(stateNow(host, target, chat)) : copy.aiHint);
  }

  /** When a prompt the server holds will reach the AI. */
  function queuedHint(state: string | undefined): string {
    // The one in front says what it waits for (`chat-outgoing.svelte`).
    if (thread.outgoing.some((row) => row.state === "waiting")) return copy.queuedBehind;
    const typed = isTyped(host, target);
    const wait = waitsFor(state, typed);
    if (wait) return { working: copy.queuedBusy, asking: copy.queuedAsking, draft: copy.queuedDraft }[wait];
    if (state === "draft") return copy.queuedTyping;
    if (state !== "idle") return copy.checking;
    return typed ? copy.aiHint : copy.queuedIdle;
  }

  const line = $derived(tagged ? tagLine() : box.busy === "ai" ? plain(words.pending) : to === "note" ? noteLine() : aiLine());

  function send(): void {
    if (tagged) return reachSendable ? void box.sendTagged(look) : undefined;
    if (!sendable) return;
    if (to === "note") void box.sendNote(ref, (cause) => noteSendFailure(cause, i18n.t.notes));
    else if (chat) void box.sendAi(chat.id, lastKey, chat.takesPrompts === true);
  }

  /** The question takes an answer: nothing is on its way, and nothing but the question holds the terminal. */
  const frozen = $derived(!!box.busy || box.uncertain || (hold !== null && hold !== "asking"));

  function answer(given: Answer): void {
    if (chat && !frozen && chat.ask?.id === given.askId) void box.sendAnswer(chat.id, given, lastKey);
  }

  const terminal = $derived(onTerminal ? () => onTerminal({ hostId: target.hostId, backend: target.backend, sessionKey: target.sessionKey }) : undefined);

  // What the server has after an attempt, whichever component made it.
  let attempts = untrack(() => box.ended);
  let went = untrack(() => box.delivered);
  let stored = untrack(() => box.stored);
  $effect(() => {
    if (box.ended === attempts) return;
    attempts = box.ended;
    const delivered = box.delivered !== went;
    went = box.delivered;
    const held = box.stored !== stored;
    stored = box.stored;
    untrack(() => {
      void source.notes.refresh();
      void thread.refresh().then(() => {
        if (delivered) onSent?.(held);
      });
    });
  });

  $effect(() => {
    const rows = thread.outgoing;
    untrack(() => box.found(rows));
  });

  $effect(() => {
    if (thread.ended) untrack(() => box.forget());
  });

  let connecting = $state(false);
  let locked = $state(false);
  let days = $state<number>();
  let daysFailed = $state(false);
  async function connect(): Promise<void> {
    connecting = true;
    daysFailed = false;
    try {
      days = (await conversationsApi.list()).retentionDays;
    } catch {
      daysFailed = true;
    }
  }

  let field = $state<HTMLTextAreaElement | null>(null);
  let grows = true;
  onMount(() => {
    grows = CSS.supports("field-sizing", "content");
    fit();
  });
  /** Where the browser does not size a box by its content. */
  function fit(): void {
    if (grows || !field) return;
    field.style.height = "auto";
    field.style.height = `${field.scrollHeight}px`;
  }
  $effect(() => {
    void box.text;
    untrack(fit);
  });

  function keydown(event: KeyboardEvent): void {
    if (event.isComposing || event.keyCode === 229 || pickKey(event)) return;
    if (event.key !== "Enter" || event.shiftKey) return;
    event.preventDefault();
    if (!event.repeat) send();
  }

  const destinations = $derived([
    { id: "ai" as const, label: copy.ai, Icon: SparklesIcon },
    { id: "note" as const, label: copy.note, Icon: StickyNoteIcon },
  ]);
</script>

{#if thread.ended}
  <p class="text-muted-foreground shrink-0 border-t px-3 py-3 text-center text-xs" data-testid="chat-composer-ended">{copy.sessionEnded}</p>
  {#if box.left}<ComposerLeft text={box.left} />{/if}
  <TagResults {box} writable={false} onRetry={(batch) => void box.retryTagged(batch, look)} />
{:else}
  {#if chat && asking}
    {#key chat.ask?.id}
      <Request row={chat} disabled={frozen || box.answered === chat.ask?.id} submit={answer} open={terminal} />
    {/key}
  {/if}
  {#if connecting && hold === "noChat"}
    <div class="mx-3 mb-2 flex max-h-[60%] min-h-0 shrink flex-col overflow-hidden rounded-xl border" data-testid="chat-connect">
      {#if days !== undefined}
        <ConnectForm
          initial={{ hostId: target.hostId, backend: target.backend, sessionKey: target.sessionKey }}
          {days}
          bind:locked
          onCancel={() => (connecting = false)}
          onTerminal={(to) => onTerminal?.(to)}
          onConnected={() => {
            connecting = false;
            void thread.refresh();
          }}
        />
      {:else}
        <div class="flex items-center justify-between gap-2 px-3 py-2 text-xs" role="status">
          <span class={[daysFailed && "text-status-danger"]}>{daysFailed ? words.failed : words.loading}</span>
          {#if daysFailed}<Button variant="outline" size="sm" class="tap-target" onclick={connect}>{words.retry}</Button>{/if}
        </div>
      {/if}
    </div>
  {/if}

  <TagResults {box} writable onRetry={(batch) => void box.retryTagged(batch, look)} />
  <!-- A phone on its side has hardly 290px of page: there the draft and its buttons share one row. -->
  <div class="@container relative mx-auto w-full max-w-3xl shrink-0 px-3 pb-2" data-testid="chat-composer">
    {#if picking}<TagPicker id={listId} choices={offered} active={at} onPick={(choice) => void pick(choice)} />{/if}
    <span class="sr-only" role="status" data-testid="chat-tag-count">{picking ? counted(offered.length, tagWords.foundOne, tagWords.found) : ""}</span>
    <div class="border-input focus-within:border-ring bg-background grid grid-cols-1 gap-1 rounded-2xl border p-2 shadow-xs [@media(max-height:480px)]:@min-[560px]:grid-cols-[minmax(0,1fr)_auto] [@media(max-height:480px)]:@min-[560px]:items-end [@media(max-height:480px)]:@min-[560px]:gap-x-2 [@media(max-height:480px)]:@min-[560px]:p-1.5">
      {#if tagged}<TagChips tags={box.tags} known={chats === null ? null : knownNow()} disabled={!!box.busy} onRemove={(tag) => { box.untag(tag); field?.focus({ preventScroll: true }); }} />{/if}
      <Textarea
        bind:ref={field}
        rows={1}
        class="max-h-[min(9rem,30dvh)] min-h-8 pointer-coarse:min-h-11 resize-none overflow-y-auto border-0 bg-transparent px-1.5 py-1 shadow-none focus-visible:ring-0 pointer-coarse:text-base dark:bg-transparent"
        aria-label={placeholder}
        {placeholder}
        value={box.text}
        readonly={!!box.busy}
        aria-autocomplete="list"
        aria-controls={picking ? listId : undefined}
        aria-activedescendant={picking ? `${listId}-${at}` : undefined}
        oninput={(event) => {
          box.write(event.currentTarget.value, to);
          caretMoved();
        }}
        onkeydown={keydown}
        onkeyup={caretMoved}
        onclick={caretMoved}
        onfocus={caretMoved}
        onblur={() => (query = null)}
        oncompositionstart={() => (composing = true)}
        oncompositionend={() => (composing = false)}
      />
      <div class="flex min-w-0 items-center justify-between gap-2 [@media(max-height:480px)]:@min-[560px]:max-w-88">
        {#if tagged}
          <div class="max-h-18 min-w-0 flex-1 overflow-y-auto px-1.5 text-xs" data-testid="chat-tag-reach">
            {#if reach.length > 0}
              <span>{counted(reach.length, tagWords.reachOne, tagWords.reach)}</span>
              <ul class="text-muted-foreground flex flex-wrap gap-x-2">
                {#each reach as one (chatKey(one))}
                  {@const Icon = one.ai ? SparklesIcon : StickyNoteIcon}
                  <li class="flex max-w-full min-w-0 items-center gap-1">
                    <Icon class="size-3 shrink-0" aria-hidden="true" /><span class="sr-only">{one.ai ? copy.ai : copy.note}</span>
                    <span class="min-w-0 truncate"><bdi>{one.name}</bdi>{#if manyHosts}&nbsp;(<bdi>{one.host}</bdi>){/if}</span>
                  </li>
                {/each}
              </ul>
            {/if}
          </div>
        {:else}
          <div class="bg-muted flex shrink-0 rounded-lg p-0.5" role="group" aria-label={copy.to}>
            {#each destinations as { id, label, Icon } (id)}
              <Button
                variant="ghost"
                size="sm"
                class={["gap-1.5 pointer-coarse:h-11 pointer-coarse:px-3", to === id ? "bg-background hover:bg-background dark:bg-foreground/15 dark:hover:bg-foreground/15 shadow-xs" : "text-muted-foreground font-normal hover:bg-transparent dark:hover:bg-transparent"]}
                aria-pressed={to === id}
                onclick={() => box.choose(id)}
              >
                <Icon aria-hidden="true" />{label}
              </Button>
            {/each}
          </div>
        {/if}
        <Button
          size="sm"
          variant={asking ? "outline" : "default"}
          class="shrink-0 gap-1.5 rounded-full px-3 pointer-coarse:h-11 pointer-coarse:px-4"
          disabled={tagged ? !reachSendable : !sendable}
          onclick={send}
        >
          {#if tagged}<ArrowUpIcon aria-hidden="true" />{counted(reach.length, tagWords.sendOne, tagWords.send)}{:else if to === "ai"}<ArrowUpIcon aria-hidden="true" />{copy.sendAi}{:else}<StickyNoteIcon aria-hidden="true" />{i18n.t.notes.send}{/if}
        </Button>
      </div>
    </div>
    <div class="flex flex-wrap items-center justify-center gap-x-2 gap-y-1 pt-1.5 text-center text-xs" data-testid="chat-composer-line">
      <span class={line.danger ? "text-status-danger" : "text-muted-foreground [@media(max-height:480px)]:@min-[560px]:sr-only"} role="status">{line.text}</span>
      {#if tagged}
        {#if box.tagProblem === "unread" && chats === null}<Button variant="outline" size="sm" class="tap-target" onclick={() => { box.tagProblem = null; void readChats().catch(() => (box.tagProblem = "unread")); }}>{words.retry}</Button>{/if}
        {#if unsureHere}<Button variant="outline" size="sm" class="tap-target" onclick={() => box.reviewed()}>{words.reviewed}</Button>{/if}
      {:else if to === "ai" && box.uncertain}
        <Button variant="outline" size="sm" class="tap-target" onclick={() => box.reviewed()}>{words.reviewed}</Button>
      {:else if to === "ai" && hold === "noChat" && !connecting}
        <Button variant="outline" size="sm" class="tap-target" onclick={connect}>{copy.connect}</Button>
      {/if}
    </div>
  </div>
{/if}
