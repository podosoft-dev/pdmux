<script lang="ts">
  import InfoHint from "./info-hint.svelte";
  /**
   * The fleet's own settings — cadence, stored history, caps, lists, and the sweep.
   *
   * WHY IT IS IN THE PRODUCT SHELL AND NOT THE ADMIN CONSOLE. These settings are
   * per-FLEET, not per-installation: the API files every one of them under the scope
   * `resolveScopeId(session)` answers (an organization, or `personal:<userId>` when
   * there is none), so two accounts on the same server legitimately hold different
   * values. `/admin/*` is where an administrator configures the INSTALL — SMTP,
   * providers, sign-up approval — and putting a per-scope document there would say it
   * was one document. It belongs beside `/hosts`, which is scoped the same way and is
   * the screen these numbers are actually about.
   *
   * ⚠ EVERY FIELD CARRIES ITS CONSEQUENCE, not just its name. A number with nothing
   * attached is a number people guess at, and each of these is spent on somebody
   * else's machine: a heartbeat is traffic per host, a metric step is ~17k rows a day,
   * a git interval is a repository walk. The reasoning is the API's own field comments,
   * moved onto the screen through i18n rather than left where only a reader of the
   * server source would find it.
   *
   * ⚠ AND ONE OF THEM DELETES MACHINES. `staleHostRetentionDays` is drawn apart from
   * everything above it, says what is lost by cascade, and cannot be armed without a
   * typed confirmation that names the hosts it would take. `0` is off and turning it
   * off is deliberately NOT gated — a control that is harder to switch off than on is
   * the wrong way round.
   */
  import VmProvidersCard from "#lib/vm/vm-providers-card.svelte";
  import { onMount, untrack } from "svelte";
  import { MORE_ASIDE, watchMoreAside } from "#lib/dashboard/more-below.js";
  import { useSettings } from "#lib/settings/settings-state.svelte.js";
  import { invalidateAll, replaceState } from "$app/navigation";
  import { page } from "$app/state";
  import { toast } from "svelte-sonner";
  import TriangleAlertIcon from "@lucide/svelte/icons/triangle-alert";
  import * as Alert from "#lib/components/ui/alert/index.js";
  import * as Card from "#lib/components/ui/card/index.js";
  import * as Tabs from "#lib/components/ui/tabs/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import ConfirmDialog from "#lib/dashboard/components/confirm-dialog.svelte";
  import NotesKeptHint from "#lib/notes/components/notes-kept-hint.svelte";
  import CloudflareIntegrationCard from "#lib/dashboard/components/cloudflare-integration-card.svelte";
  import { errorCode, fleetApi } from "#lib/dashboard/api.js";
  import {
    FLEET_FIELD_GROUPS,
    FLEET_NUMBER_BOUNDS,
    type FieldError,
    type FleetDraft,
    type FleetGroup,
    type FleetGroupId,
    type FleetListKey,
    type FleetNumberKey,
    type SweepCandidate,
    armsHostSweep,
    draftFrom,
    hostsPastWindow,
    reviewDraft,
    savedNumber,
  } from "#lib/dashboard/fleet-settings.js";
  import type { HostView, FleetSettingsView } from "#lib/dashboard/types.js";
  import type { SettingsTarget } from "#lib/dashboard/api.js";

  let { data, target = "local", serverFeatures = true, hosts }: {
    data: { fleet: FleetSettingsView; fleetOk: boolean; canManage: boolean };
    target?: SettingsTarget;
    serverFeatures?: boolean;
    hosts: HostView[];
  } = $props();
  const settings = useSettings();
  let tabStrip = $state<HTMLElement | null>(null);
  $effect(() => (tabStrip ? watchMoreAside(tabStrip) : undefined));
  const i18n = getI18n();
  /**
   * What the server last said, and what is being typed over it.
   *
   * `untrack` because the loader re-runs on a locale switch and after every save: a
   * reactive seed would throw away half-typed edits the moment anything invalidated.
   * The save path replaces both from the PUT's own answer, which is the only thing
   * that should ever move them.
   */
  let saved = $state<FleetSettingsView>(untrack(() => data.fleet));
  let draft = $state<FleetDraft>(untrack(() => draftFrom(data.fleet)));
  let saving = $state(false);

  const review = $derived(reviewDraft(saved, draft));
  const invalid = $derived(Object.keys(review.errors).length > 0);
  const dirty = $derived(Object.keys(review.patch).length > 0);

  /**
   * Nothing may be written when we could not read.
   *
   * `fleetOk: false` means the loader fell back to the shipped defaults, and a form
   * seeded from them looks exactly like a form seeded from the operator's values —
   * pressing Save would write defaults over settings nobody chose to change. The other
   * half of the gate is `canManage`, which the API answers because the rule needs the
   * active organization; the screen draws no control that would earn a 403.
   */
  const blocked = $derived(!data.canManage || !data.fleetOk);
  const canSave = $derived(!blocked && dirty && !invalid && !saving);


  /** Every group but the sweep — that one is drawn apart, at the bottom. */
  // The sweep and the access group are drawn by hand below: one deletes machines and
  // the other decides who can reach all of them, so neither is "another field".
  /**
   * The page in tabs, each one kind of decision — on one page, fourteen fields, two
   * integrations and the sweep read as one long form.
   *
   * ⚠ THE DRAFT SPANS THE TABS. A change made on one is kept while another is open, and
   * Save sends them together — so a tab whose field needs fixing is marked: the field is out
   * of sight, and Save is disabled because of it. The tab is in the address (`?tab=`), so a
   * screen can link to the integrations directly.
   */
  type FleetTab = "collection" | "limits" | "access" | "automation" | "integrations" | "sweep";
  const TAB_GROUPS: Record<FleetTab, FleetGroupId[]> = {
    collection: ["cadence", "history"],
    limits: ["caps", "lists"],
    access: ["access"],
    // Its own tab, not under CLI tokens: it is the emergency stop for workflows and
    // tools alike, and where a person looks for it is "automation".
    automation: ["automation"],
    integrations: [],
    sweep: ["sweep"],
  };
  const isTab = (value: string | null): value is FleetTab => value !== null && value in TAB_GROUPS;
  const tabs = $derived((Object.keys(TAB_GROUPS) as FleetTab[]).filter((id) => id !== "integrations" || serverFeatures));
  const requestedTab = untrack(() => page.url.searchParams.get("tab"));
  let chosenTab = $state<FleetTab>(isTab(requestedTab) ? requestedTab : "collection");
  const tab = $derived(tabs.includes(chosenTab) ? chosenTab : "collection");
  $effect(() => {
    const requested = page.url.searchParams.get("tab");
    if (isTab(requested)) chosenTab = requested;
  });

  function chooseTab(value: string): void {
    if (!isTab(value)) return;
    chosenTab = value;
    const url = new URL(page.url.href);
    url.searchParams.set("tab", value);
    replaceState(url, page.state);
  }

  function tabInvalid(id: FleetTab): boolean {
    return FLEET_FIELD_GROUPS
      .filter((group) => TAB_GROUPS[id].includes(group.id))
      .some((group) => group.keys.some((key) => (review.errors as Record<string, unknown>)[key] !== undefined));
  }
  const SWEEP_KEY = "staleHostRetentionDays";

  // Split by kind rather than branching inside the loop: `filter` with a type predicate
  // narrows, so the number fields can look up their own bounds without a cast. The
  // groups are homogeneous anyway, so this also preserves the declared order.
  function numberKeysOf(group: FleetGroup): FleetNumberKey[] {
    return group.keys.filter(
      (key): key is FleetNumberKey => key !== "gitRoots" && key !== "usageProviders",
    );
  }

  function listKeysOf(group: FleetGroup): FleetListKey[] {
    return group.keys.filter(
      (key): key is FleetListKey => key === "gitRoots" || key === "usageProviders",
    );
  }

  function errorText(key: FleetNumberKey, reason: FieldError): string {
    if (reason === "required") return i18n.t.dash.fleet.error.required;
    if (reason === "integer") return i18n.t.dash.fleet.error.integer;
    const bounds = FLEET_NUMBER_BOUNDS[key];
    return fmt(i18n.t.dash.fleet.error.range, { min: bounds.min, max: bounds.max });
  }

  function message(cause: unknown): string {
    const code = errorCode(cause);
    if (code === "FORBIDDEN") return i18n.t.dash.error.forbidden;
    if (code === "NETWORK_ERROR") return i18n.t.dash.error.offline;
    return i18n.t.dash.error.generic;
  }

  // --- the sweep gate -------------------------------------------------------
  let sweepOpen = $state(false);
  let sweepDays = $state(0);
  let sweepAtRisk = $state<SweepCandidate[]>([]);

  /** What the field says right now, for the note under it — 0 while it is unreadable. */
  const sweepValue = $derived(review.patch[SWEEP_KEY] ?? savedNumber(saved, SWEEP_KEY));

  /**
   * Save, unless this save arms the sweep — then ask first.
   *
   * The at-risk list is computed HERE rather than in a `$derived`: it is a snapshot of
   * a fleet that keeps polling, and the dialog must show the machines it named when it
   * opened rather than a list that shifts under the confirmation.
   */
  let finishSweep: ((saved: boolean) => void) | undefined;
  onMount(() => {
    const unregister = settings?.register(`fleet:${target}`, {
      get dirty() { return dirty; },
      get valid() { return !blocked && !invalid; },
      get busy() { return saving; },
      reset() { draft = draftFrom(saved); },
      save: requestSave,
    });
    return () => { unregister?.(); finishSweep?.(false); finishSweep = undefined; };
  });
  $effect(() => { if (!sweepOpen && finishSweep) { finishSweep(false); finishSweep = undefined; } });

  async function requestSave(): Promise<boolean> {
    if (!canSave) return !dirty;
    const next = review.patch[SWEEP_KEY];
    if (next !== undefined && armsHostSweep(savedNumber(saved, SWEEP_KEY), next)) {
      sweepDays = next;
      sweepAtRisk = hostsPastWindow(hosts, next, Date.now());
      sweepOpen = true;
      return new Promise(resolve => { finishSweep = resolve; });
    }
    return commit();
  }

  async function commit(): Promise<boolean> {
    saving = true;
    try {
      const next = await fleetApi.updateSettings(review.patch, target);
      saved = next;
      draft = draftFrom(next);
      toast.success(i18n.t.dash.fleet.saved);
      // The shell's loader carries these settings to the screens that react to them —
      // `/hosts` draws its removal warnings from `staleHostRetentionDays`. A
      // client-side navigation does not re-run a layout load on its own, so without
      // this the list would keep warning by the old window until a full reload.
      await invalidateAll();
      finishSweep?.(true); finishSweep = undefined;
      return true;
    } catch (cause: unknown) {
      toast.error(message(cause));
      finishSweep?.(false); finishSweep = undefined;
      return false;
    } finally {
      saving = false;
    }
  }
