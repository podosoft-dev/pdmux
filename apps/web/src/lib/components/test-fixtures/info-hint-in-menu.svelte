<script lang="ts">
  // Renders a menu row with a hint inside an open menu, for unit tests.
  import * as DropdownMenu from "#lib/components/ui/dropdown-menu/index.js";
  import InfoHintMenuRow from "../info-hint-menu-row.svelte";

  let { label, text }: { label: string; text: string } = $props();
</script>

<DropdownMenu.Root open>
  <DropdownMenu.Content portalProps={{ disabled: true }}>
    <InfoHintMenuRow {label} {text}>
      {#snippet children(descriptionId)}
        <DropdownMenu.Item aria-describedby={descriptionId}>{label}</DropdownMenu.Item>
      {/snippet}
    </InfoHintMenuRow>
  </DropdownMenu.Content>
</DropdownMenu.Root>
