<script lang="ts">
  /**
   * One AI program definition: how the agent starts the CLI and recognises it. Used by
   * the settings tab and by the workflow sheet, where a person can define the program
   * they just typed without leaving the node.
   *
   * The form checks what the server checks (`aiProgramProblems`) and shows each problem
   * under its field; a definition with a problem is not sent.
   */
  import { aiProgramProblems, argsOfTemplate, exitTextOf, type AiProgramSpec } from "@pdmux/core";
  import BotIcon from "@lucide/svelte/icons/bot";
  import { untrack } from "svelte";
  import { toast } from "svelte-sonner";
  import PopupIcon from "#lib/components/popup-icon.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import ChevronLeftIcon from "@lucide/svelte/icons/chevron-left";
  import * as Dialog from "#lib/components/ui/dialog/index.js";
  import DialogClose from "#lib/popups/dialog-close.svelte";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import { Switch } from "#lib/components/ui/switch/index.js";
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";
  import { errorCode } from "#lib/dashboard/api.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { aiProgramsApi, type AiProgramRow } from "#lib/workflows/programs.js";

  let {
    open = $bindable(false),
    inline = false,
    initial,
    rowId,
    builtin = false,
    onSaved,
  }: {
    open?: boolean;
    /**
     * Drawn in place of the list it edits (the settings window's AI programs and HTTP connections
     * tabs), with a back button, instead of as a dialog over the window: nothing opens over the
     * settings window but a confirm (contract §6 rule 4).
     */
    inline?: boolean;
    initial: AiProgramSpec;
    /** The stored row being edited; null adds a new one. */
    rowId: string | null;
    /** The id is a built-in's: empty screen patterns keep the built-in's rules. */
    builtin?: boolean;
    onSaved?: (row: AiProgramRow) => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.aiPrograms);
  type Draft = Record<"id" | "label" | "command" | "modelArgs" | "effortArgs" | "efforts" | "models" | "acceptEditsArgs" | "planArgs" | "bypassArgs" | "planBypassArgs" | "autoArgs" | "processNames" | "listModels" | "readyPattern" | "busyPattern" | "waitingPattern" | "promptPattern" | "exitText", string> & { paste: boolean };
  let draft = $state<Draft>(fromSpec(untrack(() => initial)));
  let saving = $state(false);
  let failure = $state<string | null>(null);
  let touched = $state(false);
  let content = $state<HTMLElement | null>(null);

  $effect(() => {
    if (open) {
      draft = fromSpec(initial);
      failure = null;
      touched = false;
    }
  });

  function fromSpec(spec: AiProgramSpec): Draft {
    const words = (values: readonly string[]): string => values.join(" ");
    const commas = (values: readonly string[]): string => values.join(", ");
    return {
      id: spec.id,
      label: spec.label,
      command: spec.command,
      modelArgs: words(spec.modelArgs),
      effortArgs: words(spec.effortArgs),
      efforts: commas(spec.efforts),
      models: commas(spec.models),
      acceptEditsArgs: words(spec.acceptEditsArgs),
      planArgs: words(spec.planArgs ?? []),
      bypassArgs: words(spec.bypassArgs),
      planBypassArgs: words(spec.planBypassArgs ?? []),
      autoArgs: words(spec.autoArgs ?? []),
      processNames: commas(spec.processNames),
      listModels: words(spec.listModels),
      readyPattern: spec.readyPattern ?? "",
      busyPattern: spec.busyPattern ?? "",
      waitingPattern: spec.waitingPattern ?? "",
      promptPattern: spec.promptPattern ?? "",
      exitText: spec.exitText ?? "",
      paste: spec.paste,
    };
  }

  function commaList(text: string): string[] {
    return text.split(",").map((value) => value.trim()).filter((value) => value.length > 0);
  }

  const spec = $derived.by((): AiProgramSpec => {
    const out: AiProgramSpec = {
      id: draft.id.trim(),
      label: draft.label.trim(),
      command: draft.command.trim(),
      modelArgs: argsOfTemplate(draft.modelArgs),
      effortArgs: argsOfTemplate(draft.effortArgs),
      efforts: commaList(draft.efforts),
      models: commaList(draft.models),
      acceptEditsArgs: argsOfTemplate(draft.acceptEditsArgs),
      planArgs: argsOfTemplate(draft.planArgs),
      bypassArgs: argsOfTemplate(draft.bypassArgs),
      planBypassArgs: argsOfTemplate(draft.planBypassArgs),
      autoArgs: argsOfTemplate(draft.autoArgs),
      processNames: commaList(draft.processNames),
      listModels: argsOfTemplate(draft.listModels),
      paste: draft.paste,
    };
    for (const field of ["readyPattern", "busyPattern", "waitingPattern", "promptPattern"] as const) {
      if (draft[field].trim() !== "") out[field] = draft[field];
    }
    if (draft.exitText.trim() !== "") out.exitText = draft.exitText.trim();
    return out;
  });
  const problems = $derived(aiProgramProblems(spec));
  /** What a built-in of this id is ended with when the field is left empty. */
  const builtinExit = $derived(exitTextOf([], spec.id));
  const title = $derived.by(() => {
    if (rowId) return fmt(copy.dialog.titleEdit, { program: initial.label || initial.id });
    return builtin ? fmt(copy.customize, { program: initial.label || initial.id }) : copy.dialog.titleNew;
  });

  function problemOf(field: string): string | null {
    if (!touched) return null;
    const problem = problems.find((entry) => entry.field === field);
    return problem ? ((copy.errors as Record<string, string>)[problem.code] ?? copy.errors.other) : null;
  }

  async function save(event: Event): Promise<void> {
    event.preventDefault();
    touched = true;
    if (problems.length > 0 || saving) return;
    saving = true;
    failure = null;
    try {
      const row = rowId ? await aiProgramsApi.update(rowId, spec) : await aiProgramsApi.create(spec);
      toast.success(fmt(copy.saved, { program: row.spec.label }));
      open = false;
      onSaved?.(row);
    } catch (cause) {
      const code = errorCode(cause);
      failure = (copy.errors as Record<string, string>)[code] ?? copy.errors.other;
    } finally {
      saving = false;
    }
  }

  const TEXT_FIELDS = [
    { key: "command", hint: "commandHint", mono: true },
    { key: "modelArgs", hint: "modelArgsHint", mono: true },
    { key: "models", hint: "commaHint", mono: false },
    { key: "effortArgs", hint: "effortArgsHint", mono: true },
    { key: "efforts", hint: "commaHint", mono: false },
    { key: "acceptEditsArgs", hint: "permissionHint", mono: true },
    { key: "planArgs", hint: "permissionHint", mono: true },
    { key: "bypassArgs", hint: "permissionHint", mono: true },
    { key: "planBypassArgs", hint: "permissionHint", mono: true },
    { key: "autoArgs", hint: "permissionHint", mono: true },
    { key: "processNames", hint: "processNamesHint", mono: false },
    { key: "listModels", hint: null, mono: true },
  ] as const;
  const PATTERNS = ["readyPattern", "busyPattern", "waitingPattern", "promptPattern"] as const;
