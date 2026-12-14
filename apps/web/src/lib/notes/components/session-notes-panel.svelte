<script lang="ts">
  /**
   * A session's notes (`docs/SESSION-NOTES.md`) in the edit panel: what is waiting for it, a
   * form to leave one, and the switch that turns its notes off. Opened from the session's menu.
   *
   * ⚠ NOTHING HERE TYPES INTO THE TERMINAL. A note is not terminal input: it does not move the
   * session's last input time and does not stop a lease (`[TC-PDCOORD-071]` pins the routes).
   * ⚠ OPENING MARKS NOTHING READ. The count says what the SESSION has not read; a person reading
   * it here is not the session reading it. "Mark all read" is the person's own choice.
   */
  import { NOTE_LIMITS, textLength } from "@pdmux/core";
  import BotIcon from "@lucide/svelte/icons/bot";
  import SquareTerminalIcon from "@lucide/svelte/icons/square-terminal";
  import UserIcon from "@lucide/svelte/icons/user";
  import WorkflowIcon from "@lucide/svelte/icons/workflow";
  import EditPanel from "#lib/popups/edit-panel.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import { Switch } from "#lib/components/ui/switch/index.js";
  import { Textarea } from "#lib/components/ui/textarea/index.js";
  import { agoWords } from "#lib/dashboard/disconnected.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { notesApi } from "../api";
  import { noteDraftProblem, noteFromWords, noteSendFailure } from "../notes-model";
  import type { NoteRead, NoteSessionRef } from "../types";

  let {
    open = $bindable(false),
    session,
    ref,
    now,
    listen,
  }: {
    open?: boolean;
    /** The session's name, for the title. */
    session: string;
    /** Null for a session with no stable id; the panel then has nothing to read. */
    ref: NoteSessionRef | null;
    now: number;
    /** `notes.changed` on the shell's stream: the panel reads again while it is open. */
    listen: (listener: () => void) => () => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.notes);
  const ago = $derived({ ago: i18n.t.overview.home.approvalAge, justNow: i18n.t.overview.terminals.justNow, days: i18n.t.shellNav.list.days, hours: i18n.t.pdmux.pane.activity.hours, minutes: i18n.t.pdmux.pane.activity.minutes });
  const FORM = "session-notes-form";
  const SENDER_ICONS = { person: UserIcon, session: SquareTerminalIcon, run: WorkflowIcon, pdmux: BotIcon } as const;

  let data = $state<NoteRead | null>(null);
  let failed = $state(false);
  let draft = $state("");
  let sending = $state(false);
  let sendError = $state("");
  let switching = $state(false);
  let switchError = $state("");
  let marking = $state(false);

  const problem = $derived(noteDraftProblem(draft, copy));
  const accepting = $derived(data?.accepting ?? true);
  // The session's unread count, the notes older than the list included.
  const unread = $derived(data?.unread ?? 0);

  // The panel is modal: its session changes only while it is closed, so a read always belongs to it.
  async function load(target: NoteSessionRef): Promise<void> {
    try {
      data = await notesApi.read(target);
      failed = false;
    } catch {
      failed = true;
    }
  }

  $effect(() => {
    if (!open || !ref) return;
    const target = ref;
    data = null;
    failed = false;
    draft = "";
    sendError = "";
    switchError = "";
    void load(target);
    return listen(() => void load(target));
  });

  async function send(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (!ref || sending || problem.empty || problem.message || !accepting) return;
    sending = true;
    sendError = "";
    try {
      await notesApi.send(ref, draft);
      draft = "";
      await load(ref);
    } catch (cause: unknown) {
      sendError = noteSendFailure(cause, copy);
    } finally {
      sending = false;
    }
  }

  async function setAccepting(next: boolean): Promise<void> {
    if (!ref || switching) return;
    switching = true;
    switchError = "";
    try {
      await notesApi.setAccepting(ref, next);
      await load(ref);
    } catch {
      switchError = copy.switchFailed;
    } finally {
      switching = false;
    }
  }

  async function markRead(): Promise<void> {
    if (!ref) return;
    marking = true;
    try {
      await notesApi.ackAll(ref);
      await load(ref);
    } catch {
      // The list stays as it was; the next notice reads it again.
    } finally {
      marking = false;
    }
  }
</script>

