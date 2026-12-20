<script lang="ts">
  /**
   * Holding new workflow runs back on the whole server before an upgrade: the switch, how far it is, and what still runs or
   * waits. A server administrator's, on the settings page beside the application's switches.
   */
  import { onMount } from "svelte";
  import CircleAlertIcon from "@lucide/svelte/icons/circle-alert";
  import CircleCheckIcon from "@lucide/svelte/icons/circle-check";
  import HourglassIcon from "@lucide/svelte/icons/hourglass";
  import StatusChip from "#lib/components/status-chip.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Switch } from "#lib/components/ui/switch/index.js";
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { workflowsApi } from "../api";
  import { formatFlowDateTime } from "../time.js";
  import type { DrainView } from "../types";
  import { workflowError } from "../wording";

  /** How often an open page asks again: while new runs are held back, and while they are not, as another administrator may hold them. */
  const POLL_MS = { on: 5_000, off: 15_000 };

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows.drain);
  let view = $state<DrainView | null>(null);
  /** Why the last reading failed. What is on the page is older than that. */
  let unread = $state<string | null>(null);
  /** A turn of the switch that did not go through: what it was to be, and why not. A reading that works does not take it away. */
  let refused = $state<{ to: boolean; why: string } | null>(null);
  let saving = $state(false);
  const on = $derived(view !== null && view.state !== "off");
  const problem = $derived(refused?.why ?? unread);
  /** Workflows are switched off and something stands still because of it. */
  const stopped = $derived(view !== null && view.workflowsOff && view.running + view.cleanups > 0);
  /**
   * What the card calls it. ⚠ "READY" IS WHAT SOMEBODY UPGRADES ON: never from an answer that is older than a failed reading, and never
   * while workflows are switched off, when the card asks to switch them on again.
   */
  const stage = $derived(view === null || unread !== null ? "unknown" : on && view.workflowsOff ? "stopped" : view.state);
  const LOOKS = {
    unknown: { kind: "warning", icon: CircleAlertIcon }, stopped: { kind: "warning", icon: CircleAlertIcon },
    off: { kind: "idle", icon: undefined }, draining: { kind: "info", icon: HourglassIcon }, ready: { kind: "success", icon: CircleCheckIcon },
  } as const;
  // Nothing is counted that is not there.
  const counts = $derived(
    view === null || unread !== null ? [] : ([["running", view.running], ["cleanups", view.cleanups], ["waitingForPerson", view.waitingForPerson], ["queued", view.queued]] as const).filter(([, count]) => count > 0),
  );

  /** One request at a time: an answer asked for before the switch was turned would draw it back. */
  let asked = 0;
  async function ask(request: () => Promise<DrainView>, failed: (why: string) => void): Promise<void> {
    const mine = ++asked;
    try {
      const next = await request();
      if (mine !== asked) return;
      [view, unread] = [next, null];
      // It stands as it was to be, whoever turned it.
      if (refused && refused.to === (next.state !== "off")) refused = null;
    } catch (cause: unknown) {
      if (mine === asked) failed(workflowError(cause, i18n.t.workflows));
    }
  }
  const load = (): Promise<void> => ask(workflowsApi.drain, (why) => (unread = why));
  async function turn(to: boolean): Promise<void> {
    saving = true;
    await ask(() => workflowsApi.setDrain(to), (why) => (refused = { to, why }));
    saving = false;
  }
  /** What did not work, once more: the turn that was refused, or the reading. */
  const again = (): Promise<void> => (refused ? turn(refused.to) : load());

  onMount(() => void load());
  $effect(() => {
    const timer = setInterval(() => { if (!saving) void load(); }, on ? POLL_MS.on : POLL_MS.off);
    return () => clearInterval(timer);
  });
</script>

<section class="bg-card mt-6 grid min-w-0 max-w-3xl gap-3 rounded-xl border p-4 shadow-sm" aria-labelledby="workflow-drain-title" data-testid="workflow-drain">
  <div class="flex min-w-0 items-center justify-between gap-3 pointer-coarse:min-h-11">
    <div class="flex min-w-0 items-center gap-1">
      <h2 id="workflow-drain-title" class="min-w-0 text-base font-semibold break-words">{copy.title}</h2>
      <InfoHint label={copy.title} text={on ? copy.help : [copy.help, copy.notHeld]} />
    </div>
    {#if view}
      <!-- `checked` is the server's answer: a change that was refused leaves the switch where it was. -->
      <Switch aria-label={copy.title} bind:checked={() => on, (next) => void turn(next)} disabled={saving} class="tap-area shrink-0" data-testid="workflow-drain-switch" />
    {/if}
  </div>

  {#if view}
    <div class="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1" role="status" data-testid="workflow-drain-state">
      <StatusChip kind={LOOKS[stage].kind} icon={LOOKS[stage].icon}>{copy.state[stage]}</StatusChip>
      <p class="min-w-0 text-sm break-words">{stage === "off" && view.workflowsOff ? copy.says.workflowsOff : stage === "stopped" && stopped ? copy.workflowsOff : copy.says[stage]}</p>
    </div>
    {#if counts.length > 0}
      <dl class="grid w-fit min-w-0 max-w-full grid-cols-[minmax(0,auto)_auto] gap-x-4 gap-y-1 text-sm" data-testid="workflow-drain-counts">
        {#each counts as [name, count] (name)}
          <dt class="text-muted-foreground min-w-0 break-words">{copy.counts[name]}</dt>
          <dd class="text-end font-medium tabular-nums" data-count={name}>{count}</dd>
        {/each}
      </dl>
    {/if}
    {#if unread === null && ((stopped && !on) || view.standing > 0)}
      <div class="grid min-w-0 gap-1 text-sm" data-testid="workflow-drain-standing">
        {#if stopped && !on}<p class="flex min-w-0 items-start gap-1.5"><CircleAlertIcon class="text-status-warning mt-0.5 size-4 shrink-0" aria-hidden="true" /><span class="min-w-0 break-words">{copy.workflowsOff}</span></p>{/if}
        {#if view.standing > 0}<p class="flex min-w-0 items-start gap-1.5"><CircleAlertIcon class="text-status-warning mt-0.5 size-4 shrink-0" aria-hidden="true" /><span class="min-w-0 break-words">{fmt(copy.standing, { count: view.standing })}</span></p>{/if}
      </div>
    {/if}
    {#if on}
      <div class="text-muted-foreground grid min-w-0 gap-1 text-xs break-words">
        <p data-testid="workflow-drain-not-held">{copy.notHeld}</p>
        {#if unread === null && view.waitingForPerson > 0}<p data-testid="workflow-drain-person">{copy.person}</p>{/if}
        <p data-testid="workflow-drain-since">{view.since ? fmt(view.by ? copy.sinceBy : copy.since, { time: formatFlowDateTime(view.since, i18n.locale), name: view.by ?? "" }) : ""} {copy.stays}</p>
      </div>
    {/if}
  {:else if problem === null}
    <p class="text-muted-foreground text-sm" role="status">{copy.loading}</p>
  {/if}

  {#if problem}
    <div class="flex min-w-0 flex-wrap items-center gap-2" role="alert" data-testid="workflow-drain-problem">
      <p class="text-status-danger min-w-0 text-sm break-words">{problem}</p>
      <Button variant="outline" size="sm" class="pointer-coarse:h-11" disabled={saving} onclick={() => void again()} data-testid="workflow-drain-retry">{copy.retry}</Button>
    </div>
  {/if}
</section>
