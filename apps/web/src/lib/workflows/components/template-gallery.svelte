<script lang="ts">
  /**
   * "New workflow": a card per template. Choosing one saves the definition at once and
   * opens it in the editor — there is no unsaved new workflow to lose.
   */
  import LayoutTemplateIcon from "@lucide/svelte/icons/layout-template";
  import PopupIcon from "#lib/components/popup-icon.svelte";
  import { goto } from "$app/navigation";
  import { toast } from "svelte-sonner";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Dialog from "#lib/components/ui/dialog/index.js";
  import DialogClose from "#lib/popups/dialog-close.svelte";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { workflowsApi } from "../api";
  import { WORKFLOW_TEMPLATE_IDS, workflowTemplate, type WorkflowTemplateId } from "../templates";
  import { workflowError } from "../wording";

  let { open = $bindable(false) }: { open?: boolean } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  let busy = $state<WorkflowTemplateId | null>(null);

  async function create(id: WorkflowTemplateId): Promise<void> {
    if (busy) return;
    busy = id;
    try {
      const created = await workflowsApi.create(workflowTemplate(id, copy.templates, i18n.locale));
      toast.success(fmt(copy.created, { name: created.name }));
      open = false;
      await goto(`/workflows/${created.id}`);
    } catch (cause) {
      toast.error(workflowError(cause, copy));
    } finally {
      busy = null;
    }
  }
</script>

<Dialog.Root bind:open>
  <Dialog.Content showCloseButton={false} class="max-h-[90dvh] overflow-y-auto sm:max-w-2xl" data-testid="workflow-gallery">
    <Dialog.Header>
      <Dialog.Title class="flex items-center gap-2"><PopupIcon icon={LayoutTemplateIcon} />{copy.gallery.title}</Dialog.Title>
      <Dialog.Description>{copy.gallery.description}</Dialog.Description>
    </Dialog.Header>
    <ul class="grid gap-3 sm:grid-cols-2">
      {#each WORKFLOW_TEMPLATE_IDS as id (id)}
        <li>
          <Button
            variant="outline"
            class="flex h-full w-full flex-col items-start gap-1 p-3 text-left whitespace-normal"
            disabled={busy !== null}
            data-testid="workflow-template"
            data-template={id}
            onclick={() => create(id)}
          >
            <span class="text-sm font-medium">{copy.templates[id].title}</span>
            <span class="text-muted-foreground text-xs font-normal">{copy.templates[id].description}</span>
          </Button>
        </li>
      {/each}
    </ul>
    <DialogClose />
  </Dialog.Content>
</Dialog.Root>
