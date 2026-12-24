<script lang="ts">
  import * as Select from "#lib/components/ui/select/index.js";

  let { label, items, value, choose, disabled = false }: {
    label: string;
    items: { value: string; name: string }[];
    value: string;
    choose: (id: string) => void;
    disabled?: boolean;
  } = $props();
</script>

<div class="grid min-w-0 gap-1.5">
  <span class="font-medium">{label}</span>
  <Select.Root type="single" {value} {disabled} onValueChange={(key) => { if (key && key !== value) choose(key); }}>
    <Select.Trigger aria-label={label} class="tap-target w-full min-w-0">
      <span class="min-w-0 truncate">{items.find((item) => item.value === value)?.name ?? label}</span>
    </Select.Trigger>
    <Select.Content>
      {#each items as item (item.value)}
        <Select.Item value={item.value} class="tap-target whitespace-normal wrap-anywhere">{item.name}</Select.Item>
      {/each}
    </Select.Content>
  </Select.Root>
</div>
