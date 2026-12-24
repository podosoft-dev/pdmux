<script lang="ts">
  /** One named fact of an install, inside a `dl`. */
  let { name, value }: { name: string; value: string } = $props();
</script>

<div class="grid gap-x-4 gap-y-0.5 sm:grid-cols-[12rem_minmax(0,1fr)]">
  <dt class="text-muted-foreground">{name}</dt>
  <dd class="min-w-0 wrap-anywhere">{value}</dd>
</div>
