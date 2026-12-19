<script lang="ts">
  /**
   * A session's notes (`docs/SESSION-NOTES.md` §2) in the edit panel: what it received and what it
   * sent as one thread, the switch that turns its notes off, and a form to leave one. One for the
   * shell (`shell.notePanel`): the session's menu and the page of every exchange open it.
   *
   * ⚠ NOTHING HERE TYPES INTO THE TERMINAL. A note is not terminal input: it does not move the
   * session's last input time and does not stop a lease (`[TC-PDCOORD-071]` pins the routes).
   * ⚠ OPENING MARKS NOTHING READ. The count says what the SESSION has not read; a person reading
   * it here is not the session reading it. "Mark all read" is the person's own choice, and the
   * thread says it was a person.
   * ⚠ IT STAYS WITH THE SESSION IT WAS OPENED FOR (`SessionThread`). Once that one ended, the count, the
   * switch and the form would be about whichever session has its id next, so they go.
   */
  import { NOTE_LIMITS, textLength } from "@pdmux/core";
  import CheckCheckIcon from "@lucide/svelte/icons/check-check";
  import SquareTerminalIcon from "@lucide/svelte/icons/square-terminal";
  import EditPanel from "#lib/popups/edit-panel.svelte";
  import StatusChip from "#lib/components/status-chip.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import { Switch } from "#lib/components/ui/switch/index.js";
  import { Textarea } from "#lib/components/ui/textarea/index.js";
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";
  import { useShellState } from "#lib/dashboard/shell-state.svelte.ts";
  import { trackVisualViewport } from "#lib/dashboard/visual-viewport.svelte.ts";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { notesApi } from "../api";
  import { noteDraftProblem, noteSendFailure } from "../notes-model";
  import { rereadInLanguage } from "../reread-in-language.svelte";
  import { SessionThread } from "../session-thread.svelte";
  import { keptWords } from "../thread-model";
  import type { Note, SessionNote } from "../types";
  import NoteThreadBox from "./note-thread.svelte";

  const shell = useShellState();
  const panel = shell.notePanel;
  const i18n = getI18n();
  const copy = $derived(i18n.t.notes);
  const FORM = "session-notes-form";
  const keyboard = trackVisualViewport();
  /** Below this the keyboard leaves room for the notes and the draft, and not for the switch too. */
  const ROOMY = 420;

  const ref = $derived(panel.target?.ref ?? null);
  const count = $derived(ref ? shell.notes.of(ref) : undefined);
  let opened = $state.raw<SessionThread | null>(null);
  const thread = $derived(opened?.thread ?? null);
  const ended = $derived(opened?.ended ?? false);
  const accepting = $derived(!count?.muted);
  const writable = $derived(ref !== null && accepting && !ended);
  const unread = $derived(count?.unread ?? 0);

  let box = $state<NoteThreadBox | null>(null);
  let draft = $state("");
  let sending = $state(false);
  let sendError = $state("");
  let switching = $state(false);
  let toolError = $state("");
  let marking = $state(false);

  const problem = $derived(noteDraftProblem(draft, copy));

  $effect(() => {
    if (!panel.open || !ref) return;
    const reading = new SessionThread(ref, notesApi.session);
    opened = reading;
    draft = "";
    sendError = "";
    toolError = "";
    void reading.refresh();
    return shell.feed.onNotesChanged(() => void reading.refresh());
  });

  $effect(() => opened?.reported(shell.feed.hosts.find((host) => host.id === opened?.ref.hostId)?.sessions));

  rereadInLanguage(() => {
    if (panel.open) void opened?.refresh();
  });

  /** The notes and the counts, after something this panel did. */
  async function reread(): Promise<void> {
    await Promise.all([opened?.refresh(), shell.notes.refresh()]);
  }

  async function send(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (!ref || sending || problem.empty || problem.message || !writable) return;
    sending = true;
    sendError = "";
    try {
      await notesApi.send(ref, draft);
      draft = "";
      await reread();
      box?.toEnd();
    } catch (cause: unknown) {
      sendError = noteSendFailure(cause, copy);
    } finally {
      sending = false;
    }
  }

  async function setAccepting(next: boolean): Promise<void> {
    if (!ref || switching) return;
    switching = true;
    toolError = "";
    try {
      await notesApi.setAccepting(ref, next);
      await shell.notes.refresh();
    } catch {
      toolError = copy.switchFailed;
    } finally {
      switching = false;
    }
  }

  async function markRead(): Promise<void> {
    if (!ref || marking) return;
    marking = true;
    toolError = "";
    try {
      await notesApi.ackAll(ref);
      await reread();
    } catch {
      toolError = copy.switchFailed;
    } finally {
      marking = false;
    }
  }

  const sent = (note: Note): boolean => (note as SessionNote).direction === "sent";
