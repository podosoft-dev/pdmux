<script lang="ts">
  /**
   * Importing an exported document. The text goes to `POST /workflows/import` as it is:
   * the server checks every field with `parseWorkflow`, and an unknown field is refused
   * rather than dropped, so this never "cleans up" what it was given.
   */
  import UploadIcon from "@lucide/svelte/icons/upload";
  import PopupIcon from "#lib/components/popup-icon.svelte";
  import { goto } from "$app/navigation";
  import { toast } from "svelte-sonner";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Dialog from "#lib/components/ui/dialog/index.js";
  import DialogClose from "#lib/popups/dialog-close.svelte";
  import { Label } from "#lib/components/ui/label/index.js";
  import { Textarea } from "#lib/components/ui/textarea/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { workflowsApi } from "../api";
  import { refusedLines, workflowErrorWords } from "../wording";
  import ProblemList from "./problem-list.svelte";

  let { open = $bindable(false) }: { open?: boolean } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  let text = $state("");
  let problem = $state("");
  let problemDetail = $state("");
  /** What is wrong with the document the server refused, step by step. */
  let problems = $state<string[]>([]);
  let busy = $state(false);
  let fileInput = $state<HTMLInputElement | null>(null);

  $effect(() => {
    if (!open) {
      text = "";
      problem = "";
      problemDetail = "";
      problems = [];
    }
  });

  async function readFile(event: Event & { currentTarget: HTMLInputElement }): Promise<void> {
    const file = event.currentTarget.files?.[0];
    if (file) text = await file.text();
  }

  async function submit(): Promise<void> {
    if (busy) return;
    let document: unknown;
    problems = [];
    try {
      document = JSON.parse(text);
    } catch {
      problem = copy.importDialog.invalidJson;
      problemDetail = "";
      return;
    }
    busy = true;
    problem = "";
    problemDetail = "";
    try {
      const created = await workflowsApi.importDocument(document);
      toast.success(fmt(copy.created, { name: created.name }));
      open = false;
      await goto(`/workflows/${created.id}`);
    } catch (cause) {
      const words = workflowErrorWords(cause, copy, "", document);
      problems = refusedLines(cause, copy, document);
      // The general sentence points at places marked in the editor; here the list is the place.
      problem = problems.length > 0 ? copy.importDialog.problems : words.text;
      problemDetail = words.detail ?? "";
    } finally {
      busy = false;
    }
  }
</script>

<Dialog.Root bind:open>
  <Dialog.Content showCloseButton={false} class="max-h-[90dvh] overflow-y-auto" data-testid="workflow-import">
    <Dialog.Header class="min-w-0">
      <Dialog.Title class="flex items-center gap-2"><PopupIcon icon={UploadIcon} />{copy.importDialog.title}</Dialog.Title>
      <!-- The label of the box and the button say it to who sees them. -->
      <Dialog.Description class="sr-only">{copy.importDialog.description}</Dialog.Description>
    </Dialog.Header>
    <div class="grid gap-2">
      <Label for="workflow-import-text">{copy.importDialog.label}</Label>
      <Textarea id="workflow-import-text" rows={10} class="max-h-[40dvh] font-mono text-xs" bind:value={text} data-testid="workflow-import-text" />
      <input bind:this={fileInput} type="file" accept="application/json,.json" class="hidden" onchange={readFile} />
      <Button variant="outline" size="sm" class="tap-target w-fit" onclick={() => fileInput?.click()}>{copy.importDialog.file}</Button>
      <p class="text-muted-foreground text-xs" data-testid="workflow-import-saved-off">{copy.importDialog.savedOff}</p>
      {#if problem}<p class="text-status-danger text-sm" data-testid="workflow-import-problem">{problem}</p>{/if}
      <ProblemList {problems} testid="workflow-import-problems" />
      {#if problem && problemDetail}<p class="text-muted-foreground font-mono text-xs break-all" data-testid="workflow-import-problem-detail">{problemDetail}</p>{/if}
    </div>
    <Dialog.Footer>
      <Button variant="outline" class="tap-target" onclick={() => (open = false)}>{i18n.t.dash.form.cancel}</Button>
      <Button class="tap-target" disabled={busy || text.trim() === ""} onclick={submit} data-testid="workflow-import-submit">{copy.importDialog.submit}</Button>
    </Dialog.Footer>
    <DialogClose />
  </Dialog.Content>
</Dialog.Root>
