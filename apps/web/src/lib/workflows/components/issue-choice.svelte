<script lang="ts">
  import { Label } from "#lib/components/ui/label/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import SelectName from "#lib/components/select-name.svelte";

  let { id, label, value, options, editable, onChange, placeholder = "", clearable = false }: {
    id: string;
    label?: string;
    value: string;
    options: { value: string; label: string }[];
    editable: boolean;
    onChange: (value: string) => void;
    placeholder?: string;
    clearable?: boolean;
  } = $props();
  const selected = $derived(options.find((item) => item.value === value)?.label ?? (value || placeholder));
</script>

<div class="grid min-w-0 gap-1">
  {#if label}<Label for={id}>{label}</Label>{/if}
  <Select.Root type="single" {value} disabled={!editable} onValueChange={onChange}>
    <Select.Trigger {id} class="tap-target w-full min-w-0"><SelectName text={selected} /></Select.Trigger>
    <Select.Content>
      {#if clearable}<Select.Item value="" class="tap-target">{placeholder}</Select.Item>{/if}
      {#each options as option (option.value)}
        <Select.Item value={option.value} label={option.label} class="tap-target [overflow-wrap:anywhere]">{option.label}</Select.Item>
      {/each}
    </Select.Content>
  </Select.Root>
</div>
