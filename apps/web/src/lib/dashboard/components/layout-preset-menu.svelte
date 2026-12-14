<script lang="ts">
  /**
   * The saved layouts: one button in the terminal tool row that names the layout on screen and
   * opens a menu to switch, save the screen as a new layout, rename and delete.
   *
   * Each saved layout is a live arrangement (like a workspace): an edit on screen saves into the
   * one shown. Which one a screen shows is the device's own choice (`ShellState.activeName`);
   * until it chooses, it shows the built-in layout, which cannot be renamed or deleted, so the
   * menu does not offer either while it is on screen (it says why instead).
   *
   * The menu closes before the name panel or the delete confirm opens, so no popup ever opens
   * on top of another (design contract §6).
   */
  import CheckIcon from "@lucide/svelte/icons/check";
  import ChevronDownIcon from "@lucide/svelte/icons/chevron-down";
  import LayoutTemplateIcon from "@lucide/svelte/icons/layout-template";
  import PencilIcon from "@lucide/svelte/icons/pencil";
  import SaveIcon from "@lucide/svelte/icons/save";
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
    onDelete,
  }: {
    presets: readonly LayoutPreset[];
    /** The row name of the layout on screen. */
    active: string;
    onSwitch: (name: string) => Promise<void>;
    onCreate: (label: string) => Promise<void>;
    onRename: (name: string, label: string) => Promise<void>;
    onDelete: (name: string) => Promise<void>;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.dash.layouts);
  const labelOf = (preset: LayoutPreset | undefined): string => preset?.label ?? copy.defaultName;
  const current = $derived(presets.find((preset) => preset.name === active));
  const currentLabel = $derived(labelOf(current));
  const full = $derived(presets.length >= LAYOUT_PRESETS_MAX);
  const builtIn = $derived(current?.builtIn ?? true);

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
    if (code === "TEXT_NOT_STORABLE") return copy.nameNotStorable;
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
        class="size-8 max-w-48 min-w-0 shrink-0 gap-1.5 px-0 pointer-coarse:h-11 pointer-coarse:min-w-11 @min-[46rem]/toolbar:w-auto @min-[46rem]/toolbar:px-2 has-[[data-folded]]:w-8 has-[[data-folded]]:px-0"
        aria-label={fmt(copy.button, { name: currentLabel })}
        title={currentLabel}
        data-testid="layout-menu"
        data-pdmux-layout={active}
      >
        <LayoutTemplateIcon class="size-4 shrink-0" />
        <!-- The name and its chevron are one word: whole, or folded to the icon by the toolbar's measure
             (`terminal-toolbar.svelte`), never truncated. The button's name keeps the layout's name. -->
        <span class="hidden items-center gap-1.5 whitespace-nowrap data-folded:hidden @min-[46rem]/toolbar:inline-flex" aria-hidden="true" data-pdmux-toolbar-word="layout" data-pdmux-toolbar-fold="layout">
          <span class="max-w-40 truncate" data-testid="layout-menu-name">{currentLabel}</span>
          <ChevronDownIcon class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
        </span>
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
      </DropdownMenu.Item>
    {/each}
    <DropdownMenu.Separator />
    <DropdownMenu.Item class="pointer-coarse:min-h-11" disabled={full} onSelect={() => openPanel("create")} data-testid="layout-menu-save-as">
      <SaveIcon aria-hidden="true" />{copy.saveAs}
    </DropdownMenu.Item>
    {#if full}
      <p class="text-muted-foreground px-2 pb-1.5 text-xs" data-testid="layout-menu-limit">{fmt(copy.limit, { max: LAYOUT_PRESETS_MAX })}</p>
    {/if}
    {#if builtIn}
      <p class="text-muted-foreground px-2 pb-1.5 text-xs" data-testid="layout-menu-built-in-note">{copy.builtInNote}</p>
    {:else}
      <DropdownMenu.Item class="pointer-coarse:min-h-11" onSelect={() => openPanel("rename")} data-testid="layout-menu-rename">
        <PencilIcon aria-hidden="true" />{copy.rename}
      </DropdownMenu.Item>
      <DropdownMenu.Separator />
      <DropdownMenu.Item variant="destructive" class="pointer-coarse:min-h-11" onSelect={() => (confirmOpen = true)} data-testid="layout-menu-delete">
        <Trash2Icon aria-hidden="true" />{copy.delete}
      </DropdownMenu.Item>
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
