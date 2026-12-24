<script lang="ts" generics="Value extends string">
  /** One of a few ways, each a card with its name and one line on what it means. */
  import { RadioGroup } from "bits-ui";

  let {
    id,
    title,
    value = $bindable(),
    choices,
    testid,
  }: {
    id: string;
    title: string;
    value: Value;
    choices: ReadonlyArray<{ value: Value; title: string; what: string }>;
    /** The group's; a card has it with `-choice` after it, and its value as `data-choice`. */
    testid: string;
  } = $props();
</script>

<div class="grid gap-1.5">
  <span {id} class="text-sm font-medium">{title}</span>
  <RadioGroup.Root bind:value={() => value, (next) => (value = choices.find((one) => one.value === next)?.value ?? value)} aria-labelledby={id} class="grid gap-2 sm:grid-cols-2" data-testid={testid}>
    {#each choices as choice (choice.value)}
      <RadioGroup.Item
        value={choice.value}
        class="border-input hover:bg-accent/50 focus-visible:border-ring focus-visible:ring-ring/50 data-[state=checked]:border-foreground/50 flex min-h-11 items-start gap-3 rounded-md border p-3 text-left outline-none focus-visible:ring-3"
        data-testid="{testid}-choice"
        data-choice={choice.value}
      >
        {#snippet children({ checked })}
          <span class="border-input mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border" aria-hidden="true">
            {#if checked}<span class="bg-foreground size-2 rounded-full"></span>{/if}
          </span>
          <span class="grid min-w-0 gap-1">
            <span class="text-sm font-medium">{choice.title}</span>
            <span class="text-muted-foreground text-xs">{choice.what}</span>
          </span>
        {/snippet}
      </RadioGroup.Item>
    {/each}
  </RadioGroup.Root>
</div>
