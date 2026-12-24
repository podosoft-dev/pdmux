<script lang="ts">
  /**
   * "New workflow": a card per template. A template that asks nothing is saved on the click
   * and opened in the editor, so there is no unsaved new workflow to lose. One that reads an
   * issue tracker asks first, in the same dialog: which connection, which repository or
   * project, and which labels, if any (`TEMPLATE_QUESTIONS`). One that releases asks for its host and commands. The answers' meaning is
   * `workflowTemplate`'s; this only collects them.
   *
   * The questions step is a column: the title and the two buttons stay where they are and only
   * the questions between them scroll, so Create is on screen the moment the step opens, on a
   * 320px phone too. Its height is fixed, not the text's: choosing how it runs changes words, and a
   * window that followed them moved under the pointer. While more is below, the questions' bottom
   * fades (`MORE_BELOW`). On a phone the dialog is the whole screen, as the settings window is
   * (design contract §6 rule 4: a popup there rises from the bottom or fills the screen). Each question is one block in that column, shown by its flag in
   * `TemplateQuestions`; another question is one more flag and one more block.
   *
   * How it runs (`HowItRuns`) starts without a person: a run like that needs a label or an
   * author to pick issues by, and until one is written Create is off and the line above it says why.
   * The dialog is placed in the visible part of the window (the on-screen keyboard open, read from
   * the visual viewport, since the keyboard does not change the layout a media query reads). On a low
   * window it takes that part's whole height, so its edge never cuts across the app's tab bar, the row is slimmer, and a field that has
   * the focus is scrolled whole into view each time the visible part changes; the dialog follows that part at once, with no
   * transition, so the field is scrolled against the height it ends at. A field's error takes
   * the place of its hint: both would say the same shape twice. The line at the top and the hints of
   * the label and the author follow how it runs: without a person they pick, they are not optional.
   */
  import { tick, untrack } from "svelte";
  import LayoutTemplateIcon from "@lucide/svelte/icons/layout-template";
  import PopupIcon from "#lib/components/popup-icon.svelte";
  import { goto } from "$app/navigation";
  import { toast } from "svelte-sonner";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Dialog from "#lib/components/ui/dialog/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import SelectName from "#lib/components/select-name.svelte";
  import { Switch } from "#lib/components/ui/switch/index.js";
  import DialogClose from "#lib/popups/dialog-close.svelte";
  import { MORE_BELOW, watchMoreBelow } from "#lib/dashboard/more-below.js";
  import InfoHint, { focusPastHint } from "#lib/dashboard/components/info-hint.svelte";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { WINDOW_PHONE } from "#lib/popups/popup-classes.js";
  import { workflowsApi } from "../api";
  import { connectionsApi, type HttpConnectionRow } from "../connections";
  import { isIssueTemplate, runWords } from "../run-words";
  import { runsWindows, type ScopedHost } from "../node-form";
  import HostChoiceQuestions from "./host-choice-questions.svelte";
  import { aisApi, canChoose, programsOf } from "#lib/ais/ais.js";
  import { useSettings } from "#lib/settings/settings-state.svelte.js";
  import { installedPrograms } from "@pdmux/core";
  import { aiProgramsApi, catalogOf } from "../programs";
  import DeliveryQuestions from "./delivery-questions.svelte";
  import ReleaseQuestions from "./release-questions.svelte";
  import CoderChoice, { type CoderChoices } from "./coder-choice.svelte";
  import HowItRuns from "./how-it-runs.svelte";
  import {
    TEMPLATE_QUESTIONS,
    WORKFLOW_TEMPLATE_IDS,
    templateAnswerProblems,
    templateNeedsFilter,
    workflowTemplate,
    type DeliveryAnswers,
    type HostChoiceAnswers,
    type ReleaseAnswers,
    type TemplateAnswerField,
    type TemplateAnswerProblem,
    type TemplateAnswers,
    type TemplateCoder,
    type TemplateQuestions,
    type WorkflowTemplateId,
  } from "../templates";
  import { workflowError } from "../wording";

  let { open = $bindable(false), hosts = [] }: { open?: boolean; hosts?: readonly ScopedHost[] } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  const words = $derived(copy.gallery);
  let busy = $state<WorkflowTemplateId | null>(null);

  /** The template whose questions are open; null shows the list. */
  let asking = $state<{ id: WorkflowTemplateId; questions: TemplateQuestions } | null>(null);
  /** The template that chooses its host asks who decides, and on which host (`HostChoiceQuestions`). */
  let choosing = $state(false);
  /** The saved connections of the tracker's kind; null while they load, "unread" when they could not be read. */
  let connections = $state<readonly HttpConnectionRow[] | null | "unread">(null);
  let answers = $state<TemplateAnswers>(emptyAnswers());
  let progressOn = $state(false);
  /** Errors stand at their fields once Create was pressed, and follow the answers after. */
  let tried = $state(false);
  let form = $state<HTMLFormElement | null>(null);
  let list = $state<HTMLUListElement | null>(null);
  let body = $state<HTMLDivElement | null>(null);

  const settings = useSettings();
  /** The AIs and the programs to choose the coding steps' from; null while they load. */
  let choices = $state.raw<CoderChoices | null>(null);
  let coder = $state.raw<TemplateCoder | null>(null);
  /** A template that starts a coding CLI was asked for with nothing chosen: it is said at the choice. */
  let coderMissing = $state(false);
  let choicesRead: Promise<void> = Promise.resolve();
  /** The templates that start no coding CLI, and so need no AI. */
  const WITHOUT_CODER: ReadonlySet<WorkflowTemplateId> = new Set(["blank", "release", "scheduledCheck", "approveThenCommand"]);

  /** Read each time the window opens: an AI may have been added from it a moment ago. */
  async function loadChoices(): Promise<void> {
    choices = null;
    coder = null;
    coderMissing = false;
    const [rows, catalog] = await Promise.all([aisApi.list().catch(() => null), aiProgramsApi.list().then((view) => view.catalog, () => null)]);
    const ais = Array.isArray(rows) ? rows : ("unread" as const);
    const programs = catalogOf(Array.isArray(catalog) ? catalog : null);
    choices = { ais, programs };
    const first = ais === "unread" ? undefined : [...ais].sort((a, b) => Number(a.kind === "list") - Number(b.kind === "list")).find((row) => canChoose(row, ais));
    // Without an AI, one program that a host says it has; none is made up where no host has said.
    const installed = new Set(hosts.flatMap((host) => installedPrograms(host.aiPrograms) ?? []));
    const program = programs.find(({ id, startable, detects }) => startable && detects && installed.has(id));
    coder = first ? { ai: first.key } : program ? { program: program.id } : null;
  }
  $effect(() => {
    if (open) choicesRead = untrack(loadChoices);
  });
  /** What the choice is called, and the programs it can turn out to be. */
  const coderPrograms = $derived.by(() => {
    if (!choices || !coder) return [];
    const chosen = coder;
    return "ai" in chosen ? programsOf(chosen.ai, choices.ais === "unread" ? [] : choices.ais, choices.programs) : choices.programs.filter(({ id }) => id === chosen.program);
  });
  const coderName = $derived.by((): string => {
    if (!coder) return "";
    const chosen = coder;
    return "ai" in chosen ? (Array.isArray(choices?.ais) ? (choices.ais.find(({ key }) => key === chosen.ai)?.label ?? chosen.ai) : chosen.ai) : (coderPrograms[0]?.label ?? chosen.program);
  });
  function openSettings(): void {
    open = false;
    settings?.show("aiPrograms");
  }

  /** The chosen connection's API origin: the template's pull request address and claim are on that GitHub. */
  const chosenOrigin = $derived(Array.isArray(connections) ? connections.find((row) => row.name === answers.connection)?.origin : undefined);
  const given = $derived<TemplateAnswers>({ ...answers, progress: progressOn ? answers.progress : null, ...(chosenOrigin === undefined ? {} : { connectionOrigin: chosenOrigin }) });
  /** How many connections the select offers: with one or more, one must be chosen. */
  const offered = $derived(Array.isArray(connections) ? connections.length : 0);
  const problems = $derived(asking ? templateAnswerProblems(asking.questions, given, offered) : {});
  const shown = $derived<Partial<Record<TemplateAnswerField, TemplateAnswerProblem>>>(tried ? problems : {});
  /** A run without a person and neither a label nor an author: Create stays off, and says why. */
  const needsFilter = $derived(asking ? templateNeedsFilter(given) : false);
  const alone = $derived(answers.runs !== "asks");
  /** Whether the template whose questions are open starts a coding CLI. */
  const withCoder = $derived(asking !== null && !WITHOUT_CODER.has(asking.id));
  /** Nobody is there to answer the CLI, and no program it can be has a mode that goes on without asking. */
  const noAuto = $derived(withCoder && alone && coder !== null && !coderPrograms.some(({ permissions }) => permissions.includes("auto")));

  function emptyAnswers(): TemplateAnswers {
    return { connection: "", project: "", label: "", author: "", runs: "alone", progress: { started: "", done: "", blocked: "" } };
  }
  /** Beside the answers every issue template has: only a template that asks for them gets them. */
  function emptyDelivery(): DeliveryAnswers {
    return { folder: "", tests: "", merges: "person", stages: { working: "", finished: "", person: "" }, tag: "", atOnce: "1" };
  }

  function emptyRelease(): ReleaseAnswers {
    const usable = hosts.filter((host) => !runsWindows(host));
    // With one host there is nothing to choose.
    return { hostId: usable.length === 1 ? (usable[0]?.id ?? "") : "", folder: "", deployTest: "", checkTest: "", deployProduction: "", checkProduction: "", approval: "person" };
  }

  function problemText(field: TemplateAnswerField, problem: TemplateAnswerProblem): string {
    if (problem === "required" && field !== "project") return requiredText(field);
    if (problem === "required") return asking?.questions.tracker === "jira" ? words.problems.keyRequired : words.problems.repositoryRequired;
    return words.problems[problem];
  }

  function requiredText(field: TemplateAnswerField): string {
    if (field === "folder") return words.problems.folderRequired;
    if (field === "tests") return words.problems.testsRequired;
    return asking?.questions.release ? words.problems.commandRequired : words.problems.stageRequired;
  }

  async function choose(id: WorkflowTemplateId): Promise<void> {
    if (!WITHOUT_CODER.has(id)) {
      await choicesRead;
      if (!open) return;
      if (!coder) {
        coderMissing = true;
        await tick();
        document.getElementById("template-coder")?.focus();
        return;
      }
    }
    if (id === "chooseHost") return void (choosing = true);
    const questions = TEMPLATE_QUESTIONS[id];
    if (!questions) return create(id, undefined);
    answers = { ...emptyAnswers(), ...(questions.delivery ? { delivery: emptyDelivery() } : {}), ...(questions.release ? { release: emptyRelease() } : {}) };
    progressOn = false;
    tried = false;
    connections = questions.tracker === null ? [] : null;
    asking = { id, questions };
    // The first field is the connection when there is one to choose: wait for the list before focusing.
    const read = questions.tracker === null ? undefined : loadConnections(questions.tracker);
    await tick();
    // The pressed card is gone with its focus. Left to itself the window gives it to the first thing there is, the hint
    // beside the title, and opens its text over the questions: until the list is here the first field that is has it.
    focusFirst();
    // ⚠ A LIST THAT COMES LATE FINDS THE PERSON IN A FIELD: the focus is theirs from their first key or press, or the rest
    // of what they type opens the connections. Where the focus stands says nothing: the window puts it in the form itself.
    const asked = form;
    let inUse = false;
    for (const kind of ["pointerdown", "keydown"]) asked?.addEventListener(kind, () => (inUse = true), { once: true });
    await read;
    await tick();
    if (inUse || form !== asked) return;
    focusFirst();
  }

  /** ⚠ ON A TOUCH SCREEN NOT A FIELD SOMEBODY TYPES INTO: its focus opens the keyboard over questions nobody has read yet. */
  function focusFirst(): void {
    const first = form?.querySelector<HTMLElement>("#template-host, [data-template-field]");
    const typed = first instanceof HTMLInputElement && window.matchMedia("(pointer: coarse)").matches;
    (typed ? form?.closest<HTMLElement>("[role='dialog']") : first)?.focus();
  }

  async function loadConnections(tracker: NonNullable<TemplateQuestions["tracker"]>): Promise<void> {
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
    const id = asking?.id ?? "chooseHost";
    asking = null;
    choosing = false;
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

  async function create(id: WorkflowTemplateId, made: TemplateAnswers | undefined, hostChoice?: HostChoiceAnswers): Promise<void> {
    if (busy) return;
    busy = id;
    try {
      const created = await workflowsApi.create(workflowTemplate(id, copy.templates, i18n.locale, made, hostChoice, coder ?? undefined));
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
      // The keyboard opens after a field takes the focus and the dialog shrinks under it: keep that field whole in view.
      void tick().then(keepFocusedInView);
    };
    read();
    viewport.addEventListener("resize", read);
    viewport.addEventListener("scroll", read);
    return () => {
      viewport.removeEventListener("resize", read);
      viewport.removeEventListener("scroll", read);
    };
  });
  function keepFocusedInView(): void {
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && body?.contains(focused)) focused.scrollIntoView({ block: "nearest" });
  }
  /** Lower than this, the questions step is a window of its own: whole height, slim spacing. */
  const LOW_WINDOW = 480;
  const low = $derived((asking !== null || choosing) && visible !== null && visible.height < LOW_WINDOW);
  /** The visible part, for the classes to place the dialog in (`WINDOW_PHONE` on a phone). */
  const placed = $derived(visible ? `--pdmux-visible-top: ${visible.top}px; --pdmux-visible-height: ${visible.height}px` : undefined);
  /**
   * Centred in the visible part, at most 90% of it; the questions at a height of their own, which no answer changes.
   * ⚠ `transition-none`: shadcn's `duration-100` with no transition property makes every property a transition, so
   * the dialog took 100ms to follow the keyboard, and the focused field, still in view when `keepFocusedInView` ran,
   * ended under the fold. The opening animation is a keyframe animation and keeps its `duration-100`.
   */
  const CENTRED = "top-[calc(var(--pdmux-visible-top,0px)_+_var(--pdmux-visible-height,100dvh)/2)] max-h-[calc(var(--pdmux-visible-height,100dvh)*0.9)] transition-none sm:max-w-2xl";
  const QUESTIONS_HEIGHT = "h-[min(48rem,calc(var(--pdmux-visible-height,100dvh)*0.9))]";
  // After `WINDOW_PHONE`, so a low phone window keeps 8px under its buttons, not the phone's 16.
  const LOW_HEIGHT = "h-[var(--pdmux-visible-height,100dvh)] max-h-none gap-2 p-2 max-[899px]:pb-[calc(0.5rem+env(safe-area-inset-bottom))]";
  $effect(() => {
    if (body) return watchMoreBelow(body);
  });

  // Closing the dialog forgets a half-answered template.
  $effect(() => {
    if (open) return;
    asking = null;
    choosing = false;
  });
