<script lang="ts">
  /**
   * "Add host" → "Create a VM": a new machine from a provider's template, which becomes the host.
   *
   * Nothing to paste afterwards. The server hands the machine its registration code through the
   * machine's firmware and the template enrolls on first boot, so the new host appears on every
   * screen as "creating" at once and turns into a normal host when its agent connects.
   *
   * ⚠ ONE KEY PER OPENING OF THE DIALOG. A double click, or a retry after a dropped response, sends
   * the same key, and the server answers with the machine the first request made.
   */
  import { onMount } from "svelte";
  import { toast } from "svelte-sonner";
  import { ApiError } from "@podosoft/podokit-api-client";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Dialog from "#lib/components/ui/dialog/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import SelectName from "#lib/components/select-name.svelte";
  import { causeMessage } from "#lib/dashboard/wording.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import type { HostIconInput } from "#lib/dashboard/types.js";
  import HostIconPicker from "#lib/hosts/host-icon-picker.svelte";
  import { iconChange } from "#lib/hosts/host-icon.js";
  import { vmApi } from "./api";
  import { readTags } from "./create-tags";
  import TagGrantNote from "#lib/host-credentials/tag-grant-note.svelte";
  import { credentialFailure } from "#lib/host-credentials/words.js";
  import { useVmPower } from "./power-controller.svelte";
  import { TEMPLATE_TAG, type CreatedVm, type VmCatalog, type VmProviderView } from "./types";

  let {
    providers,
    onCreated,
    onCancel,
    formId,
    ready = $bindable(false),
  }: {
    providers: VmProviderView[];
    onCreated: (created: CreatedVm) => Promise<void> | void;
    onCancel: () => void;
    /**
     * Set by a container that draws the buttons itself (the hosts edit panel's footer submits
     * this form by id): the form then has no buttons of its own. One place for buttons.
     */
    formId?: string;
    /** Whether the form can be submitted now — for the container's own button. */
    ready?: boolean;
  } = $props();

  const i18n = getI18n();
  const power = useVmPower();
  const idempotencyKey = crypto.randomUUID();

  let icon = $state<HostIconInput>({});
  let readingIcon = $state(false);
  let label = $state("");
  let providerId = $state("");
  let catalog = $state<VmCatalog | null>(null);
  /** `node/vmid`, or `DEFAULT` for the provider's default. */
  const DEFAULT = "default";
  let template = $state(DEFAULT);
  let cores = $state("");
  let memoryGb = $state("");
  let diskGb = $state("");
  let tagText = $state("");
  const tags = $derived(readTags(tagText));
  let checkingTags = $state(false);
  /** Why the server refused these tags, until they are changed. */
  let tagsRefused = $state<string | null>(null);
  let saving = $state(false);
  $effect(() => {
    ready = canSave && !saving;
  });

  const provider = $derived(providers.find((entry) => entry.id === providerId) ?? null);
  const templates = $derived(catalog?.templates ?? []);
  /** The template the server takes when none is chosen: the provider's, or the one tagged pdmux-template. */
  const tagged = $derived(templates.filter((entry) => entry.tags.includes(TEMPLATE_TAG)));
  const fallback = $derived(provider?.defaults.template ?? (tagged.length === 1 ? tagged[0]?.ref ?? null : null));
  const fallbackName = $derived.by(() => {
    if (!fallback) return "";
    const name = templates.find((entry) => entry.ref.node === fallback.node && entry.ref.vmid === fallback.vmid)?.name ?? `${fallback.node}/${fallback.vmid}`;
    return provider?.defaults.template ? fmt(i18n.t.vm.create.templateDefault, { name }) : fmt(i18n.t.vm.create.templateTagged, { name });
  });
  const templateLabel = $derived(
    template !== DEFAULT
      ? (templates.find((entry) => `${entry.ref.node}/${entry.ref.vmid}` === template)?.name ?? template)
      : fallback ? fallbackName : i18n.t.vm.create.template,
  );

  onMount(() => {
    if (providers[0]) void choose(providers[0].id);
  });

  async function choose(id: string): Promise<void> {
    providerId = id;
    template = DEFAULT;
    catalog = null;
    const chosen = providers.find((entry) => entry.id === id);
    cores = chosen ? String(chosen.defaults.cores) : "";
    memoryGb = chosen ? String(Math.round((chosen.defaults.memoryMb / 1024) * 10) / 10) : "";
    diskGb = chosen?.defaults.diskGb ? String(chosen.defaults.diskGb) : "";
    try {
      catalog = await vmApi.catalog(id);
    } catch (error) {
      toast.error(describe(error));
    }
  }

  function describe(error: unknown): string {
    return error instanceof ApiError && error.code.startsWith("VM_") && power ? power.describe(error) : causeMessage(error, i18n.t);
  }

  const canSave = $derived(
    label.trim() !== "" && provider !== null && (template !== DEFAULT || fallback !== null)
      && /^\d+$/.test(cores) && Number(cores) >= 1 && Number(memoryGb) >= 0.5
      && (diskGb.trim() === "" || (/^\d+$/.test(diskGb.trim()) && Number(diskGb) >= 8))
      && tags.problem === null && !checkingTags && !readingIcon,
  );

  async function submit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (!canSave || !provider || saving) return;
    saving = true;
    const [node, vmid] = template !== DEFAULT ? template.split("/") : [null, null];
    try {
      const created = await vmApi.create({
        providerId: provider.id,
        label: label.trim(),
        templateNode: node ?? null,
        templateVmid: vmid ? Number(vmid) : null,
        cores: Number(cores),
        memoryMb: Math.round(Number(memoryGb) * 1024),
        diskGb: diskGb.trim() ? Number(diskGb) : null,
        tags: tags.tags,
        ...iconChange(icon),
        idempotencyKey,
      });
      toast.success(fmt(i18n.t.vm.create.accepted, { name: created.vm.name }));
      await onCreated(created);
    } catch (error) {
      const refused = error instanceof ApiError && (error.code === "TAG_GRANTS_CREDENTIALS" || error.code === "CREDENTIAL_LIMIT");
      if (refused) tagsRefused = credentialFailure(error, i18n.t);
      else toast.error(describe(error));
    } finally {
      saving = false;
    }
  }
