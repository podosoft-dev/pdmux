<script lang="ts">
  /**
   * The saved layouts: one button in the terminal tool row that names the layout on screen and
   * opens a menu to switch, save the screen as a new layout, rename, make default and delete.
   *
   * Each saved layout is a live arrangement (like a workspace): an edit on screen saves into the
   * one shown. Which one a screen shows is the device's own choice (`ShellState.activeName`).
   *
   * The menu closes before the name panel or the delete confirm opens, so no popup ever opens
   * on top of another (design contract §6).
   */
  import CheckIcon from "@lucide/svelte/icons/check";
  import ChevronDownIcon from "@lucide/svelte/icons/chevron-down";
  import LayoutTemplateIcon from "@lucide/svelte/icons/layout-template";
  import PencilIcon from "@lucide/svelte/icons/pencil";
  import SaveIcon from "@lucide/svelte/icons/save";
  import StarIcon from "@lucide/svelte/icons/star";
  import Trash2Icon from "@lucide/svelte/icons/trash-2";
  import { ApiError } from "@podosoft/podokit-api-client";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import EditPanel from "#lib/popups/edit-panel.svelte";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import ConfirmDialog from "./confirm-dialog.svelte";
  import { LAYOUT_LABEL_MAX, LAYOUT_PRESETS_MAX, type LayoutPreset } from "../layout-store.js";

  let {
    presets,
    active,
    onSwitch,
    onCreate,
    onRename,
    onMakeDefault,
    onDelete,
  }: {
    presets: readonly LayoutPreset[];
    /** The row name of the layout on screen. */
    active: string;
    onSwitch: (name: string) => Promise<void>;
    onCreate: (label: string) => Promise<void>;
    onRename: (name: string, label: string) => Promise<void>;
    onMakeDefault: (name: string) => Promise<void>;
    onDelete: (name: string) => Promise<void>;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.dash.layouts);
  const labelOf = (preset: LayoutPreset | undefined): string => preset?.label ?? copy.defaultName;
  const current = $derived(presets.find((preset) => preset.name === active));
  const currentLabel = $derived(labelOf(current));
  const full = $derived(presets.length >= LAYOUT_PRESETS_MAX);
  const isDefault = $derived(current?.isDefault ?? true);

  let panel = $state<"create" | "rename" | null>(null);
  let panelOpen = $state(false);
  let name = $state("");
  let busy = $state(false);
  let error = $state("");
  let confirmOpen = $state(false);
  const trimmed = $derived(name.trim());
  const valid = $derived(trimmed.length > 0 && Array.from(trimmed).length <= LAYOUT_LABEL_MAX);

  function openPanel(kind: "create" | "rename"): void {
    panel = kind;
    name = kind === "rename" ? (current?.label ?? "") : "";
    error = "";
    panelOpen = true;
  }

  function failure(cause: unknown): string {
    const code = cause instanceof ApiError ? cause.code : "";
    if (code === "LAYOUT_LABEL_TAKEN") return copy.nameTaken;
    if (code === "LAYOUT_LABEL_INVALID") return fmt(copy.nameInvalid, { max: LAYOUT_LABEL_MAX });
    if (code === "LAYOUT_LIMIT_REACHED") return fmt(copy.limit, { max: LAYOUT_PRESETS_MAX });
    return copy.failed;
  }

  async function submit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (!valid || busy) return;
    busy = true;
    error = "";
    try {
      if (panel === "rename") await onRename(active, trimmed);
      else await onCreate(trimmed);
      panelOpen = false;
    } catch (cause: unknown) {
      error = failure(cause);
    } finally {
      busy = false;
    }
  }
</script>

