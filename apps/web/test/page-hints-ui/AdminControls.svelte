<script lang="ts">
  import PageHeader from "#lib/components/page-header.svelte";
  import LanguageSwitch from "#lib/components/language-switch.svelte";
  import ThemeToggle from "#lib/components/theme-toggle.svelte";
  import DataTable from "#lib/components/data-table.svelte";
  import * as Select from "#lib/components/ui/select/index.js";
  import * as Table from "#lib/components/ui/table/index.js";

  const columns = [{ key: "name", label: "Name", sortable: true }];
  const rows = [{ name: "Build 1" }, { name: "Build 2" }];
  let value = $state("team");
</script>

<section class="flex flex-col gap-3 p-4">
  <div class="flex justify-end gap-2"><LanguageSwitch /><ThemeToggle /></div>
  <PageHeader title="Design" back={{ href: "/", label: "Teams" }} />
  <DataTable {columns} {rows} perPage={0} sort={{ key: "name", dir: "asc" }}>
    {#snippet row(item)}<Table.Cell>{item.name}</Table.Cell>{/snippet}
  </DataTable>
  <Select.Root type="single" bind:value>
    <Select.Trigger id="parent" class="w-full min-w-0">Team</Select.Trigger>
    <Select.Content>
      <Select.Item value="team" label="Team">Team</Select.Item>
      <Select.Item value="group" label="Group">Group</Select.Item>
    </Select.Content>
  </Select.Root>
</section>