</script>

<form id={formId} onsubmit={submit} class="flex flex-col gap-3" data-testid="vm-create">
  <p class="text-muted-foreground text-sm">{i18n.t.vm.create.hint}</p>
  <div class="flex flex-col gap-1.5">
    <Label for="vm-create-label">{i18n.t.dash.hosts.label}</Label>
    <Input id="vm-create-label" bind:value={label} required data-testid="vm-create-label" />
  </div>
  {#if providers.length > 1}
    <div class="flex flex-col gap-1.5">
      <Label for="vm-create-provider">{i18n.t.vm.create.provider}</Label>
      <Select.Root type="single" value={providerId} onValueChange={(value: string) => void choose(value)}>
        <Select.Trigger id="vm-create-provider" data-testid="vm-create-provider" class="min-w-0 max-w-full" title={provider?.name ?? ""}><SelectName text={provider?.name ?? ""} /></Select.Trigger>
        <Select.Content class="max-w-[min(24rem,var(--bits-select-content-available-width))]">
          {#each providers as entry (entry.id)}
            <Select.Item value={entry.id}><SelectName text={entry.name} wrap /></Select.Item>
          {/each}
        </Select.Content>
      </Select.Root>
    </div>
  {/if}
  <div class="flex flex-col gap-1.5">
    <Label for="vm-create-template">{i18n.t.vm.create.template}</Label>
    {#if fallback || templates.length > 0}
      <Select.Root type="single" bind:value={template}>
        <Select.Trigger id="vm-create-template" class="min-w-0 max-w-full" title={templateLabel} data-testid="vm-create-template"><SelectName text={templateLabel} /></Select.Trigger>
        <Select.Content class="max-w-[min(24rem,var(--bits-select-content-available-width))]">
          {#if fallback}
            <Select.Item value={DEFAULT}>{fallbackName}</Select.Item>
          {/if}
          {#each templates as entry (`${entry.ref.node}/${entry.ref.vmid}`)}
            <Select.Item value={`${entry.ref.node}/${entry.ref.vmid}`}><SelectName text={`${entry.name} · ${entry.ref.node}/${entry.ref.vmid}`} wrap /></Select.Item>
          {/each}
        </Select.Content>
      </Select.Root>
    {:else if catalog}
      <p class="text-status-danger text-sm" data-testid="vm-create-no-template">{i18n.t.vm.create.noTemplate}</p>
    {/if}
  </div>
  <div class="grid grid-cols-3 gap-3">
    <div class="flex flex-col gap-1.5">
      <Label for="vm-create-cores">{i18n.t.vm.create.cores}</Label>
      <Input id="vm-create-cores" inputmode="numeric" bind:value={cores} data-testid="vm-create-cores" />
    </div>
    <div class="flex flex-col gap-1.5">
      <Label for="vm-create-memory">{i18n.t.vm.create.memory}</Label>
      <Input id="vm-create-memory" inputmode="decimal" bind:value={memoryGb} data-testid="vm-create-memory" />
    </div>
    <div class="flex flex-col gap-1.5">
      <Label for="vm-create-disk">{i18n.t.vm.create.disk}</Label>
      <Input id="vm-create-disk" inputmode="numeric" bind:value={diskGb} data-testid="vm-create-disk" />
    </div>
  </div>
  <div class="flex flex-col gap-1.5">
    <Label for="vm-create-tags">{i18n.t.dash.hosts.tags}</Label>
    <Input
      id="vm-create-tags"
      class="tap-target"
      bind:value={tagText}
      oninput={() => (tagsRefused = null)}
      aria-invalid={tags.problem ? "true" : undefined}
      aria-describedby={tags.problem ? "vm-create-tags-format vm-create-tags-problem" : "vm-create-tags-format"}
      data-testid="vm-create-tags"
    />
    <p id="vm-create-tags-format" class="text-muted-foreground text-xs">{i18n.t.vm.create.tagsFormat}</p>
    {#if tags.problem}
      <p id="vm-create-tags-problem" class="text-status-danger text-xs break-words" data-testid="vm-create-tags-problem">{fmt(i18n.t.vm.create.tagsProblem[tags.problem.kind], { tag: tags.problem.tag })}</p>
    {:else}
      <TagGrantNote hostId={null} before={[]} after={tags.tags} refused={tagsRefused} bind:checking={checkingTags} />
    {/if}
  </div>
  <HostIconPicker bind:value={icon} bind:busy={readingIcon} disabled={saving} />
  {#if !formId}
    <Dialog.Footer>
      <Button type="button" variant="outline" onclick={onCancel}>{i18n.t.dash.form.cancel}</Button>
      <Button type="submit" disabled={!canSave || saving} data-testid="vm-create-submit">{i18n.t.vm.create.submit}</Button>
    </Dialog.Footer>
  {/if}
</form>
