<script lang="ts">
  /**
   * "New workflow": a card per template. A template that asks nothing is saved on the click
   * and opened in the editor, so there is no unsaved new workflow to lose. One that reads an
   * issue tracker asks first, in the same dialog: which connection, which repository or
   * project, and which labels, if any (`TEMPLATE_QUESTIONS`). The answers' meaning is
   * `workflowTemplate`'s; this only collects them.
   *
   * The questions step is a column: the title and the two buttons stay where they are and only
   * the questions between them scroll, so Create is on screen the moment the step opens, on a
   * 320px phone too. Each question is one block in that column, shown by its flag in
   * `TemplateQuestions`; another question is one more flag and one more block.
   */
  import { tick } from "svelte";
  import LayoutTemplateIcon from "@lucide/svelte/icons/layout-template";
  import PopupIcon from "#lib/components/popup-icon.svelte";
  import { goto } from "$app/navigation";
  import { toast } from "svelte-sonner";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Dialog from "#lib/components/ui/dialog/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import { Switch } from "#lib/components/ui/switch/index.js";
  import DialogClose from "#lib/popups/dialog-close.svelte";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { workflowsApi } from "../api";
  import { connectionsApi, type HttpConnectionRow } from "../connections";
  import {
    TEMPLATE_QUESTIONS,
    WORKFLOW_TEMPLATE_IDS,
    templateAnswerProblems,
    workflowTemplate,
    type TemplateAnswerField,
    type TemplateAnswerProblem,
    type TemplateAnswers,
    type TemplateQuestions,
    type WorkflowTemplateId,
  } from "../templates";
  import { workflowError } from "../wording";

  let { open = $bindable(false) }: { open?: boolean } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  const words = $derived(copy.gallery);
  let busy = $state<WorkflowTemplateId | null>(null);

  /** The template whose questions are open; null shows the list. */
  let asking = $state<{ id: WorkflowTemplateId; questions: TemplateQuestions } | null>(null);
  /** The saved connections of the tracker's kind; null while they load, "unread" when they could not be read. */
  let connections = $state<readonly HttpConnectionRow[] | null | "unread">(null);
  let answers = $state<TemplateAnswers>(emptyAnswers());
  let progressOn = $state(false);
  /** Errors stand at their fields once Create was pressed, and follow the answers after. */
  let tried = $state(false);
  let form = $state<HTMLFormElement | null>(null);
  let list = $state<HTMLUListElement | null>(null);

  const given = $derived<TemplateAnswers>({ ...answers, progress: progressOn ? answers.progress : null });
  /** How many connections the select offers: with one or more, one must be chosen. */
  const offered = $derived(Array.isArray(connections) ? connections.length : 0);
  const problems = $derived(asking ? templateAnswerProblems(asking.questions, given, offered) : {});
  const shown = $derived<Partial<Record<TemplateAnswerField, TemplateAnswerProblem>>>(tried ? problems : {});

  function emptyAnswers(): TemplateAnswers {
    return { connection: "", project: "", label: "", progress: { started: "", done: "", blocked: "" } };
  }

  function problemText(field: TemplateAnswerField, problem: TemplateAnswerProblem): string {
    if (problem === "required") return field === "project" && asking?.questions.tracker === "jira" ? words.problems.keyRequired : words.problems.repositoryRequired;
    return words.problems[problem];
  }

  async function choose(id: WorkflowTemplateId): Promise<void> {
    const questions = TEMPLATE_QUESTIONS[id];
    if (!questions) return create(id, undefined);
    answers = emptyAnswers();
    progressOn = false;
    tried = false;
    connections = null;
    asking = { id, questions };
    // The first field is the connection when there is one to choose: wait for the list before focusing.
    await loadConnections(questions.tracker);
    await tick();
    form?.querySelector<HTMLElement>("[data-template-field]")?.focus();
  }

  async function loadConnections(tracker: TemplateQuestions["tracker"]): Promise<void> {
    try {
      const rows = (await connectionsApi.list()).connections.filter((row) => row.kind === tracker);
      if (asking?.questions.tracker !== tracker) return;
      connections = rows;
      // One connection: it is the answer already.
      if (rows.length === 1 && answers.connection === "") answers.connection = rows[0]?.name ?? "";
    } catch {
      if (asking?.questions.tracker === tracker) connections = "unread";
    }
  }

  /** Back to the list, keeping nothing of the answers, with the focus on the type that was chosen. */
  async function back(): Promise<void> {
    const id = asking?.id;
    asking = null;
    answers = emptyAnswers();
    await tick();
    list?.querySelector<HTMLElement>(`[data-template="${id}"]`)?.focus();
  }

  async function submit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (!asking) return;
    tried = true;
    if (Object.keys(problems).length > 0) {
      await tick();
      form?.querySelector<HTMLElement>("[aria-invalid='true']")?.focus();
      return;
    }
    await create(asking.id, given);
  }

  async function create(id: WorkflowTemplateId, made: TemplateAnswers | undefined): Promise<void> {
    if (busy) return;
    busy = id;
    try {
      const created = await workflowsApi.create(workflowTemplate(id, copy.templates, i18n.locale, made));
      toast.success(fmt(copy.created, { name: created.name }));
      open = false;
      await goto(`/workflows/${created.id}`);
    } catch (cause) {
      toast.error(workflowError(cause, copy));
    } finally {
      busy = null;
    }
  }

  /**
   * The part of the window a person sees. With the on-screen keyboard open it is shorter than
   * the layout the dialog is centred in (`dvh` does not follow the keyboard), so the dialog is
   * centred in it and kept inside it: the field with the focus and Create stay reachable.
   */
  let visible = $state<{ top: number; height: number } | null>(null);
  $effect(() => {
    const viewport = window.visualViewport;
    if (!open || !viewport) return;
    const read = (): void => {
      visible = { top: viewport.offsetTop, height: viewport.height };
    };
    read();
    viewport.addEventListener("resize", read);
    viewport.addEventListener("scroll", read);
    return () => {
      viewport.removeEventListener("resize", read);
      viewport.removeEventListener("scroll", read);
    };
  });
  const placed = $derived(visible ? `top: ${visible.top + visible.height / 2}px; max-height: ${Math.floor(visible.height * 0.9)}px` : undefined);

  // Closing the dialog forgets a half-answered template.
  $effect(() => {
    if (!open) asking = null;
  });
