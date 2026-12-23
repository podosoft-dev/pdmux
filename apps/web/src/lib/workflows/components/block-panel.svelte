<script lang="ts">
  import type { WorkflowBlock, WorkflowDefinition } from "@pdmux/core";
  import BlocksIcon from "@lucide/svelte/icons/blocks";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import TrashIcon from "@lucide/svelte/icons/trash";
  import XIcon from "@lucide/svelte/icons/x";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";
  import ConfirmDialog from "#lib/dashboard/components/confirm-dialog.svelte";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { callsIn, resultPorts, withResult } from "../local-blocks";
  import { edgeConditionLabel, nodeTitle } from "../node-form";
  import StepSelect from "./step-select.svelte";

  let { block, document, phone, onChoose, onChange, onCreate, onDelete, onClose }: {
    block: WorkflowBlock;
    document: WorkflowDefinition;
    phone: boolean;
    onChoose: (id: string) => void;
    onChange: (value: WorkflowBlock) => void;
    onCreate: () => void;
    onDelete: () => void;
    onClose: () => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  const words = $derived(copy.blocks);
  const calls = $derived(callsIn(document, block.id));
  const ports = $derived(resultPorts(block));
  const choices = $derived((document.blocks ?? []).map((one) => ({ id: one.id, name: one.name || one.id, refused: null })));
  let input = $state("");
  let output = $state("");
  let removing = $state(false);
  let forget = $state("");

  function canAdd(key: string, existing: string[]): boolean {
    return /^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(key) && existing.length < 32 && !existing.includes(key);
  }

  function addInput(): void {
    onChange({ ...block, inputs: [...block.inputs, input] });
    input = "";
  }

  function setOutput(key: string, value?: string): void {
    const outputs = { ...block.outputs };
    if (value === undefined) delete outputs[key];
    else outputs[key] = value;
    const next: WorkflowBlock = { ...block, outputs };
    if (!Object.keys(outputs).length) delete next.outputs;
    onChange(next);
  }

  function remove(): void {
    if (forget) onChange({ ...block, inputs: block.inputs.filter((key) => key !== forget) });
    else if (!calls.length) onDelete();
  }
</script>

<aside class={[
  "bg-background flex min-h-0 min-w-0 shrink-0 flex-col",
  phone ? "h-[62dvh] max-h-[calc(100%-8rem)] w-full border-t" : "w-[400px] max-w-[60%] border-l",
]} aria-labelledby="workflow-block-title" data-testid="workflow-block-panel">
  <header class="border-line-soft flex h-11 shrink-0 items-center gap-2 border-b px-4 pointer-coarse:h-12">
    <BlocksIcon class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
    <h2 id="workflow-block-title" class="text-sm font-medium">{words.title}</h2>
    <InfoHint label={words.title} text={words.about} />
  </header>
  <div class="grid min-h-0 flex-1 grid-cols-1 content-start gap-4 overflow-y-auto p-4" data-testid="workflow-block-fields">
    <div class="flex items-center gap-2">
      <div class="min-w-0 flex-1">
        <Label for="workflow-block-choice" class="sr-only">{words.title}</Label>
        <StepSelect id="workflow-block-choice" value={block.id} shown={block.name || block.id} options={choices} editable onChange={(id) => { if (id) onChoose(id); }} testid="workflow-block-choice" />
      </div>
      <Button variant="outline" class="pointer-coarse:h-11" onclick={onCreate} data-testid="workflow-block-new">
        <PlusIcon class="size-4" aria-hidden="true" />{words.create}
      </Button>
    </div>
    <div class="grid gap-1.5">
      <Label for="workflow-block-name">{words.name}</Label>
      <Input id="workflow-block-name" class="tap-target" value={block.name ?? ""} placeholder={block.id}
        oninput={(event) => { const next: WorkflowBlock = { ...block, name: event.currentTarget.value }; if (!next.name) delete next.name; onChange(next); }} />
    </div>
    {#if !block.nodes.length}
      <p class="text-muted-foreground text-xs" data-testid="workflow-block-empty">{words.empty}</p>
    {/if}
    <div class="grid grid-cols-1 gap-1.5">
      <div class="flex items-center gap-1">
        <Label for="workflow-block-input">{words.input}</Label>
        <InfoHint label={words.input} text={words.inputFormat} />
      </div>
      {#each block.inputs as key (key)}
        <div class="flex items-center justify-between gap-2">
          <code class="text-xs wrap-anywhere">{`{{ block.${key} }}`}</code>
          <Button variant="ghost" size="icon" class="shrink-0 pointer-coarse:size-11" aria-label={fmt(words.remove, { key })} onclick={() => { forget = key; removing = true; }}>
            <XIcon class="size-4" aria-hidden="true" />
          </Button>
        </div>
      {/each}
      <div class="flex items-center gap-2">
        <Input class="tap-target min-w-0" id="workflow-block-input" bind:value={input} placeholder={words.key} />
        <Button class="pointer-coarse:h-11" variant="outline" disabled={!canAdd(input, block.inputs)} onclick={addInput} data-testid="workflow-block-input-add">{words.add}</Button>
      </div>
      {#if input && !canAdd(input, block.inputs)}<p class="text-status-danger text-xs">{words.badName}</p>{/if}
    </div>
    {#if ports.length}
      <div class="grid grid-cols-1 gap-2 border-t pt-4">
        <div class="flex items-center gap-1">
          <h3 class="text-ui font-medium">{words.results}</h3>
          <InfoHint label={words.results} text={words.resultFormat} />
        </div>
        {#each ports as { node, when }, index (node.id + "." + when)}
          {@const value = block.exits.find((exit) => exit.from === node.id && exit.when === when)?.result ?? ""}
          <Label for={`block-port-${index}`} class="text-xs wrap-anywhere">{node.name || `${nodeTitle(node, copy)} (${node.id})`} · {edgeConditionLabel(node, when, copy, i18n.locale, block)}</Label>
          <Input class="tap-target" id={`block-port-${index}`} {value} placeholder={words.noResult} data-testid="workflow-block-result"
            oninput={(event) => onChange(withResult(block, node.id, when, event.currentTarget.value))} />
        {/each}
      </div>
    {/if}
    <div class="grid grid-cols-1 gap-2 border-t pt-4">
      <Label for="workflow-block-output">{words.output}</Label>
      {#each Object.entries(block.outputs ?? {}) as [key, value], index (key)}
        <Label for={`block-output-${index}`} class="text-xs wrap-anywhere">{key}</Label>
        <div class="flex items-center gap-2">
          <Input class="tap-target min-w-0" id={`block-output-${index}`} {value} placeholder={`nodes.${block.entry || "step"}.output.value`}
            oninput={(event) => setOutput(key, event.currentTarget.value)} />
          <Button variant="ghost" size="icon" class="shrink-0 pointer-coarse:size-11" aria-label={fmt(words.remove, { key })} onclick={() => setOutput(key)}>
            <XIcon class="size-4" aria-hidden="true" />
          </Button>
        </div>
      {/each}
      <div class="flex items-center gap-2">
        <Input class="tap-target min-w-0" id="workflow-block-output" bind:value={output} placeholder={words.key} />
        <Button class="pointer-coarse:h-11" variant="outline" disabled={!canAdd(output, Object.keys(block.outputs ?? {}))} onclick={() => { setOutput(output, ""); output = ""; }}>{words.add}</Button>
      </div>
      {#if output && !canAdd(output, Object.keys(block.outputs ?? {}))}<p class="text-status-danger text-xs">{words.badName}</p>{/if}
    </div>
  </div>
  <footer class="grid shrink-0 gap-1.5 border-t px-4 py-3 pointer-coarse:py-2">
    {#if calls.length}<p class="text-muted-foreground text-xs">{fmt(words.used, { count: calls.length })}</p>{/if}
    <div class="flex flex-wrap items-center justify-between gap-2">
      <Button variant="ghost" class="text-status-danger hover:text-status-danger -ml-2.5 pointer-coarse:h-11" disabled={calls.length > 0}
        onclick={() => { forget = ""; removing = true; }} data-testid="workflow-block-delete">
        <TrashIcon class="size-4" aria-hidden="true" />{words.delete}
      </Button>
      <Button class="pointer-coarse:h-11" onclick={onClose} data-testid="workflow-block-done">{words.back}</Button>
    </div>
  </footer>
</aside>
<ConfirmDialog bind:open={removing} title={forget ? fmt(words.remove, { key: forget }) : words.delete}
  warning={forget ? words.removeInput : words.removeBlock} confirmLabel={words.confirm} onConfirm={remove} testId="workflow-block-confirm" />
