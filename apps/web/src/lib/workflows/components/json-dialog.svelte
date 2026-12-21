<script lang="ts">
  /**
   * The draft as a document. Applying runs the text through `parseWorkflow` — the
   * function the server uses — and replaces the draft only when it passes, so the graph
   * is never handed something it cannot draw. Saving is still the toolbar's job.
   */
  import BracesIcon from "@lucide/svelte/icons/braces";
  import PopupIcon from "#lib/components/popup-icon.svelte";
  import { parseWorkflow, type WorkflowDefinition } from "@pdmux/core";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Dialog from "#lib/components/ui/dialog/index.js";
  import DialogClose from "#lib/popups/dialog-close.svelte";
  import { Textarea } from "#lib/components/ui/textarea/index.js";
  import InfoHint, { focusPastHint } from "#lib/dashboard/components/info-hint.svelte";
  import { getI18n } from "#lib/i18n/index.js";
  import { downloadJson, exportFileName, problemLines } from "../wording";
  import ProblemList from "./problem-list.svelte";

  let {
    open = $bindable(false),
    definition,
    editable,
    onApply,
  }: { open?: boolean; definition: WorkflowDefinition; editable: boolean; onApply: (definition: WorkflowDefinition) => void } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  let text = $state("");
  let problems = $state<string[]>([]);

  $effect(() => {
    if (open) {
      text = JSON.stringify(definition, null, 2);
      problems = [];
    }
  });

  function apply(): void {
    let document: unknown;
    try {
      document = JSON.parse(text);
    } catch {
      problems = [copy.importDialog.invalidJson];
      return;
    }
    if (document === null || typeof document !== "object" || Array.isArray(document)) {
      problems = [copy.json.invalid];
      return;
    }
    const parsed = parseWorkflow(document);
    if (!parsed.ok) {
      problems = problemLines(parsed.issues, copy, document);
      return;
    }
    onApply(parsed.source ?? parsed.definition);
    open = false;
  }
</script>

<Dialog.Root bind:open>
  <Dialog.Content showCloseButton={false} class="flex max-h-[90dvh] flex-col sm:max-w-2xl" onOpenAutoFocus={focusPastHint} data-testid="workflow-json">
    <Dialog.Header class="min-w-0">
      <div class="flex min-w-0 items-center gap-1 pe-8">
        <Dialog.Title class="flex min-w-0 items-center gap-2"><PopupIcon icon={BracesIcon} /><span class="min-w-0 truncate">{copy.json.title}</span></Dialog.Title>
        <span class="-my-3 inline-flex"><InfoHint label={copy.json.title} text={copy.json.description} /></span>
      </div>
      <Dialog.Description class="sr-only">{copy.json.description}</Dialog.Description>
    </Dialog.Header>
    <Textarea
      class="min-h-64 flex-1 font-mono text-xs"
      aria-label={copy.json.title}
      readonly={!editable}
      bind:value={text}
      data-testid="workflow-json-text"
    />
    <ProblemList {problems} testid="workflow-json-problem" scrolls />
    <Dialog.Footer class="gap-2">
      <Button variant="outline" onclick={() => downloadJson(definition, exportFileName(definition.name))}>{copy.json.download}</Button>
      <Button variant="outline" onclick={() => (open = false)}>{i18n.t.dash.form.cancel}</Button>
      {#if editable}<Button onclick={apply} data-testid="workflow-json-apply">{copy.json.apply}</Button>{/if}
    </Dialog.Footer>
    <DialogClose />
  </Dialog.Content>
</Dialog.Root>