<DropdownMenu.Root>
  <DropdownMenu.Trigger>
    {#snippet child({ props })}
      <Button
        {...props}
        variant="ghost"
        size="sm"
        class="h-8 max-w-48 min-w-0 shrink gap-1.5 px-2"
        aria-label={fmt(copy.button, { name: currentLabel })}
        title={currentLabel}
        data-testid="layout-menu"
        data-pdmux-layout={active}
      >
        <LayoutTemplateIcon class="size-4 shrink-0" />
        <span class="hidden min-w-0 truncate @min-[46rem]/toolbar:inline" aria-hidden="true" data-testid="layout-menu-name">{currentLabel}</span>
        <ChevronDownIcon class="text-muted-foreground hidden size-3.5 shrink-0 @min-[46rem]/toolbar:block" aria-hidden="true" />
      </Button>
    {/snippet}
  </DropdownMenu.Trigger>
  <DropdownMenu.Content align="start" class="w-72" data-testid="layout-menu-content">
    <DropdownMenu.Label class="text-muted-foreground text-xs font-normal">{copy.title}</DropdownMenu.Label>
    {#each presets as preset (preset.name)}
      <DropdownMenu.Item
        class="pointer-coarse:min-h-11"
        onSelect={() => void onSwitch(preset.name)}
        data-testid="layout-menu-item"
        data-pdmux-layout={preset.name}
        aria-current={preset.name === active ? "true" : undefined}
      >
        <CheckIcon class={preset.name === active ? "" : "invisible"} aria-hidden="true" />
        <span class="min-w-0 flex-1 truncate" title={labelOf(preset)}>{labelOf(preset)}</span>
        {#if preset.isDefault && preset.label !== null}<span class="text-muted-foreground text-2xs shrink-0">{copy.defaultBadge}</span>{/if}
      </DropdownMenu.Item>
    {/each}
    <DropdownMenu.Separator />
    <DropdownMenu.Item class="pointer-coarse:min-h-11" disabled={full} onSelect={() => openPanel("create")} data-testid="layout-menu-save-as">
      <SaveIcon aria-hidden="true" />{copy.saveAs}
    </DropdownMenu.Item>
    {#if full}
      <p class="text-muted-foreground px-2 pb-1.5 text-xs" data-testid="layout-menu-limit">{fmt(copy.limit, { max: LAYOUT_PRESETS_MAX })}</p>
    {/if}
    <DropdownMenu.Item class="pointer-coarse:min-h-11" disabled={!current} onSelect={() => openPanel("rename")} data-testid="layout-menu-rename">
      <PencilIcon aria-hidden="true" />{copy.rename}
    </DropdownMenu.Item>
    <DropdownMenu.Item class="pointer-coarse:min-h-11" disabled={isDefault} onSelect={() => void onMakeDefault(active)} data-testid="layout-menu-default" title={copy.makeDefaultHint}>
      <StarIcon aria-hidden="true" />{copy.makeDefault}
    </DropdownMenu.Item>
    <DropdownMenu.Separator />
    <DropdownMenu.Item variant="destructive" class="pointer-coarse:min-h-11" disabled={isDefault} onSelect={() => (confirmOpen = true)} data-testid="layout-menu-delete">
      <Trash2Icon aria-hidden="true" />{copy.delete}
    </DropdownMenu.Item>
    {#if isDefault}
      <p class="text-muted-foreground px-2 pb-1.5 text-xs" data-testid="layout-menu-default-note">{copy.deleteDefault}</p>
    {/if}
  </DropdownMenu.Content>
</DropdownMenu.Root>

<EditPanel
  bind:open={panelOpen}
  title={panel === "rename" ? copy.renameTitle : copy.createTitle}
  testId="layout-name-panel"
  {busy}
  primary={{ label: copy.save, form: "layout-name-form", disabled: !valid, testId: "layout-name-save" }}
>
  <form id="layout-name-form" onsubmit={submit} class="space-y-2" aria-busy={busy}>
    {#if panel === "create"}<p class="text-muted-foreground text-sm">{copy.createHint}</p>{/if}
    <Label for="layout-name">{copy.name}</Label>
    <Input
      id="layout-name"
      bind:value={name}
      maxlength={LAYOUT_LABEL_MAX}
      disabled={busy}
      autocomplete="off"
      aria-describedby="layout-name-hint"
      data-testid="layout-name-input"
    />
    <p id="layout-name-hint" class="text-muted-foreground text-xs">{fmt(copy.nameHint, { max: LAYOUT_LABEL_MAX })}</p>
    {#if error}<p role="alert" class="text-status-danger text-sm" data-testid="layout-name-error">{error}</p>{/if}
  </form>
</EditPanel>

<ConfirmDialog
  bind:open={confirmOpen}
  title={copy.deleteTitle}
  warning={fmt(copy.deleteWarning, { name: currentLabel })}
  confirmLabel={copy.delete}
  testId="layout-delete-confirm"
  onConfirm={() => onDelete(active)}
/>