<EditPanel
  bind:open
  title={fmt(copy.title, { session })}
  description={copy.description}
  testId="session-notes-panel"
  primary={{ label: copy.send, form: FORM, disabled: !ref || sending || problem.empty || problem.message !== "" || !accepting, testId: "session-notes-send" }}
  cancelLabel={i18n.t.popups.close}
>
  <div class="flex flex-col gap-5">
    <p class="text-muted-foreground text-xs leading-relaxed" data-testid="session-notes-hint">{copy.hint}</p>

    <div class="flex items-center justify-between gap-3 pointer-coarse:min-h-11">
      <Label for="session-notes-accepting" class="text-ui">{copy.accepting}</Label>
      <Switch
        id="session-notes-accepting"
        class="tap-area"
        checked={accepting}
        disabled={!ref || !data || switching}
        onCheckedChange={(next) => void setAccepting(next)}
        data-testid="session-notes-accepting"
      />
    </div>
    {#if switchError}<p class="text-status-danger -mt-3 text-xs" role="alert">{switchError}</p>{/if}

    <section class="flex flex-col gap-2" aria-labelledby="session-notes-list-title">
      <div class="flex min-h-8 items-center justify-between gap-2">
        <h3 id="session-notes-list-title" class="text-ui font-medium">{copy.list}</h3>
        {#if unread > 0}
          <Button variant="ghost" size="sm" class="pointer-coarse:h-11" disabled={marking} onclick={() => void markRead()} data-testid="session-notes-mark-read">{copy.markRead}</Button>
        {/if}
      </div>
      {#if failed && !data}
        <p class="text-status-danger text-xs" role="alert" data-pdmux-notes-state="failed">{copy.readFailed}</p>
      {:else if !data}
        <p class="text-muted-foreground text-xs" data-pdmux-notes-state="reading">{copy.reading}</p>
      {:else if data.notes.length === 0}
        <p class="text-muted-foreground text-xs" data-pdmux-notes-state="empty">{copy.empty}</p>
      {:else}
        <ul class="flex flex-col gap-2" data-testid="session-notes-list">
          {#each data.notes as note (note.id)}
            {@const Icon = SENDER_ICONS[note.from.kind]}
            {@const from = noteFromWords(note.from, copy)}
            <li class="border-line-soft flex flex-col gap-1 rounded-md border px-3 py-2" data-testid="session-note" data-pdmux-note-read={note.read ? "yes" : "no"}>
              <div class="text-muted-foreground flex min-w-0 items-center gap-1.5 text-xs">
                <Icon class="size-3.5 shrink-0" aria-hidden="true" />
                <!-- A long name gives way to the time; the whole name is the title. -->
                <span class={["min-w-0 truncate", note.read ? "" : "text-foreground font-medium"]} title={from} data-pdmux-note-from>{from}</span>
                <span class="shrink-0 tabular-nums">{agoWords(note.createdAt, now, ago)}</span>
                {#if !note.read}<span class="ms-auto shrink-0" data-pdmux-note-unread>{copy.unread}</span>{/if}
              </div>
              <!-- Plain text, as written: never markup, never a link. -->
              <p class="text-ui wrap-anywhere whitespace-pre-wrap" data-pdmux-note-text>{note.text}</p>
            </li>
          {/each}
        </ul>
        {#if data.more > 0}<p class="text-muted-foreground text-xs">{fmt(copy.more, { n: data.more })}</p>{/if}
      {/if}
    </section>

    <form id={FORM} class="flex flex-col gap-2" onsubmit={(event) => void send(event)}>
      <Label for="session-notes-text" class="text-ui">{copy.write}</Label>
      {#if data && !accepting}
        <p class="text-muted-foreground text-xs" data-pdmux-notes-state="off">{copy.acceptingOff}</p>
      {/if}
      <Textarea
        id="session-notes-text"
        rows={4}
        class="text-ui max-h-60"
        placeholder={copy.placeholder}
        disabled={!ref || !accepting || sending}
        bind:value={draft}
        aria-invalid={problem.message ? "true" : undefined}
        data-testid="session-notes-text"
      />
      <div class="flex items-start justify-between gap-3 text-xs">
        <span class={problem.message || sendError ? "text-status-danger" : ""} role={problem.message || sendError ? "alert" : undefined} data-testid="session-notes-error">{problem.message || sendError}</span>
        <span class="text-muted-foreground shrink-0 tabular-nums" data-testid="session-notes-length">{fmt(copy.length, { n: textLength(draft), max: NOTE_LIMITS.text })}</span>
      </div>
    </form>
  </div>
</EditPanel>
