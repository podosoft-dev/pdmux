<script lang="ts">
  /**
   * Starting a run: the workflow's declared inputs as a form, then `POST …/runs`.
   *
   * Each value is coerced by `resolveInputs` from `@pdmux/core` — the function the API
   * checks a start with — so a value the form accepts is a value the server accepts.
   * Always a dialog, even with no inputs: a run acts on hosts as the owner, and one
   * press on a list row should not be all it takes.
   *
   * The dry run switch says, while it is on, what still runs for real: a dry run holds back
   * what pdmux writes to outside services, and nothing it does on a host. When the workflow saves an issue's files, a
   * second switch lets the dry run save them too, to a folder of its own that goes when it ends.
   */
  import PlayIcon from "@lucide/svelte/icons/play";
  import PopupIcon from "#lib/components/popup-icon.svelte";
  import { resolveInputs, type WorkflowDefinition, type WorkflowInput } from "@pdmux/core";
  import { toast } from "svelte-sonner";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Dialog from "#lib/components/ui/dialog/index.js";
  import DialogClose from "#lib/popups/dialog-close.svelte";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import SelectName from "#lib/components/select-name.svelte";
  import { Switch } from "#lib/components/ui/switch/index.js";
  import { Textarea } from "#lib/components/ui/textarea/index.js";
  import InfoHint, { focusPastHint } from "#lib/dashboard/components/info-hint.svelte";
  import { getI18n } from "#lib/i18n/index.js";
  import { workflowsApi } from "../api";
  import type { WorkflowRunView } from "../types";
  import { workflowError } from "../wording";
  import { issueFilesOf, startedText } from "../dry-run-view";
  import { givenInputs } from "../empty-input";

  let {
    open = $bindable(false),
    workflowId,
    name,
    inputs,
    definition,
    onStarted,
  }: {
    open?: boolean;
    workflowId: string;
    name: string;
    inputs: readonly WorkflowInput[];
    /** The version that would run: whether it saves an issue's files. */
    definition: Pick<WorkflowDefinition, "nodes" | "edges">;
    onStarted?: (run: WorkflowRunView) => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  let values = $state<Record<string, string | boolean>>({});
  let busy = $state(false);
  let dryRun = $state(false);
  let dryRunFiles = $state(false);
  const issueFiles = $derived(issueFilesOf(definition));
  let problems = $state<Record<string, string>>({});

  // A reopened dialog starts from the defaults again.
  $effect(() => {
    if (!open) return;
    const fresh: Record<string, string | boolean> = {};
    for (const input of inputs) {
      if (input.type === "boolean") fresh[input.key] = input.default === true;
      else fresh[input.key] = input.default === undefined ? "" : String(input.default);
    }
    values = fresh;
    problems = {};
    dryRun = false;
    dryRunFiles = false;
  });

  async function start(): Promise<void> {
    if (busy) return;
    const resolved = resolveInputs(inputs, givenInputs(inputs, values));
    if (!resolved.ok) {
      problems = Object.fromEntries(resolved.issues.map((issue) => [issue.path.replace(/^inputs\./, ""), issue.code]));
      return;
    }
    busy = true;
    try {
      const run = await workflowsApi.run(workflowId, resolved.values, { dryRun, dryRunFiles: dryRunFiles && issueFiles.saves });
      toast.success(startedText(dryRun, copy));
      open = false;
      onStarted?.(run);
    } catch (cause) {
      toast.error(workflowError(cause, copy));
    } finally {
      busy = false;
    }
  }
</script>

<Dialog.Root bind:open>
  <Dialog.Content showCloseButton={false} onOpenAutoFocus={focusPastHint} data-testid="workflow-run-dialog" class="max-h-[90dvh] overflow-y-auto">
    <Dialog.Header class="min-w-0">
      <Dialog.Title class="flex items-center gap-2"><PopupIcon icon={PlayIcon} />{copy.run.title}</Dialog.Title>
      <Dialog.Description class="break-words">{name}</Dialog.Description>
    </Dialog.Header>
    {#if inputs.length > 0}
      <form class="grid gap-4" onsubmit={(event) => { event.preventDefault(); void start(); }}>
        {#each inputs as input (input.key)}
          <div class="grid gap-1.5" data-testid="workflow-run-input" data-input={input.key}>
            <Label for={`run-${input.key}`}>{input.label}{input.required ? " *" : ""}</Label>
            {#if input.type === "boolean"}
              <Switch id={`run-${input.key}`} checked={values[input.key] === true} onCheckedChange={(checked) => (values[input.key] = checked)} />
            {:else if input.type === "select"}
              <Select.Root type="single" value={String(values[input.key] ?? "")} onValueChange={(value) => (values[input.key] = value)}>
                <Select.Trigger id={`run-${input.key}`} class="min-w-0 w-full" title={String(values[input.key] || copy.run.choose)}><SelectName text={String(values[input.key] || copy.run.choose)} /></Select.Trigger>
                <Select.Content>
                  {#each input.options ?? [] as option (option)}<Select.Item value={option}><SelectName text={option} wrap /></Select.Item>{/each}
                </Select.Content>
              </Select.Root>
            {:else if input.type === "text"}
              <Textarea id={`run-${input.key}`} rows={4} value={String(values[input.key] ?? "")} oninput={(event) => (values[input.key] = event.currentTarget.value)} />
            {:else}
              <Input id={`run-${input.key}`} type={input.type === "number" ? "number" : "text"} value={String(values[input.key] ?? "")} oninput={(event) => (values[input.key] = event.currentTarget.value)} />
            {/if}
            {#if problems[input.key]}
              <p class="text-status-danger text-xs" data-testid="workflow-run-problem">{(copy.issues as Record<string, string>)[problems[input.key] ?? ""] ?? copy.issues.other}</p>
            {/if}
          </div>
        {/each}
      </form>
    {/if}
    <div class="grid gap-1.5 border-t pt-3" data-testid="workflow-run-dry">
      <div class="flex items-center justify-between gap-3">
        <div class="flex items-center gap-1"><Label for="run-dry-run">{copy.dryRun.switch}</Label><span class="-my-3 inline-flex pointer-coarse:my-0"><InfoHint label={copy.dryRun.switch} text={dryRunFiles && issueFiles.saves ? copy.dryRun.switchHintFiles : copy.dryRun.switchHint} descriptionId="run-dry-run-help" /></span></div>
        <Switch id="run-dry-run" aria-describedby="run-dry-run-help" checked={dryRun} onCheckedChange={(checked) => (dryRun = checked)} data-testid="workflow-run-dry-switch" />
      </div>
      {#if dryRun && issueFiles.saves}
        <div class="flex items-center justify-between gap-3 pt-1.5" data-testid="workflow-run-dry-files">
          <div class="flex min-w-0 items-center gap-1"><Label for="run-dry-files">{copy.dryRun.filesSwitch}</Label><span class="-my-3 inline-flex pointer-coarse:my-0"><InfoHint label={copy.dryRun.filesSwitch} text={copy.dryRun.filesHint} descriptionId="run-dry-files-help" /></span></div>
          <Switch id="run-dry-files" aria-describedby="run-dry-files-help" checked={dryRunFiles} onCheckedChange={(checked) => (dryRunFiles = checked)} data-testid="workflow-run-dry-files-switch" />
        </div>
        {#if issueFiles.judged && !dryRunFiles}<p class="text-xs break-words" data-testid="workflow-run-dry-files-unread">{copy.dryRun.filesUnread}</p>{/if}
      {/if}
      {#if dryRun}<p class="text-xs break-words" data-testid="workflow-run-dry-real">{copy.dryRun.stillReal}</p>{/if}
    </div>
    <Dialog.Footer>
      <Button variant="outline" onclick={() => (open = false)}>{i18n.t.dash.form.cancel}</Button>
      <Button disabled={busy} onclick={start} data-testid="workflow-run-submit">{dryRun ? copy.dryRun.submit : copy.run.submit}</Button>
    </Dialog.Footer>
    <DialogClose />
  </Dialog.Content>
</Dialog.Root>
