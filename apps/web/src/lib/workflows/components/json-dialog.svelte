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
  import { getI18n } from "#lib/i18n/index.js";
  import { issueText } from "../node-form";
  import { downloadJson, exportFileName } from "../wording";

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
      problems = parsed.issues.slice(0, 8).map((issue) => `${issue.path}: ${issueText(issue, copy)}`);
      return;
    }
    onApply(parsed.definition);
    open = false;
  }
</script>

<Dialog.Root bind:open>
  <Dialog.Content showCloseButton={false} class="flex max-h-[90dvh] flex-col sm:max-w-2xl" data-testid="workflow-json">
    <Dialog.Header>
      <Dialog.Title class="flex items-center gap-2"><PopupIcon icon={BracesIcon} />{copy.json.title}</Dialog.Title>
      <Dialog.Description>{copy.json.description}</Dialog.Description>
    </Dialog.Header>
    <Textarea
      class="min-h-64 flex-1 font-mono text-xs"
      aria-label={copy.json.title}
      readonly={!editable}
      bind:value={text}
      data-testid="workflow-json-text"
    />
    {#if problems.length > 0}
      <ul class="text-status-danger grid max-h-32 gap-0.5 overflow-y-auto text-xs" data-testid="workflow-json-problem">
        {#each problems as problem, index (index)}<li>{problem}</li>{/each}
      </ul>
    {/if}
    <Dialog.Footer class="gap-2">
      <Button variant="outline" onclick={() => downloadJson(definition, exportFileName(definition.name))}>{copy.json.download}</Button>
      <Button variant="outline" onclick={() => (open = false)}>{i18n.t.dash.form.cancel}</Button>
      {#if editable}<Button onclick={apply} data-testid="workflow-json-apply">{copy.json.apply}</Button>{/if}
    </Dialog.Footer>
    <DialogClose />
  </Dialog.Content>
</Dialog.Root>
