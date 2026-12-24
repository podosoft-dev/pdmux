<script lang="ts">
  import { onDestroy, tick } from "svelte";
  import { HOST_ICON_KEYS, hostIconKey, iconLabel } from "@pdmux/core";
  import { IdentityIcon } from "@pdmux/ui";
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";
  import ImagesIcon from "@lucide/svelte/icons/images";
  import UploadIcon from "@lucide/svelte/icons/upload";
  import { Button } from "#lib/components/ui/button/index.js";
  import { hostsApi } from "#lib/dashboard/api.js";
  import type { HostIconInput, HostView } from "#lib/dashboard/types.js";
  import { getI18n } from "#lib/i18n/index.js";
  import { readHostPicture } from "./host-icon";

  let { host, value = $bindable({}), busy = $bindable(false), disabled = false }: {
    host?: HostView | null;
    value: HostIconInput;
    busy: boolean;
    disabled?: boolean;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.hostIcons);
  let expanded = $state(false);
  let file = $state<HTMLInputElement>();
  let picker = $state<HTMLFieldSetElement>();
  let error = $state<"format" | "size" | "dimensions" | "decode">();
  let alive = true;
  const mode = $derived(value.iconMode ?? host?.iconMode ?? "auto");
  const key = $derived(hostIconKey({ os: host?.os, distributionId: host?.distributionId, iconMode: mode, iconKey: value.iconKey ?? host?.iconKey }));
  const src = $derived(mode !== "upload" ? null : value.iconImage ?? (host?.iconImageId ? hostsApi.iconUrl(host.id, host.iconImageId) : null));
  const name = (id: string): string => (copy.devices as Record<string, string>)[id] ?? iconLabel(id);

  onDestroy(() => {
    alive = false;
    busy = false;
  });

  // This field comes last. Reveal the choices above the fixed footer, including on a phone.
  async function toggle(): Promise<void> {
    expanded = !expanded;
    if (expanded) {
      await tick();
      picker?.scrollIntoView({ block: "nearest" });
    }
  }

  function choose(next: HostIconInput): void {
    error = undefined;
    expanded = false;
    value = next;
  }

  async function read(input: HTMLInputElement): Promise<void> {
    const image = input.files?.[0];
    input.value = "";
    if (!image || busy || disabled) return;
    busy = true;
    error = undefined;
    const result = await readHostPicture(image);
    if (!alive) return;
    busy = false;
    if ("error" in result) error = result.error;
    else choose({ iconMode: "upload", iconImage: result.image });
  }
</script>

<fieldset bind:this={picker} class="grid min-w-0 gap-2" disabled={disabled || busy} data-testid="host-icon-picker">
  <legend class="mb-1.5 text-sm font-medium"><span class="inline-flex items-center gap-1">{copy.title}<InfoHint label={copy.upload} text={copy.hint} descriptionId="host-icon-help" /></span></legend>
  <div class="flex min-w-0 items-center justify-between gap-2">
    <div class="flex min-w-0 items-center gap-2" data-testid="host-icon-preview" aria-live="polite">
      <span class="bg-surface-recess grid size-10 shrink-0 place-items-center rounded-lg border">
        <IdentityIcon icon={key} {src} class="size-7" label={copy.preview} />
      </span>
      <span class="text-ui wrap-anywhere">{busy ? copy.reading : mode === "upload" ? copy.picture : name(key)}</span>
    </div>
    <Button type="button" variant={mode === "auto" ? "secondary" : "outline"} size="sm"
      class="tap-target shrink-0" aria-pressed={mode === "auto"} data-testid="host-icon-auto" onclick={() => choose({ iconMode: "auto" })}>
      {copy.auto}
    </Button>
  </div>
  <div class="flex flex-wrap gap-2">
    <Button type="button" variant="outline" size="sm" class="tap-target flex-1" aria-expanded={expanded}
      data-testid="host-icon-choose" onclick={toggle}>
      <ImagesIcon aria-hidden="true" />{copy.preset}
    </Button>
    <Button type="button" variant="outline" size="sm" class="tap-target flex-1" data-testid="host-icon-upload" onclick={() => file?.click()}>
      <UploadIcon aria-hidden="true" />{copy.upload}
    </Button>
    <input type="file" hidden bind:this={file} accept="image/png,image/jpeg,image/webp" aria-label={copy.upload}
      data-testid="host-icon-file" onchange={(event) => void read(event.currentTarget)} />
  </div>
  {#if expanded}
    <div class="grid grid-cols-[repeat(auto-fill,minmax(44px,1fr))] gap-1">
      {#each HOST_ICON_KEYS as id (id)}
        {@const selected = mode === "preset" && key === id}
        <Button type="button" variant={selected ? "secondary" : "ghost"} class="h-11 min-w-11 px-0"
          aria-pressed={selected} aria-label={name(id)} title={name(id)} data-testid={`host-icon-preset-${id}`}
          onclick={() => choose({ iconMode: "preset", iconKey: id })}>
          <IdentityIcon icon={id} label={name(id)} class="size-6" />
        </Button>
      {/each}
    </div>
  {/if}
  {#if error}<p role="alert" class="text-status-danger text-xs" data-testid="host-icon-error">{copy[error]}</p>{/if}
</fieldset>
