<script lang="ts">
  import { onMount, untrack } from "svelte";
  import MessageSquareIcon from "@lucide/svelte/icons/message-square";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import ClockIcon from "@lucide/svelte/icons/clock";
  import { getI18n, fmt } from "#lib/i18n/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { conversationsApi as api, type Index } from "./api";
  import { sameTarget, providers, stateLabel, type Target, type Summary } from "./model";
  import ConnectForm from "./ConnectForm.svelte";
  import Thread from "./Thread.svelte";

  let { initial, compact = false, initialId, onTerminal }: {
    initial?: Target;
    compact?: boolean;
    initialId?: string;
    onTerminal: (target: Target) => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.conversations);
  let index = $state.raw<Index | null>(null);
  let width = $state(0);
  const pinned = $derived(compact && !!(initial || initialId));
  const split = $derived(!compact && width >= 720);
  let failed = $state(false);
  let selected = $state("");
  let connecting = $state(false);
  let target = $state<Target>();
  let query = $state("");
  let settings = $state(false);
  let days = $state<number | undefined>();
  let saving = $state(false);
  let saveFailed = $state(false);
  let locked = $state(false);
  // Drafts never leave this view, including when a person switches sessions.
  const drafts = new Map<string, string>();
  const rows = $derived((index?.conversations ?? []).filter((row) =>
    [row.hostLabel, row.name, providers[row.provider]].some((item) => item.toLowerCase().includes(query.trim().toLowerCase()))));
  const groups = $derived.by(() => {
    const result = new Map<string, Summary[]>();
    for (const row of rows) {
      const list = result.get(row.hostId);
      if (list) list.push(row);
      else result.set(row.hostId, [row]);
    }
    return [...result.values()];
  });
  let requested = "";
  let revision = 0;

  function select(id: string): void {
    selected = id;
    connecting = false;
    target = undefined;
  }

  function create(to?: Target): void {
    selected = "";
    target = to;
    connecting = true;
  }

  // An explicit session link wins over the first row. Never substitute another target if it is gone.
  $effect(() => {
    const id = initialId;
    const to = initial;
    const list = index;
    if (!list) return;
    const key = JSON.stringify([id, to]);
    if (key === requested) return;
    requested = key;
    const match = to && list.conversations.find((item) => item.connected && sameTarget(item, to));
    if (id) select(id);
    else if (match) select(match.id);
    else if (to) create(to);
    else if (untrack(() => split)) select(list.conversations[0]?.id ?? "");
  });

  async function refresh(): Promise<void> {
    const token = ++revision;
    try {
      const list = await api.list();
      if (token !== revision) return;
      index = list;
      failed = false;
    } catch {
      if (token === revision) failed = true;
    }
  }

  onMount(() => {
    void refresh();
    const timer = setInterval(() => { if (!document.hidden) void refresh(); }, 15_000);
    return () => clearInterval(timer);
  });

  function connected(row: Summary): void {
    select(row.id);
    void refresh();
  }

  async function save(): Promise<void> {
    if (saving || !days || !Number.isInteger(days) || days < 1 || days > 365) return;
    saving = true;
    try {
      const { retentionDays } = await api.retention(days);
      ++revision;
      if (index) index = { ...index, retentionDays };
      settings = false;
    } catch {
      saveFailed = true;
    } finally {
      saving = false;
    }
  }
</script>