</script>

{#snippet labelField(field: TemplateAnswerField, title: string, value: string, set: (next: string) => void, help?: string, about?: string)}
  {@const problem = shown[field]}
  <div class="grid gap-1.5">
    {#if about}
      <div class="flex items-center gap-1"><Label for="template-{field}">{title}</Label><span class="-my-3 inline-flex pointer-coarse:my-0"><InfoHint label={title} text={about} descriptionId="template-{field}-about" /></span></div>
    {:else}<Label for="template-{field}">{title}</Label>{/if}
    <Input
      id="template-{field}"
      class="tap-target"
      {value}
      autocapitalize="none"
      autocomplete="off"
      spellcheck={false}
      aria-invalid={problem ? "true" : undefined}
      aria-describedby={[problem ? `template-${field}-problem` : help ? `template-${field}-help` : "", about ? `template-${field}-about` : ""].filter(Boolean).join(" ") || undefined}
      oninput={(event) => set(event.currentTarget.value)}
      data-template-field={field}
    />
    {#if help && !problem}<p id="template-{field}-help" class="text-muted-foreground text-xs">{help}</p>{/if}
    {#if problem}<p id="template-{field}-problem" class="text-status-danger text-xs" data-testid="template-problem" data-field={field}>{problemText(field, problem)}</p>{/if}
  </div>
{/snippet}

{#snippet coderField()}
  <CoderChoice {choices} value={coder} missing={coderMissing} hint={asking === null} disabled={busy !== null} onChange={(next) => (coder = next)} onSettings={settings ? openSettings : undefined} />
{/snippet}

{#snippet about(id: WorkflowTemplateId)}
  <Dialog.Header class="min-w-0 shrink-0">
    <div class="flex min-w-0 items-center gap-1 pe-8">
      <Dialog.Title class="flex min-w-0 items-center gap-2"><PopupIcon icon={LayoutTemplateIcon} /><span class="min-w-0 truncate">{copy.templates[id].title}</span></Dialog.Title>
      <span class="-my-3 inline-flex"><InfoHint label={copy.templates[id].title} text={copy.templates[id].description} /></span>
    </div>
    <Dialog.Description class="sr-only" data-testid="template-description">{copy.templates[id].description}</Dialog.Description>
  </Dialog.Header>
{/snippet}

<Dialog.Root bind:open>
  <Dialog.Content
    showCloseButton={false}
    class={[CENTRED, WINDOW_PHONE, asking || choosing ? ["flex flex-col overflow-hidden", low ? LOW_HEIGHT : asking && QUESTIONS_HEIGHT] : "overflow-y-auto"]}
    style={placed}
    onOpenAutoFocus={focusPastHint}
    data-testid="workflow-gallery"
    data-step={asking || choosing ? "questions" : "list"}
    data-low={low ? "" : undefined}
  >
    {#if asking}
      {@const questions = asking.questions}
      {@render about(asking.id)}
      <form bind:this={form} class="flex min-h-0 flex-1 flex-col {low ? 'gap-2' : 'gap-4'}" novalidate onsubmit={submit} data-testid="workflow-template-questions" data-template={asking.id}>
        <!-- Only this part scrolls; px-1 keeps the fields' focus rings inside it. -->
        <div bind:this={body} class="-mx-1 grid min-h-0 flex-1 content-start gap-4 overflow-y-auto px-1 pb-1 {MORE_BELOW}" data-testid="template-questions-body">
        {#if questions.tracker !== null}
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
                  class="tap-target w-full min-w-0"
                  title={answers.connection || words.connectionChoose}
                  aria-invalid={shown.connection ? "true" : undefined}
                  aria-describedby={shown.connection ? "template-connection-problem" : undefined}
                  data-template-field="connection"
                  data-testid="template-connection"
                >
                  <SelectName text={answers.connection || words.connectionChoose} />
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
        {/if}
        {#if questions.delivery && answers.delivery}
          <DeliveryQuestions asks={questions.delivery} value={answers.delivery} field={labelField} />
        {/if}
        {#if answers.release}
          <ReleaseQuestions value={answers.release} {hosts} hostMissing={shown.host !== undefined} field={labelField} />
        {/if}
        {#if isIssueTemplate(asking.id) && questions.tracker !== null}
          <HowItRuns template={asking.id} bind:value={() => answers.runs ?? "alone", (next) => (answers.runs = next)} />
          {@render labelField("label", words.label, answers.label, (next) => (answers.label = next), alone ? words.labelHelpAlone : words.labelEmpty, words.labelHelp)}
          {@render labelField("author", words.author, answers.author ?? "", (next) => (answers.author = next), (alone ? words.authorHelpAlone : words.authorHelp)[questions.tracker])}
        {/if}
        {#if withCoder}{@render coderField()}{/if}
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
        {#if needsFilter && isIssueTemplate(asking.id)}<p id="template-needs-filter" class="text-muted-foreground shrink-0 text-xs" data-testid="template-needs-filter">{runWords(copy, asking.id, "alone").needsFilter}</p>{/if}
        {#if noAuto}<p id="template-no-auto" class="text-status-warning shrink-0 text-xs" data-testid="template-no-auto">{fmt(words.aiNoAuto, { name: coderName })}</p>{/if}
        <!-- One row at every width: on a phone the two share it, side by side. -->
        <div class="flex shrink-0 flex-row justify-end gap-2">
          <Button type="button" variant="outline" class="tap-target flex-1 sm:flex-none" onclick={back} data-testid="template-back">{words.back}</Button>
          <Button type="submit" class="tap-target flex-1 sm:flex-none" disabled={busy !== null || connections === null || needsFilter || noAuto} aria-describedby={[needsFilter ? "template-needs-filter" : "", noAuto ? "template-no-auto" : ""].filter(Boolean).join(" ") || undefined} data-testid="template-create">{words.create}</Button>
        </div>
      </form>
    {:else if choosing}
      {@render about("chooseHost")}
      <HostChoiceQuestions {hosts} {low} busy={busy !== null} onBack={back} onCreate={(made) => create("chooseHost", undefined, made)} />
    {:else}
      <Dialog.Header class="min-w-0">
        <div class="flex min-w-0 items-center gap-1 pe-8">
          <Dialog.Title class="flex min-w-0 items-center gap-2"><PopupIcon icon={LayoutTemplateIcon} /><span class="min-w-0 truncate">{words.title}</span></Dialog.Title>
          <span class="-my-3 inline-flex"><InfoHint label={words.title} text={words.description} /></span>
        </div>
        <Dialog.Description class="sr-only">{words.description}</Dialog.Description>
      </Dialog.Header>
      {@render coderField()}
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
