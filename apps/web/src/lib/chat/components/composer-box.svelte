<script lang="ts">
  import { onMount, untrack } from "svelte";
  import ArrowUpIcon from "@lucide/svelte/icons/arrow-up";
  import SparklesIcon from "@lucide/svelte/icons/sparkles";
  import StickyNoteIcon from "@lucide/svelte/icons/sticky-note";
  import { DISPATCH_TEXT_MAX } from "@pdmux/core";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Textarea } from "#lib/components/ui/textarea/index.js";
  import { conversationsApi } from "#lib/conversations/api.js";
  import { providers, validPrompt, type Answer, type Target } from "#lib/conversations/model.js";
  import ComposerLeft from "./composer-left.svelte";
  import Request from "#lib/conversations/Request.svelte";
  import ConnectForm from "#lib/conversations/ConnectForm.svelte";
  import { noteDraftProblem, noteSendFailure } from "#lib/notes/notes-model.js";
  import type { ChatSource } from "../chat-source";
  import type { ChatThread } from "../chat-thread.svelte";
  import { aiHold, canConnect, isTyped, stateNow, waitsFor } from "../composer-model";
  import type { Destination } from "../composer-state.svelte";
  import { noteRefOf } from "../model";
  import { failureSentence } from "../outgoing-reason";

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
  const placeholder = $derived.by(() => {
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

  const line = $derived(box.busy === "ai" ? plain(words.pending) : to === "note" ? noteLine() : aiLine());

  function send(): void {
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
    if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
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

  <div class="mx-auto w-full max-w-3xl shrink-0 px-3 pb-2" data-testid="chat-composer">
    <div class="border-input focus-within:border-ring bg-background grid gap-1 rounded-2xl border p-2 shadow-xs">
      <Textarea
        bind:ref={field}
        rows={1}
        class="max-h-[min(9rem,30dvh)] min-h-8 pointer-coarse:min-h-11 resize-none overflow-y-auto border-0 bg-transparent px-1.5 py-1 shadow-none focus-visible:ring-0 pointer-coarse:text-base dark:bg-transparent"
        aria-label={placeholder}
        {placeholder}
        value={box.text}
        readonly={!!box.busy}
        oninput={(event) => box.write(event.currentTarget.value, to)}
        onkeydown={keydown}
      />
      <div class="flex items-center justify-between gap-2">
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
        <Button
          size="sm"
          variant={asking ? "outline" : "default"}
          class="shrink-0 gap-1.5 rounded-full px-3 pointer-coarse:h-11 pointer-coarse:px-4"
          disabled={!sendable}
          onclick={send}
        >
          {#if to === "ai"}<ArrowUpIcon aria-hidden="true" />{copy.sendAi}{:else}<StickyNoteIcon aria-hidden="true" />{i18n.t.notes.send}{/if}
        </Button>
      </div>
    </div>
    <div class="flex flex-wrap items-center justify-center gap-x-2 gap-y-1 pt-1.5 text-center text-xs" data-testid="chat-composer-line">
      <span class={line.danger ? "text-status-danger" : "text-muted-foreground"} role="status">{line.text}</span>
      {#if to === "ai" && box.uncertain}
        <Button variant="outline" size="sm" class="tap-target" onclick={() => box.reviewed()}>{words.reviewed}</Button>
      {:else if to === "ai" && hold === "noChat" && !connecting}
        <Button variant="outline" size="sm" class="tap-target" onclick={connect}>{copy.connect}</Button>
      {/if}
    </div>
  </div>
{/if}
