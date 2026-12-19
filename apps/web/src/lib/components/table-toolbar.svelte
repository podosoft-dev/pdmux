<script lang="ts" module>
  export type ToolbarFilter = {
    key: string;
    label: string;
    // First option is the "all" choice (usually value "").
    options: { value: string; label: string }[];
  };
  export type ToolbarSearchField = { value: string; label: string };
</script>

<script lang="ts">
  import PopupIcon from "#lib/components/popup-icon.svelte";
  import { ListFilter, Search } from "@lucide/svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import SelectName from "#lib/components/select-name.svelte";
  import { SELECT_NAME_CONTENT } from "#lib/select-name-content.js";

  // Shared toolbar above a DataTable. Filters (enum columns) and search (free-text
  // columns that can't be a filter) both commit together on the Search button /
  // Enter — never per keystroke, so many conditions apply in one pass. The search
  // field itself is a select, so a page can search by Email, Name, ... whatever
  // isn't covered by a filter.
  type Props = {
    filters?: ToolbarFilter[];
    filterValues?: Record<string, string>;
    searchFields?: ToolbarSearchField[]; // ≥1 to show the search row
    searchField?: string; // selected field value (bound)
    searchPlaceholder?: string;
    search?: string; // the query text (bound)
    filterHeading?: string;
    searchHeading?: string;
    searchButton?: string;
    onSearch: () => void; // commit filters + search + field together
  };
  let {
    filters = [],
    filterValues = $bindable({}),
    searchFields = [],
    searchField = $bindable(""),
    searchPlaceholder,
    search = $bindable(""),
    filterHeading = "Filter",
    searchHeading = "Search",
    searchButton = "Search",
    onSearch,
  }: Props = $props();

  function filterTrigger(f: ToolbarFilter): string {
    return f.options.find((o) => o.value === (filterValues[f.key] ?? ""))?.label ?? f.options[0]?.label ?? "";
  }
  const searchFieldLabel = $derived(
    searchFields.find((f) => f.value === searchField)?.label ?? searchFields[0]?.label ?? "",
  );
</script>

<!-- One quiet row above the table: the search group first, the filters after
     it, wrapping only when the row does not fit. On a phone the search group
     takes the first row and each filter its own, all from the same left edge;
     on touch every control is 44px tall. Without filters or search the toolbar
     renders nothing. -->
{#if filters.length || searchFields.length}
  <div data-slot="table-toolbar" class="flex flex-wrap items-center gap-2">
    {#if searchFields.length}
      <form
        role="search"
        aria-label={searchHeading}
        class="flex w-full items-center gap-2 sm:w-auto"
        onsubmit={(e) => { e.preventDefault(); onSearch(); }}
      >
        {#if searchFields.length > 1}
          <Select.Root type="single" bind:value={searchField}>
            <Select.Trigger class="w-28 shrink-0 pointer-coarse:data-[size=default]:h-11">{searchFieldLabel}</Select.Trigger>
            <Select.Content>
              {#each searchFields as f (f.value)}
                <Select.Item value={f.value}><PopupIcon icon={Search} /> {f.label}</Select.Item>
              {/each}
            </Select.Content>
          </Select.Root>
        {:else}
          <Label class="sr-only" for="toolbar-search">{searchFields[0].label}</Label>
        {/if}
        <div class="relative min-w-0 flex-1 sm:w-80 sm:flex-none">
          <Search aria-hidden="true" class="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2" />
          <Input
            id="toolbar-search"
            bind:value={search}
            placeholder={searchPlaceholder ?? searchFieldLabel}
            class="pl-8 pointer-coarse:h-11"
          />
        </div>
        <!-- Outline: the page's one filled button is its main action, not the search. -->
        <Button type="submit" variant="outline" class="shrink-0 pointer-coarse:h-11">{searchButton}</Button>
      </form>
    {/if}
    {#if filters.length}
      <div role="group" aria-label={filterHeading} class="contents">
        {#each filters as f (f.key)}
          <Select.Root type="single" bind:value={filterValues[f.key]}>
            <!-- The filter's name stays in the control, so its accessible name
                 reads "Role All" without a separate label. -->
            <Select.Trigger class="min-w-0 w-full sm:w-auto sm:max-w-72 sm:min-w-36 pointer-coarse:data-[size=default]:h-11" title={`${f.label} ${filterTrigger(f)}`}>
              <span class="text-muted-foreground">{f.label}</span>
              <SelectName text={filterTrigger(f)} class="text-foreground" />
            </Select.Trigger>
            <Select.Content class={SELECT_NAME_CONTENT}>
              {#each f.options as o (o.value)}
                <Select.Item value={o.value}><PopupIcon icon={ListFilter} /> <SelectName text={o.label} wrap /></Select.Item>
              {/each}
            </Select.Content>
          </Select.Root>
        {/each}
      </div>
    {/if}
  </div>
{/if}
