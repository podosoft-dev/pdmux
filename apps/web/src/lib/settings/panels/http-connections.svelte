<script lang="ts">
  /**
   * The named HTTP connections a workflow's `http.request` may call. A connection pins
   * the origin, the methods and the secret headers; a workflow names it and supplies a
   * path. Header values are shown by name only — the server never sends one back.
   *
   * Changes apply at once (each is its own request), like AI programs in this dialog;
   * the dialog's Save does not cover them.
   */
  import GlobeIcon from "@lucide/svelte/icons/globe";
  import KeyRoundIcon from "@lucide/svelte/icons/key-round";
  import PencilIcon from "@lucide/svelte/icons/pencil";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import SendIcon from "@lucide/svelte/icons/send";
  import Trash2Icon from "@lucide/svelte/icons/trash-2";
  import TypeIcon from "@lucide/svelte/icons/type";
  import { onMount } from "svelte";
  import { toast } from "svelte-sonner";
  import DataTable, { type SortState } from "#lib/components/data-table.svelte";
  import { Badge } from "#lib/components/ui/badge/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { useSettings } from "../settings-state.svelte.js";
  import ConfirmFrame from "#lib/popups/confirm-frame.svelte";
  import ConfirmActions from "#lib/popups/confirm-actions.svelte";
  import * as Table from "#lib/components/ui/table/index.js";
  import PageHeading from "#lib/dashboard/components/page-heading.svelte";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { connectionsApi, type HttpConnectionRow } from "#lib/workflows/connections.js";
  import HttpConnectionDialog from "../http-connection-dialog.svelte";

  let { canManage }: { canManage: boolean } = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.httpConnections);

  let rows = $state<HttpConnectionRow[]>([]);
  let mayUseInternal = $state(true);
  let loading = $state(true);
  let failed = $state(false);
  let sort = $state<SortState | null>(null);
  let page = $state(1);
  let editing = $state<{ row: HttpConnectionRow | null } | null>(null);
  let dialogOpen = $state(false);
  const settings = useSettings();
  // The window's own footer gives way while the editor (with its Cancel and Save) is drawn here.
  $effect(() => {
    settings?.setSubpage(Boolean(editing && dialogOpen));
    return () => settings?.setSubpage(false);
  });
  let removing = $state<HttpConnectionRow | null>(null);
  let busy = $state(false);

  async function load(): Promise<void> {
    try {
      const listed = await connectionsApi.list();
      rows = listed.connections;
      mayUseInternal = listed.mayUseInternal ?? true;
      failed = false;
    } catch {
      failed = true;
    } finally {
      loading = false;
    }
  }
  onMount(() => void load());

  function open(row: HttpConnectionRow | null): void {
    editing = { row };
    dialogOpen = true;
  }

  async function confirmRemove(): Promise<void> {
    if (!removing || busy) return;
    busy = true;
    const target = removing;
    try {
      await connectionsApi.remove(target.id);
      toast.success(fmt(copy.deleted, { name: target.name }));
      removing = null;
      await load();
    } catch {
      toast.error(copy.errors.other);
    } finally {
      busy = false;
    }
  }

  const columns = $derived([
    { key: "name", icon: TypeIcon, label: copy.columns.name, sortable: true },
    { key: "baseUrl", icon: GlobeIcon, label: copy.columns.baseUrl, hideBelow: "sm" as const },
    { key: "methods", icon: SendIcon, label: copy.columns.methods, hideBelow: "md" as const },
    { key: "headers", icon: KeyRoundIcon, label: copy.columns.headers, hideBelow: "md" as const },
    { key: "actions", label: "" },
  ]);
</script>

{#if editing && dialogOpen}
  <HttpConnectionDialog inline bind:open={dialogOpen} row={editing.row} {mayUseInternal} onSaved={() => void load()} onStale={() => void load()} />
{:else}
<div class="flex min-h-0 flex-col gap-4 p-4 sm:p-6" data-testid="http-connections">
  <PageHeading icon={GlobeIcon} title={copy.title}>
    {#if canManage}
      <Button class="tap-target" size="sm" onclick={() => open(null)} data-testid="http-connection-add"><PlusIcon class="size-4" />{copy.add}</Button>
    {/if}
  </PageHeading>
  {#if !canManage}<p class="text-muted-foreground text-sm" data-testid="http-connections-read-only">{copy.readOnly}</p>{/if}
  {#if loading}
    <p class="text-muted-foreground text-sm">…</p>
  {:else if failed}
    <p class="text-status-danger text-sm" role="alert">{copy.loadFailed}</p>
  {:else}
    <DataTable {columns} {rows} getKey={(row) => row.id} empty={copy.empty} bind:sort bind:page perPage={0} ariaLabel={copy.title}>
      {#snippet row(connection, context)}
        <Table.Cell class="font-medium" data-testid={`http-connection-row-${connection.name}`}>
          <div class="flex min-w-0 items-center gap-2">
            <code class="truncate font-mono text-sm">{connection.name}</code>
            {#if connection.kind !== "http"}<Badge variant="secondary" data-testid={`http-connection-kind-${connection.name}`}>{copy.kinds[connection.kind]}</Badge>{/if}
            {#if connection.internal}<Badge variant="outline" data-testid={`http-connection-internal-${connection.name}`}>{copy.internal}</Badge>{/if}
          </div>
        </Table.Cell>
        <Table.Cell class={context.cellClass("baseUrl")}><span class="text-muted-foreground block max-w-64 truncate font-mono text-xs" title={connection.baseUrl}>{connection.baseUrl}</span></Table.Cell>
        <Table.Cell class="text-muted-foreground text-xs {context.cellClass('methods')}">{connection.methods.join(" · ")}</Table.Cell>
        <Table.Cell class="text-muted-foreground text-xs {context.cellClass('headers')}">{connection.headerNames.length > 0 ? connection.headerNames.join(", ") : copy.noHeaders}</Table.Cell>
        <Table.Cell class="text-right whitespace-nowrap">
          {#if canManage}
            <Button variant="ghost" size="icon" class="size-8 pointer-coarse:size-11" onclick={() => open(connection)} aria-label={fmt(copy.edit, { name: connection.name })} title={fmt(copy.edit, { name: connection.name })} data-testid={`http-connection-edit-${connection.name}`}>
              <PencilIcon class="size-4" />
            </Button>
            <Button variant="ghost" size="icon" class="size-8 pointer-coarse:size-11" onclick={() => (removing = connection)} aria-label={fmt(copy.delete, { name: connection.name })} title={fmt(copy.delete, { name: connection.name })} data-testid={`http-connection-delete-${connection.name}`}>
              <Trash2Icon class="size-4" />
            </Button>
          {/if}
        </Table.Cell>
      {/snippet}
    </DataTable>
  {/if}
</div>



{/if}

<ConfirmFrame
  bind:open={() => removing !== null, (next) => { if (!next && !busy) removing = null; }}
  title={fmt(copy.deleteTitle, { name: removing?.name ?? "" })}
  description={copy.deleteWarning}
  testId="http-connection-delete-dialog"
  {busy}
>
  <ConfirmActions label={copy.confirmDelete} {busy} cancelLabel={copy.cancel} testId="http-connection-delete-confirm" onCancel={() => (removing = null)} onConfirm={() => void confirmRemove()} />
</ConfirmFrame>
