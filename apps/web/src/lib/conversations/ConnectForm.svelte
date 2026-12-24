<script lang="ts">
  import { ApiError } from "@podosoft/podokit-api-client";
  import { onMount } from "svelte";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Checkbox } from "#lib/components/ui/checkbox/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { mayOperate, sharingOf } from "#lib/team-shares/list-origin.js";
  import type { HostView } from "#lib/dashboard/types.js";
  import { conversationsApi as api } from "./api";
  import { candidates, isProvider, providers, sameTarget, type Connection, type Summary, type Target } from "./model";
  import { failure, receipt, type Result } from "./dispatch";
  import Selector from "./Selector.svelte";

  let { initial, days, onConnected, onCancel, onTerminal, locked = $bindable(false) }: {
    initial?: Target;
    days: number;
    onConnected: (row: Summary) => void;
    onCancel?: () => void;
    onTerminal: (target: Target) => void;
    locked: boolean;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.conversations);
  let hosts = $state.raw<HostView[]>([]);
  let loading = $state(true);
  let existing = $state(true);
  let hostId = $state("");
  let session = $state("");
  let program = $state("");
  let name = $state("");
  const invalidName = $derived(!existing && !!name.trim() && !/^[a-zA-Z0-9_-]{1,32}$/.test(name.trim()));
  let model = $state("");
  let cwd = $state("");
  let agreed = $state(false);
  let started = $state<Connection>();
  let error = $state<Result | "unsupported" | "failed" | "connectFailed">();
  let active = true;
  const host = $derived(hosts.find((item) => item.id === hostId));
  const rows = $derived(host ? candidates(host) : []);
  const options = $derived(rows.map((item) => ({ name: `${item.name} · ${providers[item.provider]}`, value: key(item) })));
  const current = $derived(rows.find((row) => key(row) === session));
  const programs = $derived(host?.aiPrograms?.programs.flatMap(({ id }) => isProvider(id) ? [{ value: id, name: providers[id] }] : []) ?? []);
  const provider = $derived(program || programs[0]?.value);
  const models = $derived(host?.aiPrograms?.programs.find((item) => item.id === provider)?.models ?? []);

  function key(item: Target): string {
    return `${item.backend}:${item.sessionKey}`;
  }

  function choose(id: string): void {
    hostId = id;
    session = "";
    program = "";
    model = "";
    agreed = false;
    error = undefined;
    const chosen = hosts.find((item) => item.id === id);
    const first = chosen && candidates(chosen)[0];
    if (first && !initial) session = key(first);
  }

  async function load(): Promise<void> {
    error = undefined;
    loading = true;
    try {
      hosts = (await api.hosts()).filter((item) => item.enabled && item.online && item.connected && mayOperate(sharingOf(item)));
      choose(initial?.hostId ?? hosts[0]?.id ?? "");
      if (initial) session = key(initial);
    } catch {
      error = "failed";
    } finally {
      loading = false;
    }
  }

  onMount(() => {
    void load();
    return () => { active = false; };
  });

  async function ready(target: Connection): Promise<boolean> {
    for (let i = 0; i < 15 && active; ++i) {
      const report = (await api.hosts()).find((item) => item.id === target.hostId);
      if (report?.connected && candidates(report).some((row) => sameTarget(target, row) && row.provider === target.provider)) return true;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    return false;
  }

  async function submit(): Promise<void> {
    if (invalidName || locked || !agreed || !host || error === "uncertain") return;
    locked = true;
    error = undefined;
    try {
      let target: Connection | undefined = current;
      if (!existing) {
        if (!provider || !isProvider(provider)) return;
        if (!started) {
          const result = await api.start({ hostId, provider, name: name.trim() || undefined, model: model.trim() || undefined, cwd: cwd.trim() || undefined });
          started = { ...result.target, provider };
          const outcome = await receipt(result.dispatch, () => active);
          if (outcome !== "done") {
            error = outcome;
            return;
          }
        }
        // A retry after a slow heartbeat must not create another terminal.
        target = started;
        if (!await ready(target)) {
          error = "connectFailed";
          return;
        }
      }
      if (!active || !target) return;
      const { conversation } = await api.connect(target);
      if (active) onConnected(conversation);
    } catch (cause) {
      const reason = failure(cause);
      if (cause instanceof ApiError && cause.code === "CONVERSATION_UNSUPPORTED") error = "unsupported";
      else if (reason === "automation" || reason === "duplicate") error = reason;
      else error = existing || started ? "connectFailed" : reason;
    } finally {
      locked = false;
    }
  }
</script>

<div class="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain">
  <section class="mx-auto grid max-w-lg gap-4 p-4">
    <div class="flex items-center justify-between gap-1">
      <h2 class="text-sm font-medium">{copy.new}</h2>
      {#if onCancel}<Button variant="ghost" class="tap-target" size="sm" disabled={locked} onclick={onCancel}>{copy.cancel}</Button>{/if}
    </div>
    {#if loading}
      <p role="status">{copy.loading}</p>
    {:else if error === "failed" || !hosts.length || (initial && !current)}
      <p role="alert">{error ? copy.failed : initial ? copy.missing : copy.none}</p>
      <Button class="tap-target" variant="outline" onclick={load}>{copy.retry}</Button>
    {:else}
      {#if !initial}
        <div class="grid grid-cols-2 gap-1 rounded-md border p-1">
          {#each [true, false] as running}
            <Button variant={running === existing ? "secondary" : "ghost"} aria-pressed={running === existing} class="tap-target" size="sm"
              disabled={locked || !!started || error === "uncertain"} onclick={() => { existing = running; agreed = false; error = undefined; }}>
              {running ? copy.existing : copy.create}
            </Button>
          {/each}
        </div>
        <Selector label={copy.host} items={hosts.map((item) => ({ value: item.id, name: item.label }))} value={hostId} choose={choose} disabled={locked || !!started || error === "uncertain"} />
      {:else if current}
        <p class="wrap-anywhere">{host?.label} · <bdi>{current.name}</bdi> · {providers[current.provider]}</p>
      {/if}
      {#if existing && !initial}
        {#if options.length}
          <Selector label={copy.session} items={options} value={session} choose={(id) => { session = id; agreed = false; }} disabled={locked} />
        {:else}
          <p>{copy.noAI}</p>
        {/if}
      {:else if !existing}
        {#if programs.length}
          {@const frozen = locked || !!started || error === "uncertain"}
          <Selector label={copy.provider} items={programs} value={provider ?? ""} disabled={frozen} choose={(id) => { program = id; model = ""; agreed = false; }} />
          <label class="grid gap-1">{copy.name}<Input class="tap-target" disabled={frozen} bind:value={name} /></label>
          {#if invalidName}<p class="text-status-danger text-xs">{copy.invalidName}</p>{/if}
          <label class="grid gap-1">{copy.cwd}<Input class="tap-target" disabled={frozen} bind:value={cwd} autocapitalize="off" spellcheck="false" /></label>
          <label class="grid gap-1">{copy.model}<Input class="tap-target" disabled={frozen} bind:value={model} list="conversation-models" autocapitalize="off" /></label>
          <datalist id="conversation-models">{#each models as item}<option value={item}></option>{/each}</datalist>
        {:else}
          <p>{host?.aiPrograms ? copy.notInstalled : copy.unknownPrograms}</p>
        {/if}
      {/if}
      {#if existing ? current : provider}
        <div class="bg-muted grid gap-2 rounded-lg p-3">
          <p>{fmt(copy.kept, { days })}</p>
          <p>{copy.privacy}</p>
          {#if (existing ? current?.provider : provider) === "codex"}<p>{copy.codexHooks}</p>{/if}
          <label class="flex min-h-11 cursor-pointer items-start gap-2 leading-5">
            <Checkbox class="tap-area mt-0.5 shrink-0" disabled={locked} bind:checked={agreed} />
            {copy.consent}
          </label>
        </div>
        {#if error && error !== "done"}
          <p role="alert" class="text-status-danger">{copy[error]}</p>
          {#if started}<Button variant="outline" class="tap-target" onclick={() => started && onTerminal(started)}>{copy.terminal}</Button>{/if}
        {/if}
        <Button class="tap-target" disabled={invalidName || !agreed || locked || error === "uncertain"} onclick={submit} data-testid="conversation-connect">
          {locked ? (existing ? copy.loading : copy.starting) : existing || started ? copy.connect : copy.start}
        </Button>
      {/if}
    {/if}
  </section>
</div>
