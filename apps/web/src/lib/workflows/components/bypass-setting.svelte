<script lang="ts">
  /**
   * The "Allow bypass" switch. Its help is short and always on screen; the rest (the two questions
   * the start step answers, the folders it waits on, what the CLI keeps, the advice) is behind a
   * disclosure. On a phone the whole paragraph took 20 lines under one switch.
   */
  import ChevronDownIcon from "@lucide/svelte/icons/chevron-down";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Collapsible from "#lib/components/ui/collapsible/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import { Switch } from "#lib/components/ui/switch/index.js";
  import { getI18n } from "#lib/i18n/index.js";

  let {
    checked,
    disabled,
    canManage,
    onCheckedChange,
    open = $bindable(false),
  }: {
    checked: boolean;
    disabled: boolean;
    /** Only a pdmux administrator turns it on. Anyone who may edit turns it off: while it is on they can save nothing else. */
    canManage: boolean;
    onCheckedChange: (checked: boolean) => void;
    open?: boolean;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows.settings);
</script>

<div class="grid gap-2 rounded-md border p-3" data-testid="workflow-settings-bypass-card">
  <div class="flex items-center justify-between gap-4">
    <div class="grid gap-0.5">
      <Label for="workflow-allow-bypass">{copy.allowBypass}</Label>
      <p class="text-muted-foreground text-xs" data-testid="workflow-settings-bypass-help">{copy.allowBypassHelp}</p>
      <p class="text-xs {canManage ? 'text-muted-foreground' : ''}" id="workflow-allow-bypass-admin" data-testid="workflow-settings-bypass-admin">{copy.allowBypassAdmin}</p>
    </div>
    <Switch id="workflow-allow-bypass" class="tap-area" {checked} disabled={disabled || (!canManage && !checked)} aria-describedby="workflow-allow-bypass-admin" {onCheckedChange} data-testid="workflow-settings-bypass" />
  </div>
  <Collapsible.Root bind:open>
    <Collapsible.Trigger>
      {#snippet child({ props })}
        <Button {...props} variant="ghost" size="sm" class="gap-1 px-0 pointer-coarse:h-11" data-testid="workflow-settings-bypass-details">
          <ChevronDownIcon class="size-4 {open ? 'rotate-180' : ''}" aria-hidden="true" />
          {copy.allowBypassDetails}
        </Button>
      {/snippet}
    </Collapsible.Trigger>
    <Collapsible.Content class="text-muted-foreground grid gap-2 pt-1 text-xs" data-testid="workflow-settings-bypass-details-body">
      <p>{copy.allowBypassAnswers}</p>
      <p>{copy.allowBypassWaits}</p>
      <p>{copy.allowBypassKeeps}</p>
      <p>{copy.allowBypassParent}</p>
      <p>{copy.allowBypassAsking}</p>
    </Collapsible.Content>
  </Collapsible.Root>
</div>