</script>

{#snippet tools()}
  <div class="flex flex-col [@media(max-height:480px)]:flex-row [@media(max-height:480px)]:flex-wrap [@media(max-height:480px)]:items-center [@media(max-height:480px)]:gap-x-6">
    <p class={["text-ui flex min-w-0 gap-2 leading-5", ended ? "pb-2" : ""]} data-testid="session-notes-session">
      <SquareTerminalIcon class="text-muted-foreground mt-[3px] size-3.5 shrink-0" aria-hidden="true" />
      <span class="min-w-0 wrap-anywhere"><bdi class="font-medium">{panel.target?.name}</bdi>{#if panel.target?.host}{" "}<bdi class="text-muted-foreground text-xs">{panel.target.host}</bdi>{/if}{#if ended}{" "}<StatusChip class="relative -top-px h-4 rounded-sm px-1 align-middle"><span data-testid="session-notes-ended">{copy.endedSession}</span></StatusChip>{/if}</span>
    </p>
    {#if !ended}
      <div class="flex min-h-9 flex-1 flex-wrap items-center pointer-coarse:min-h-11">
        <Label for="session-notes-accepting" class="text-ui pe-2 font-normal pointer-coarse:h-11">{copy.accepting}</Label>
        <Switch
          id="session-notes-accepting"
          class="tap-area"
          checked={accepting}
          disabled={!ref || !shell.notes.known || switching}
          onCheckedChange={(next) => void setAccepting(next)}
          data-testid="session-notes-accepting"
        />
        <span class="ms-1.5 inline-flex"><InfoHint label={copy.accepting} text={copy.hint} /></span>
        {#if unread > 0}
          <Button variant="ghost" size="sm" class="-me-2.5 ms-auto tap-target" disabled={marking} onclick={() => void markRead()} data-testid="session-notes-mark-read"><CheckCheckIcon class="size-3.5" aria-hidden="true" />{copy.markRead}</Button>
        {/if}
      </div>
    {/if}
    {#if toolError}<p class="text-status-danger pb-2 text-xs" role="alert">{toolError}</p>{/if}
  </div>
{/snippet}

{#snippet write()}
  <form id={FORM} class="grid grid-cols-1 gap-1" onsubmit={(event) => void send(event)}>
    {#if ended}
      <p class="text-muted-foreground pb-1 text-xs leading-4" data-pdmux-notes-state="ended">{copy.sessionGone}</p>
    {:else if !accepting}
      <p class="text-muted-foreground pb-1 text-xs leading-4" data-pdmux-notes-state="off">{copy.acceptingOff}</p>
    {/if}
    <Textarea
      rows={2}
      class="max-h-40 min-h-[58px] resize-none text-base! leading-5 min-[900px]:text-sm! [@media(max-height:480px)]:max-h-20 [@media(max-height:480px)]:min-h-11"
      placeholder={copy.placeholder}
      aria-label={copy.draft}
      disabled={!writable || sending}
      bind:value={draft}
      aria-invalid={problem.message ? "true" : undefined}
      data-testid="session-notes-text"
    />
    <div class="flex items-start justify-between gap-3 text-xs leading-4">
      <span class={problem.message || sendError ? "text-status-danger" : ""} role={problem.message || sendError ? "alert" : undefined} data-testid="session-notes-error">{problem.message || sendError}</span>
      <span class="text-muted-foreground shrink-0 tabular-nums" data-testid="session-notes-length">{fmt(copy.length, { n: textLength(draft), max: NOTE_LIMITS.text })}</span>
    </div>
  </form>
{/snippet}

<EditPanel
  bind:open={panel.open}
  title={copy.title}
  description={copy.description}
  testId="session-notes-panel"
  primary={{ label: copy.send, form: FORM, disabled: !writable || sending || problem.empty || problem.message !== "", testId: "session-notes-send" }}
  cancelLabel={i18n.t.popups.close}
  fill
  visible={keyboard.open ? { height: keyboard.height, covered: keyboard.keyboard } : null}
  top={keyboard.open && keyboard.height < ROOMY ? undefined : tools}
  foot={write}
>
  {#if thread}
    {#key thread}
      <NoteThreadBox bind:this={box} {thread} own second={sent} label={fmt(copy.threadOf, { name: panel.target?.name ?? "" })} now={shell.feed.now} class="px-5 max-[899px]:px-4">
        {#snippet empty()}
          <p class="text-ui leading-5">{copy.empty}</p>
          {#if thread?.retentionDays !== null && thread?.retentionDays !== undefined}<p class="text-muted-foreground pt-2 text-xs leading-4">{keptWords(thread.retentionDays, copy)}</p>{/if}
        {/snippet}
      </NoteThreadBox>
    {/key}
  {/if}
</EditPanel>