<div class="text-ui flex min-h-0 min-w-0 flex-1 overflow-hidden" bind:clientWidth={width} data-testid="conversations">
  {#if !index}
    <div class="m-auto grid justify-items-center gap-2 p-4" role="status">
      {failed ? copy.failed : copy.loading}
      {#if failed}<Button variant="outline" size="sm" class="tap-target" onclick={refresh}>{copy.retry}</Button>{/if}
    </div>
  {:else}
    {#if split || (!pinned && !selected && !connecting)}
      <section class={["flex min-h-0 min-w-0 flex-col", split ? "w-72 shrink-0 border-e" : "w-full"]} aria-label={copy.back}>
        <div class="grid gap-2 border-b p-3">
          <Button class="tap-target" size="sm" disabled={locked} onclick={() => create()} data-testid="conversation-new"><PlusIcon />{copy.new}</Button>
          <Input type="search" aria-label={copy.search} placeholder={copy.search} class="tap-target" bind:value={query} />
          {#if failed}<p class="text-status-danger text-xs" role="alert">{copy.offline}</p>{/if}
        </div>
        <div class="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1">
          {#each groups as group (group[0].hostId)}
            <h3 class="text-muted-foreground truncate px-3 pt-3 pb-1 text-xs font-medium">{group[0].hostLabel}</h3>
            {#each group as item (item.id)}
              <Button
                variant="ghost"
                class="hover:bg-state-hover aria-current:bg-state-selected h-auto w-full justify-start gap-3 px-3 py-3 text-start font-normal"
                aria-current={item.id === selected ? "true" : undefined}
                disabled={locked}
                onclick={() => select(item.id)}
                data-testid="conversation-row"
              >
                <span class="grid min-w-0 flex-1 gap-1">
                  <span class="truncate font-medium">{item.name}</span>
                  <span class="text-muted-foreground truncate text-xs">{providers[item.provider]}</span>
                </span>
                <span class={["shrink-0 text-xs", item.connected && item.state === "waiting" ? "text-status-warning" : "text-muted-foreground"]}>{stateLabel(item, copy.state)}</span>
              </Button>
            {/each}
          {:else}
            <p class="text-muted-foreground p-4 text-center">{query ? copy.noResults : copy.empty}</p>
            {#if !split && !query}<p class="text-muted-foreground px-4 text-center">{copy.intro}</p>{/if}
          {/each}
        </div>
        <div class="grid max-h-[65%] gap-2 overflow-y-auto border-t p-3 text-xs">
          <p class="text-muted-foreground">{fmt(copy.kept, { days: index.retentionDays })}</p>
          {#if index.canManage}
            {#if settings}
              <label class="grid gap-1">{copy.days}<Input type="number" min={1} max={365} class="tap-target" bind:value={days} /></label>
              <p>{copy.policy}</p>
              {#if saveFailed}<p role="alert" class="text-status-danger">{copy.saveFailed}</p>{/if}
              <div class="flex justify-end gap-2">
                <Button variant="ghost" size="sm" class="tap-target" disabled={saving} onclick={() => settings = false}>{copy.cancel}</Button>
                <Button size="sm" class="tap-target" disabled={saving || !days || !Number.isInteger(days) || days < 1 || days > 365} onclick={save}>{copy.save}</Button>
              </div>
            {:else}
              <Button variant="outline" size="sm" class="tap-target" data-testid="conversation-retention" onclick={() => { days = index?.retentionDays; settings = true; saveFailed = false; }}>
                <ClockIcon />{copy.retention}
              </Button>
            {/if}
          {/if}
        </div>
      </section>
    {/if}
    {#if connecting}
      {#key target}
        <ConnectForm initial={target} days={index.retentionDays} onConnected={connected} onCancel={pinned ? undefined : () => select("")} {onTerminal} bind:locked />
      {/key}
    {:else if selected}
      {#key selected}
        <Thread id={selected} {drafts} {onTerminal} onBack={split || pinned ? undefined : () => select("")} onRefresh={refresh} bind:locked />
      {/key}
    {:else if split}
      <div class="text-muted-foreground m-auto grid max-w-sm justify-items-center gap-2 p-4 text-center">
        <MessageSquareIcon class="size-6" />
        <p class="text-foreground font-medium">{rows.length ? copy.choose : copy.empty}</p>
        <p>{copy.intro}</p>
      </div>
    {/if}
  {/if}
</div>