</script>

{#snippet field(key: keyof Draft & string, hint: string | null, mono: boolean, disabled = false, note: string | null = null, help: string | null = null)}
  {@const problem = problemOf(key)}
  {@const said = note ?? (hint ? (copy.dialog as Record<string, string>)[hint] : null)}
  <div class="grid content-start gap-1.5" data-testid={`ai-program-field-${key}`}>
    <div class="flex items-center gap-1">
      <Label for={`ai-program-${key}`}>{(copy.dialog as Record<string, string>)[key] ?? key}</Label>
      {#if help}<span class="-my-3 inline-flex pointer-coarse:my-0"><InfoHint label={(copy.dialog as Record<string, string>)[key] ?? key} text={help} descriptionId={`ai-program-${key}-help`} /></span>{/if}
    </div>
    <Input id={`ai-program-${key}`} class={mono ? "font-mono text-sm" : ""} value={String(draft[key])} {disabled} aria-invalid={problem !== null}
      aria-describedby={[help && `ai-program-${key}-help`, said && `ai-program-${key}-note`].filter(Boolean).join(" ") || undefined}
      oninput={(event) => { (draft as Record<string, unknown>)[key] = event.currentTarget.value; }} />
    {#if problem}<p class="text-status-danger text-xs" data-testid="ai-program-problem">{problem}</p>{/if}
    {#if said}<p id={`ai-program-${key}-note`} class="text-muted-foreground text-xs">{said}</p>{/if}
  </div>
{/snippet}

{#if inline}
  {#if open}
    <div class="flex h-full min-h-0 flex-col" data-testid="ai-program-dialog" data-pdmux-inline-editor>
      <div class="border-line-soft flex h-11 shrink-0 items-center gap-1 border-b ps-1 pe-4 text-ui">
        <Button variant="ghost" size="icon" class="pointer-coarse:size-11" onclick={() => (open = false)} disabled={saving} aria-label={copy.title} data-testid="ai-program-dialog-back"><ChevronLeftIcon class="size-4" aria-hidden="true" /></Button>
        <span class="text-muted-foreground shrink-0">{copy.title}</span>
        <span class="text-muted-foreground" aria-hidden="true">/</span>
        <span class="min-w-0 truncate font-medium">{title}</span>
        <InfoHint label={title} text={copy.dialog.description} />
      </div>
      {@render formBody()}
      <div class="border-line-soft flex shrink-0 items-center justify-end gap-2 border-t px-5 py-3 max-[899px]:[&>*]:h-11 max-[899px]:[&>*]:flex-1" data-pdmux-popup-footer>
        {@render actions()}
      </div>
    </div>
  {/if}
{:else}
<Dialog.Root bind:open>
  <!-- Focus goes to the dialog, not its first field: on a phone a focused input raises the keyboard over the form. -->
  <Dialog.Content showCloseButton={false} bind:ref={content} tabindex={-1} class="flex max-h-[calc(100dvh-2rem)] flex-col gap-0 p-0 sm:max-w-2xl" data-testid="ai-program-dialog"
    onOpenAutoFocus={(event) => { event.preventDefault(); content?.focus(); }}>
    <Dialog.Header class="min-w-0 border-b p-4 pr-12">
      <div class="flex min-w-0 items-center gap-1">
        <Dialog.Title class="flex min-w-0 items-center gap-2"><PopupIcon icon={BotIcon} /><span class="min-w-0 truncate">{title}</span></Dialog.Title>
        <span class="-my-3 inline-flex"><InfoHint label={title} text={copy.dialog.description} /></span>
      </div>
      <Dialog.Description class="sr-only">{copy.dialog.description}</Dialog.Description>
    </Dialog.Header>
    {@render formBody()}

    <Dialog.Footer class="mx-0 mb-0 flex-row justify-end gap-2 border-t p-4">
      {@render actions()}
    </Dialog.Footer>
    <DialogClose />
  </Dialog.Content>
</Dialog.Root>
{/if}

{#snippet formBody()}
    <form id="ai-program-form" class="grid min-h-0 flex-1 gap-4 overflow-y-auto p-4" onsubmit={save}>
      {#if failure}<p class="border-status-danger/40 bg-status-danger/5 text-status-danger rounded-md border p-2 text-sm" role="alert" data-testid="ai-program-failure">{failure}</p>{/if}
      <div class="grid gap-4 sm:grid-cols-2">
        <div class="grid content-start gap-1.5" data-testid="ai-program-field-id">
          <Label for="ai-program-id">{copy.dialog.id}</Label>
          <Input id="ai-program-id" class="font-mono text-sm" value={draft.id} disabled={rowId !== null || builtin} aria-invalid={problemOf("id") !== null}
            oninput={(event) => { draft.id = event.currentTarget.value; }} />
          {#if problemOf("id")}<p class="text-status-danger text-xs" data-testid="ai-program-problem">{problemOf("id")}</p>{/if}
          <p class="text-muted-foreground text-xs">{copy.dialog.idFormat} {copy.dialog.idBuiltin}</p>
        </div>
        {@render field("label", null, false)}
      </div>
      {#each TEXT_FIELDS as entry (entry.key)}{@render field(entry.key, entry.hint, entry.mono)}{/each}
      {@render field("exitText", null, true, false, builtinExit === null ? copy.dialog.exitTextEmpty : fmt(copy.dialog.exitTextBuiltin, { command: builtinExit }), copy.dialog.exitTextHint)}
      <div role="group" aria-labelledby="ai-program-detection" aria-describedby="ai-program-detection-help" class="grid gap-3 border-t pt-4">
        <div class="flex items-center gap-1">
          <h3 id="ai-program-detection" class="text-muted-foreground text-xs font-medium uppercase">{copy.dialog.detection}</h3>
          <span class="-my-3 inline-flex pointer-coarse:my-0"><InfoHint label={copy.dialog.detection} text={copy.dialog.detectionHint} descriptionId="ai-program-detection-help" /></span>
        </div>
        <p class="text-muted-foreground text-xs">{copy.dialog.detectionFormat}{builtin ? ` ${copy.dialog.detectionBuiltin}` : ""}</p>
        {#each PATTERNS as key (key)}{@render field(key, null, true)}{/each}
        <Label class="flex items-center gap-2 font-normal">
          <Switch checked={draft.paste} onCheckedChange={(checked) => { draft.paste = checked; }} data-testid="ai-program-paste" />
          {copy.dialog.paste}
        </Label>
      </div>
    </form>
{/snippet}

{#snippet actions()}
      <Button variant="outline" onclick={() => (open = false)} disabled={saving}>{copy.dialog.cancel}</Button>
      <Button type="submit" form="ai-program-form" disabled={saving} data-testid="ai-program-save">{saving ? copy.dialog.saving : copy.dialog.save}</Button>
{/snippet}