</script>

  {#if !data.fleetOk}
    <Alert.Root variant="destructive" data-testid="fleet-unavailable">
      <TriangleAlertIcon aria-hidden="true" />
      <Alert.Description>{i18n.t.dash.fleet.unavailable}</Alert.Description>
    </Alert.Root>
  {:else if !data.canManage}
    <Alert.Root data-testid="fleet-readonly">
      <Alert.Description>{i18n.t.dash.fleet.readOnly}</Alert.Description>
    </Alert.Root>
  {/if}

  <Tabs.Root value={tab} onValueChange={chooseTab} class="flex flex-none flex-col gap-4" data-testid="fleet-tabs">
    <!-- One line that scrolls sideways, its end faded while more is to the right: wrapped onto two
         or three lines it pushed the settings off a phone's first screen (2026-12 review). -->
    <Tabs.List
      bind:ref={tabStrip}
      class="h-auto max-w-full justify-start overflow-x-auto [scrollbar-width:none] {MORE_ASIDE} [&>*]:shrink-0"
      aria-label={i18n.t.dash.fleet.title}
      data-testid="fleet-tab-strip"
    >
      {#each tabs as id (id)}
        <Tabs.Trigger value={id} class="h-8 flex-none pointer-coarse:h-11" data-testid={`fleet-tab-${id}`}>
          {i18n.t.dash.fleet.tabs[id]}
          {#if tabInvalid(id)}
            <span class="bg-destructive size-1.5 rounded-full" role="img" aria-label={i18n.t.dash.fleet.tabs.invalid} title={i18n.t.dash.fleet.tabs.invalid} data-testid={`fleet-tab-invalid-${id}`}></span>
          {/if}
        </Tabs.Trigger>
      {/each}
    </Tabs.List>
    <Tabs.Content value="collection" class="flex flex-none flex-col gap-4">{@render groups(TAB_GROUPS.collection)}{@render updatesCard()}{@render hooksCard()}</Tabs.Content>
    <Tabs.Content value="limits" class="flex flex-none flex-col gap-4">{@render groups(TAB_GROUPS.limits)}</Tabs.Content>
    <Tabs.Content value="access" class="flex flex-none flex-col gap-4">{@render accessCard()}</Tabs.Content>
    <Tabs.Content value="automation" class="flex flex-none flex-col gap-4">{@render automationCard()}</Tabs.Content>
    {#if serverFeatures}
      <Tabs.Content value="integrations" class="flex flex-none flex-col gap-4">
        <CloudflareIntegrationCard canManage={data.canManage} {target} />
        <!-- Only for this server: the desktop app does not hold provider credentials. -->
        {#if target === "local"}<VmProvidersCard canManage={data.canManage} />{/if}
      </Tabs.Content>
    {/if}
    <Tabs.Content value="sweep" class="flex flex-none flex-col gap-4">{@render sweepCard()}</Tabs.Content>
  </Tabs.Root>

{#snippet groups(ids: FleetGroupId[])}
  {#each FLEET_FIELD_GROUPS.filter((group) => ids.includes(group.id)) as group (group.id)}
    <Card.Root class="shrink-0" data-testid={`fleet-group-${group.id}`}>
      <Card.Header>
        <Card.Title class="flex items-center gap-1">{i18n.t.dash.fleet.group[group.id].title}<InfoHint label={i18n.t.dash.fleet.group[group.id].title} text={i18n.t.dash.fleet.group[group.id].blurb} /></Card.Title>
      </Card.Header>
      <Card.Content class="grid gap-5">
        {#each numberKeysOf(group) as key (key)}
          {@render numberField(key)}
        {/each}
        {#each listKeysOf(group) as key (key)}
          {@render listField(key)}
        {/each}
      </Card.Content>
    </Card.Root>
  {/each}
{/snippet}

{#snippet accessCard()}
  <!--
    FLEET-WIDE CLI TOKENS.

    Drawn apart for the same reason the sweep is: every setting in the cards above
    changes what is collected or how long it is kept, and this one decides whether a
    credential exists that reaches EVERY machine here at once — including hosts a
    colleague registered.

    ⚠ THE WARNING IS THE POINT OF THE CARD. "Off" reading as "revoked" is the
    misunderstanding that costs somebody a credential they believed was dead, so the
    screen says plainly that turning it off stops tokens working and does not destroy
    them.
  -->
  <Card.Root class="shrink-0" data-testid="fleet-group-access">
    <Card.Header>
      <Card.Title class="flex items-center gap-1">{i18n.t.dash.fleet.group.access.title}<InfoHint label={i18n.t.dash.fleet.group.access.title} text={i18n.t.dash.fleet.group.access.blurb} /></Card.Title>
    </Card.Header>
    <Card.Content class="grid gap-3">
      <div class="flex items-start gap-1"><label class="flex items-start gap-3 text-sm pointer-coarse:min-h-11">
        <input
          type="checkbox"
          class="border-input mt-0.5 size-4 rounded"
          checked={draft.mcpUserTokens === "true"}
          disabled={blocked}
          data-testid="fleet-mcp-user-tokens"
          onchange={(event) => (draft.mcpUserTokens = String(event.currentTarget.checked))}
        />
        <span>
          <span class="font-medium">{i18n.t.dash.fleet.field.mcpUserTokens.label}</span>
        </span>
      </label><InfoHint label={i18n.t.dash.fleet.field.mcpUserTokens.label} text={i18n.t.dash.fleet.field.mcpUserTokens.hint} /></div>
    </Card.Content>
  </Card.Root>
{/snippet}

<!-- A switch of its own: it decides whether the server restarts agents, not how they collect. -->
{#snippet updatesCard()}
  <Card.Root class="shrink-0" data-testid="fleet-group-updates">
    <Card.Header>
      <Card.Title class="flex items-center gap-1">{i18n.t.dash.fleet.group.updates.title}<InfoHint label={i18n.t.dash.fleet.group.updates.title} text={i18n.t.dash.fleet.group.updates.blurb} /></Card.Title>
    </Card.Header>
    <Card.Content class="grid gap-3">
      <div class="flex items-start gap-1"><label class="flex items-start gap-3 text-sm pointer-coarse:min-h-11">
        <input
          type="checkbox"
          class="border-input mt-0.5 size-4 rounded"
          checked={draft.agentAutoUpdate === "true"}
          disabled={blocked}
          data-testid="fleet-agent-auto-update"
          onchange={(event) => (draft.agentAutoUpdate = String(event.currentTarget.checked))}
        />
        <span>
          <span class="font-medium">{i18n.t.dash.fleet.field.agentAutoUpdate.label}</span>
        </span>
      </label><InfoHint label={i18n.t.dash.fleet.field.agentAutoUpdate.label} text={i18n.t.dash.fleet.field.agentAutoUpdate.hint} /></div>
    </Card.Content>
  </Card.Root>
{/snippet}

{#snippet hooksCard()}
  <Card.Root class="shrink-0" data-testid="fleet-group-hooks">
    <Card.Header>
      <Card.Title class="flex items-center gap-1">{i18n.t.dash.fleet.group.hooks.title}<InfoHint label={i18n.t.dash.fleet.group.hooks.title} text={i18n.t.dash.fleet.group.hooks.blurb} /></Card.Title>
    </Card.Header>
    <Card.Content class="grid gap-3">
      <div class="flex items-start gap-1"><label class="flex items-start gap-3 text-sm pointer-coarse:min-h-11">
        <input
          type="checkbox"
          class="border-input mt-0.5 size-4 rounded"
          checked={draft.agentHooks === "true"}
          disabled={blocked}
          data-testid="fleet-agent-hooks"
          onchange={(event) => (draft.agentHooks = String(event.currentTarget.checked))}
        />
        <span>
          <span class="font-medium">{i18n.t.dash.fleet.field.agentHooks.label}</span>
        </span>
      </label><InfoHint label={i18n.t.dash.fleet.field.agentHooks.label} text={i18n.t.dash.fleet.field.agentHooks.hint} /></div>
    </Card.Content>
  </Card.Root>
{/snippet}

{#snippet automationCard()}
  <Card.Root class="shrink-0" data-testid="fleet-group-automation">
    <Card.Header>
      <Card.Title class="flex items-center gap-1">{i18n.t.dash.fleet.group.automation.title}<InfoHint label={i18n.t.dash.fleet.group.automation.title} text={i18n.t.dash.fleet.group.automation.blurb} /></Card.Title>
    </Card.Header>
    <Card.Content class="grid gap-3">
      {#if saved.automatedInputDefault !== undefined}
        <div class="flex items-start gap-1"><label class="flex items-start gap-3 text-sm pointer-coarse:min-h-11">
          <input
            type="checkbox"
            class="border-input mt-0.5 size-4 rounded"
            checked={draft.automatedInputDefault === "true"}
            disabled={blocked}
            data-testid="fleet-automated-input-default"
            onchange={(event) => (draft.automatedInputDefault = String(event.currentTarget.checked))}
          />
          <span>
            <span class="font-medium">{i18n.t.dash.fleet.field.automatedInputDefault.label}</span>
          </span>
        </label><InfoHint label={i18n.t.dash.fleet.field.automatedInputDefault.label} text={i18n.t.dash.fleet.field.automatedInputDefault.hint} /></div>
      {/if}
      {#if saved.wakeOnNotesDefault !== undefined}
        <div class="flex items-start gap-1"><label class="flex items-start gap-3 text-sm pointer-coarse:min-h-11">
          <input
            type="checkbox"
            class="border-input mt-0.5 size-4 rounded"
            checked={draft.wakeOnNotesDefault === "true"}
            disabled={blocked}
            data-testid="fleet-wake-on-notes-default"
            onchange={(event) => (draft.wakeOnNotesDefault = String(event.currentTarget.checked))}
          />
          <span>
            <span class="font-medium">{i18n.t.dash.fleet.field.wakeOnNotesDefault.label}</span>
          </span>
        </label><InfoHint label={i18n.t.dash.fleet.field.wakeOnNotesDefault.label} text={i18n.t.dash.fleet.field.wakeOnNotesDefault.hint} /></div>
      {/if}
      <div class="flex items-start gap-1"><label class="flex items-start gap-3 text-sm pointer-coarse:min-h-11">
        <input
          type="checkbox"
          class="border-input mt-0.5 size-4 rounded"
          checked={draft.automationPaused === "true"}
          disabled={blocked}
          data-testid="fleet-automation-paused"
          onchange={(event) => (draft.automationPaused = String(event.currentTarget.checked))}
        />
        <span>
          <span class="font-medium">{i18n.t.dash.fleet.field.automationPaused.label}</span>
        </span>
      </label><InfoHint label={i18n.t.dash.fleet.field.automationPaused.label} text={i18n.t.dash.fleet.field.automationPaused.hint} /></div>
    </Card.Content>
  </Card.Root>
{/snippet}

{#snippet sweepCard()}
  <!--
    THE SWEEP, APART FROM EVERYTHING ABOVE IT.

    Not a styling flourish: every other setting on this page changes what is collected
    or how long a row is kept, and this one DELETES THE HOST — with its agent tokens,
    its enrollment codes, its services and its history, by cascade. Sitting it beside
    `metricRetentionDays` would say the two were the same kind of number. The border and
    the icon are the same signal the delete dialogs in this product use.
  -->
  <Card.Root class="border-destructive/50 shrink-0" data-testid="fleet-group-sweep">
    <Card.Header>
      <Card.Title class="flex items-center gap-2">
        <TriangleAlertIcon class="text-status-danger size-4" aria-hidden="true" />
        {i18n.t.dash.fleet.group.sweep.title}
        <InfoHint label={i18n.t.dash.fleet.group.sweep.title} text={i18n.t.dash.fleet.group.sweep.blurb} />
      </Card.Title>
    </Card.Header>
    <Card.Content class="grid gap-3">
      {@render numberField(SWEEP_KEY)}
      <p class="text-muted-foreground text-xs" data-testid="fleet-sweep-state">
        {sweepValue > 0 ? i18n.t.dash.fleet.sweep.onNote : i18n.t.dash.fleet.sweep.offNote}
      </p>
    </Card.Content>
  </Card.Root>
{/snippet}

  <!-- Sticky inside this column, not the page: fourteen fields is more than one screen,
       and a Save that scrolled away would be found by scrolling back past every field
       the operator had just decided about. The column is the scroller (see above), so
       `bottom-0` pins to its edge rather than the viewport's. -->
  <!-- Standalone integrations save themselves; the shared modal owns its footer. -->
  {#if !settings && (tab !== "integrations" || dirty)}
  <div class="bg-background sticky bottom-0 -mx-6 -mb-6 flex items-center gap-2 border-t px-6 py-3">
    <Button class="tap-target" disabled={!canSave} data-testid="fleet-save" onclick={requestSave}>
      {saving ? i18n.t.dash.fleet.saving : i18n.t.dash.fleet.save}
    </Button>
    <Button class="tap-target"
      variant="ghost"
      disabled={!dirty || saving}
      data-testid="fleet-reset"
      onclick={() => (draft = draftFrom(saved))}
    >
      {i18n.t.dash.fleet.reset}
    </Button>
  </div>
  {/if}

{#snippet numberField(key: FleetNumberKey)}
  {@const bounds = FLEET_NUMBER_BOUNDS[key]}
  {@const reason = review.errors[key]}
  <div class="grid gap-1">
    <div class="flex items-center gap-1"><Label for={`fleet-${key}`}>{i18n.t.dash.fleet.field[key].label}</Label><InfoHint label={i18n.t.dash.fleet.field[key].label} text={i18n.t.dash.fleet.field[key].why} /></div>
    <div class="flex flex-wrap items-center gap-2">
      <!-- `type="text"` with a numeric keypad hint, NOT `type="number"`: a number input
           hands back an empty string for anything it considers unparsable, so "12x"
           would arrive here as "" and be reported as a missing value rather than as the
           thing that was actually typed. The bounds are enforced by `parseNumberField`,
           which is where they can be tested. -->
      <Input
        id={`fleet-${key}`}
        type="text"
        inputmode="numeric"
        class="tap-target max-w-40"
        bind:value={draft[key]}
        disabled={blocked}
        aria-invalid={reason === undefined ? undefined : "true"}
        aria-describedby={`fleet-${key}-bounds`}
        data-testid={`fleet-field-${key}`}
      />
      <span class="text-muted-foreground text-xs" id={`fleet-${key}-bounds`} data-testid={`fleet-bounds-${key}`}>
        {fmt(i18n.t.dash.fleet.bounds, { min: bounds.min, max: bounds.max })}
      </span>
    </div>
    {#if reason !== undefined}
      <!-- Beside the field, before the request. The API would answer 400 for the same
           value, but a toast that says "something went wrong" three fields away from
           the one that is wrong is not a message about this field. -->
      <p class="text-status-danger text-xs" data-testid={`fleet-error-${key}`}>{errorText(key, reason)}</p>
    {/if}
    {#if key === "sessionNoteRetentionDays" && reason === undefined}
      <NotesKeptHint typed={draft[key]} saved={savedNumber(saved, key)} />
    {/if}
  </div>
{/snippet}

{#snippet listField(key: FleetListKey)}
  <div class="grid gap-1">
    <div class="flex items-center gap-1"><Label for={`fleet-${key}`}>{i18n.t.dash.fleet.field[key].label}</Label><InfoHint label={i18n.t.dash.fleet.field[key].label} text={`${i18n.t.dash.fleet.field[key].why}\n${i18n.t.dash.fleet.listHint}`} /></div>
    <Input class="tap-target"
      id={`fleet-${key}`}
      bind:value={draft[key]}
      disabled={blocked}
      data-testid={`fleet-field-${key}`}
    />
  </div>
{/snippet}

<!-- Arming the sweep is the one save on this page that destroys something, so it takes
     the product's own typing gate. What can be got wrong here is the NUMBER OF DAYS —
     the same reasoning as the bulk delete, which retypes a count — so that is what is
     typed, above a list of the machines this window would take today. -->
<ConfirmDialog
  bind:open={sweepOpen}
  title={i18n.t.dash.fleet.sweep.armTitle}
  warning={i18n.t.dash.fleet.sweep.armWarning}
  label={String(sweepDays)}
  confirmLabel={i18n.t.dash.fleet.sweep.armConfirm}
  testId="fleet-sweep-confirm"
  details={sweepDetails}
  onConfirm={commit}
/>

{#snippet sweepDetails()}
  {#if sweepAtRisk.length > 0}
    <p data-testid="fleet-sweep-at-risk">
      {fmt(i18n.t.dash.fleet.sweep.atRisk, { count: sweepAtRisk.length, days: sweepDays })}
    </p>
    <ul class="mt-1 list-disc ps-5">
      {#each sweepAtRisk as host (host.id)}
        <li data-testid={`fleet-sweep-host-${host.label}`}>{host.label}</li>
      {/each}
    </ul>
  {:else}
    <p data-testid="fleet-sweep-at-risk-none">
      {fmt(i18n.t.dash.fleet.sweep.atRiskNone, { days: sweepDays })}
    </p>
  {/if}
  <p class="text-muted-foreground mt-2">{fmt(i18n.t.dash.fleet.sweep.typeDays, { days: sweepDays })}</p>
{/snippet}