</script>

{#snippet labelField(field: TemplateAnswerField, title: string, value: string, set: (next: string) => void, help?: string)}
  {@const problem = shown[field]}
  <div class="grid gap-1.5">
    <Label for="template-{field}">{title}</Label>
    <Input
      id="template-{field}"
      class="tap-target"
      {value}
      autocapitalize="none"
      autocomplete="off"
      spellcheck={false}
      aria-invalid={problem ? "true" : undefined}
      aria-describedby={[help ? `template-${field}-help` : "", problem ? `template-${field}-problem` : ""].filter(Boolean).join(" ") || undefined}
      oninput={(event) => set(event.currentTarget.value)}
      data-template-field={field}
    />
    {#if help}<p id="template-{field}-help" class="text-muted-foreground text-xs">{help}</p>{/if}
    {#if problem}<p id="template-{field}-problem" class="text-status-danger text-xs" data-testid="template-problem" data-field={field}>{problemText(field, problem)}</p>{/if}
  </div>
{/snippet}

<Dialog.Root bind:open>
  <Dialog.Content
    showCloseButton={false}
    class={asking ? "flex max-h-[90dvh] flex-col overflow-hidden sm:max-w-2xl" : "max-h-[90dvh] overflow-y-auto sm:max-w-2xl"}
    style={placed}
    data-testid="workflow-gallery"
    data-step={asking ? "questions" : "list"}
  >
    {#if asking}
      {@const questions = asking.questions}
      <Dialog.Header class="shrink-0">
        <Dialog.Title class="flex items-center gap-2"><PopupIcon icon={LayoutTemplateIcon} />{copy.templates[asking.id].title}</Dialog.Title>
      </Dialog.Header>
      <form bind:this={form} class="flex min-h-0 flex-1 flex-col gap-4" novalidate onsubmit={submit} data-testid="workflow-template-questions" data-template={asking.id}>
        <!-- Only this part scrolls; px-1 keeps the fields' focus rings inside it. -->
        <div class="-mx-1 grid min-h-0 flex-1 content-start gap-4 overflow-y-auto px-1 pb-1" data-testid="template-questions-body">
        <!-- The template's description scrolls with the questions: with the keyboard open, a fixed one left the field no room. -->
        <Dialog.Description>{copy.templates[asking.id].description}</Dialog.Description>
        <div class="grid gap-1.5">
          <Label for="template-connection">{words.connection}</Label>
          {#if connections === null}
            <div class="bg-track h-9 animate-pulse rounded-md" data-testid="template-connection-loading"></div>
          {:else if connections === "unread"}
            <p class="text-muted-foreground text-xs" data-testid="template-connection-unread">{words.connectionUnread}</p>
          {:else if connections.length === 0}
            <p class="text-muted-foreground text-xs" data-testid="template-connection-none">{words.connectionNone[questions.tracker]}</p>
          {:else}
            <Select.Root type="single" value={answers.connection} onValueChange={(next) => (answers.connection = next)}>
              <Select.Trigger
                id="template-connection"
                class="tap-target w-full"
                aria-invalid={shown.connection ? "true" : undefined}
                aria-describedby={shown.connection ? "template-connection-problem" : undefined}
                data-template-field="connection"
                data-testid="template-connection"
              >
                {answers.connection || words.connectionChoose}
              </Select.Trigger>
              <Select.Content>
                {#each connections as connection (connection.id)}
                  <Select.Item value={connection.name} label={connection.name} class="pointer-coarse:min-h-11">
                    <span class="flex min-w-0 flex-col">
                      <span class="truncate">{connection.name}</span>
                      <span class="text-muted-foreground truncate text-xs">{connection.baseUrl}</span>
                    </span>
                  </Select.Item>
                {/each}
              </Select.Content>
            </Select.Root>
            {#if shown.connection}<p id="template-connection-problem" class="text-status-danger text-xs" data-testid="template-problem" data-field="connection">{words.problems.connectionRequired}</p>{/if}
          {/if}
        </div>
        {@render labelField("project", questions.tracker === "github" ? words.repository : words.projectKey, answers.project, (next) => (answers.project = next), questions.tracker === "github" ? words.repositoryHelp : words.projectKeyHelp)}
        {@render labelField("label", words.label, answers.label, (next) => (answers.label = next), words.labelHelp)}
        <p class="text-muted-foreground text-xs" data-testid="template-requeue">{words.requeue}</p>
        {#if questions.progress}
          <div class="grid gap-3">
            <label class="flex min-h-11 cursor-pointer items-center justify-between gap-3">
              <span class="grid gap-0.5">
                <span class="text-sm font-medium">{words.progress}</span>
                <span class="text-muted-foreground text-xs">{words.progressHelp}</span>
              </span>
              <Switch class="tap-area" checked={progressOn} onCheckedChange={(checked) => (progressOn = checked)} data-testid="template-progress" />
            </label>
            {#if progressOn && answers.progress}
              {@const progress = answers.progress}
              <div class="grid gap-3 sm:grid-cols-3" data-testid="template-progress-labels">
                {@render labelField("started", words.started, progress.started, (next) => (progress.started = next))}
                {@render labelField("done", words.done, progress.done, (next) => (progress.done = next))}
                {@render labelField("blocked", words.blocked, progress.blocked, (next) => (progress.blocked = next))}
              </div>
            {/if}
          </div>
        {/if}
        </div>
        <!-- One row at every width: on a phone the two share it, side by side. -->
        <div class="flex shrink-0 flex-row justify-end gap-2">
          <Button type="button" variant="outline" class="tap-target flex-1 sm:flex-none" onclick={back} data-testid="template-back">{words.back}</Button>
          <Button type="submit" class="tap-target flex-1 sm:flex-none" disabled={busy !== null || connections === null} data-testid="template-create">{words.create}</Button>
        </div>
      </form>
    {:else}
      <Dialog.Header>
        <Dialog.Title class="flex items-center gap-2"><PopupIcon icon={LayoutTemplateIcon} />{words.title}</Dialog.Title>
        <Dialog.Description>{words.description}</Dialog.Description>
      </Dialog.Header>
      <ul bind:this={list} class="grid gap-3 sm:grid-cols-2">
        {#each WORKFLOW_TEMPLATE_IDS as id (id)}
          <li>
            <Button
              variant="outline"
              class="flex h-full w-full flex-col items-start gap-1 p-3 text-left whitespace-normal"
              disabled={busy !== null}
              data-testid="workflow-template"
              data-template={id}
              onclick={() => choose(id)}
            >
              <span class="text-sm font-medium">{copy.templates[id].title}</span>
              <span class="text-muted-foreground text-xs font-normal">{copy.templates[id].description}</span>
            </Button>
          </li>
        {/each}
      </ul>
    {/if}
    <DialogClose />
  </Dialog.Content>
</Dialog.Root>
