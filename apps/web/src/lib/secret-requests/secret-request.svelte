<script lang="ts">
  /**
   * One secret request: where the value will go, then the field for it. Everything about it that somebody else wrote,
   * a person or an AI, is drawn as text.
   *
   * ⚠ A workflow's webhook goes the other way: a button instead of a field, and the answer is shown once.
   */
  import { HOST_CREDENTIAL_LIMITS, type NewWebhook, type SecretRequestChoices, type SecretRequestField } from "@pdmux/core";
  import ChevronDownIcon from "@lucide/svelte/icons/chevron-down";
  import TriangleAlertIcon from "@lucide/svelte/icons/triangle-alert";
  import { onMount, tick, untrack } from "svelte";
  import { beforeNavigate } from "$app/navigation";
  import SelectName from "#lib/components/select-name.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Card from "#lib/components/ui/card/index.js";
  import { Checkbox } from "#lib/components/ui/checkbox/index.js";
  import * as Collapsible from "#lib/components/ui/collapsible/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import { Progress } from "#lib/components/ui/progress/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import { Textarea } from "#lib/components/ui/textarea/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { site } from "#lib/site.svelte.js";
  import { channelName, requestFacts, type Fact } from "./facts.js";
  import HostList from "./host-list.svelte";
  import NewWebhookShown from "./new-webhook.svelte";
  import { canSave, keptWebhook, readChoices, readSecretRequest, storeSecretValue, type ReadOutcome, type StoreOutcome } from "./request.js";
  import { deadline, shortTime, shownAddress } from "./shown.js";

  let { requestId, initial }: { requestId: string; initial: ReadOutcome } = $props();
  const i18n = getI18n();
  const words = $derived(i18n.t.secretRequest);

  /** The longest a VM provider takes to try a secret. */
  const TRY_SECONDS = 15;

  let outcome = $state.raw<ReadOutcome>(untrack(() => initial));
  const view = $derived(outcome.kind === "request" ? outcome.view : null);

  /** Nothing can be typed or sent before the page's code runs: an earlier press would be the browser's own form. */
  let ready = $state(false);
  let busy = $state(false);
  let values = $state<Record<string, string>>({});
  /** What the Cloudflare token can reach. While it is there, `values.apiToken` is held by the open form and nowhere else. */
  let choices = $state.raw<SecretRequestChoices | null>(null);
  let webhook = $state.raw<NewWebhook | null>(null);
  let confirmed = $state(false);
  let failure = $state.raw<StoreOutcome | null>(null);
  let replaced = $state(false);
  /** What was just typed or pressed came after another had ended the request. */
  let late = $state(false);
  let detailsOpen = $state(false);
  let now = $state(Date.now());
  let tried = $state(0);

  const time = (value: string): string => shortTime(value, now, i18n.locale, site.value.timezone);

  const forget = (): void => {
    values = {};
    choices = null;
  };

  onMount(() => {
    ready = true;
    // The minutes left are counted again while the page stays open.
    const clock = setInterval(() => (now = Date.now()), 10_000);
    return () => clearInterval(clock);
  });

  // What a press made cannot be had again, so leaving asks first. `leave` is the browser's own question.
  beforeNavigate((navigation) => {
    if (!webhook) return;
    if (navigation.type === "leave" || !window.confirm(words.webhook.leave)) navigation.cancel();
  });

  // A request that runs out while the page is open says so, by the server's word.
  $effect(() => {
    if (!view || view.state !== "waiting") return;
    const left = Date.parse(view.expiresAt) - Date.now();
    // A clock ahead of the server's must not ask again and again.
    if (left <= 0) return;
    const timer = setTimeout(() => void reread(), left + 1000);
    return () => clearTimeout(timer);
  });

  const trying = $derived(busy && view?.kind === "vm-provider");
  $effect(() => {
    if (!trying) return;
    tried = 0;
    const timer = setInterval(() => (tried += 1), 1000);
    return () => clearInterval(timer);
  });

  /** What the person looked at is not so any more: nothing typed or confirmed for it counts, and all of it is in the open. */
  async function lookAgain(): Promise<void> {
    forget();
    confirmed = false;
    detailsOpen = true;
    failure = { kind: "changed" };
    await tick();
    document.querySelector("[data-testid=secret-changed]")?.scrollIntoView({ block: "center" });
  }

  async function reread(): Promise<ReadOutcome> {
    const shown = view?.digest;
    const next = await readSecretRequest(fetch, requestId);
    // The server not answering takes nothing off the page.
    if (next.kind !== "unreachable" || outcome.kind !== "request") outcome = next;
    if (next.kind === "request" && next.view.state !== "waiting") forget();
    else if (next.kind === "request" && shown !== undefined && next.view.digest !== shown) await lookAgain();
    return next;
  }

  /** What the page shows after a value, or a token for its choices, was not taken or was stored. */
  async function settle(answer: StoreOutcome): Promise<void> {
    if (!view) return;
    switch (answer.kind) {
      case "stored":
        replaced = answer.stored.replaced;
        outcome = { kind: "request", view: { ...view, state: "stored", replaces: false, endedAt: answer.stored.storedAt } };
        break;
      case "closed": {
        const closed: ReadOutcome = { kind: "request", view: { ...view, state: answer.state, replaces: false, endedAt: null } };
        if (answer.state !== "stored") {
          outcome = closed;
          break;
        }
        late = true;
        // The refusal has no time: the request has it.
        const after = await readSecretRequest(fetch, requestId);
        outcome = after.kind === "request" && after.view.state === "stored" ? after : closed;
        break;
      }
      case "not-found":
      case "person-required":
      case "not-admin":
      case "server-admin":
      case "signed-out":
      case "unavailable":
        outcome = { kind: answer.kind };
        break;
      case "unreachable": {
        // Whether it arrived is not known, so ask.
        const shown = view.digest;
        const after = await reread();
        if (after.kind !== "request") failure = answer;
        else if (after.view.state !== "waiting") failure = null;
        else if (after.view.digest === shown) failure = { kind: "refresh" };
        break;
      }
      case "changed":
        if ((await reread()).kind !== "request" || view.state === "waiting") await lookAgain();
        break;
      case "refresh":
      case "unconfirmed":
        failure = answer;
        await reread();
        break;
      default:
        failure = answer;
        // Which host is full is in the request as it is read again.
        if (answer.kind === "refused" && answer.refusal === "credentialLimit") await reread();
    }
  }

  async function save(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (!view || busy) return;
    if (choosing) return next();
    if (!canSave(view, values, confirmed) || domainWrong || stopped) return;
    busy = true;
    failure = null;
    const sent = Object.fromEntries(view.fields.map((field) => [field.name, values[field.name] ?? ""]));
    const answer = await storeSecretValue(fetch, view, sent, view.addressCheck === "not-official" && confirmed);
    forget();
    webhook = keptWebhook(webhook, answer);
    await settle(answer);
    busy = false;
  }

  /** The first step of a Cloudflare connection: what the token can reach. Nothing is stored. */
  async function next(): Promise<void> {
    const token = values.apiToken ?? "";
    if (token === "") return;
    busy = true;
    failure = null;
    const answer = await readChoices(fetch, requestId, { apiToken: token });
    if (answer.kind === "choices") {
      choices = answer.choices;
      if (answer.choices.zones.length === 1) chooseZone(answer.choices.zones[0]!.id);
    } else {
      forget();
      await settle(answer);
    }
    busy = false;
  }

  /** The policies of the chosen zone's account, and the zone's name to start the base domain from. */
  function chooseZone(id: string): void {
    const chosen = choices?.zones.find((one) => one.id === id);
    const own = choices?.policies.filter((policy) => policy.accountId === chosen?.accountId) ?? [];
    values = { ...values, zoneId: id, baseDomain: chosen?.name ?? "", accessPolicyId: own.length === 1 ? own[0]!.id : "" };
  }

  /** ⚠ One host at its limit and nothing is stored for any of them (`CREDENTIAL_LIMIT`): said before anything is typed. */
  const fullHosts = $derived(view?.detail.kind === "host-credential" ? view.detail.hosts.filter((host) => host.full).map((host) => host.label) : []);
  const stopped = $derived(fullHosts.length > 0);

  const choosing = $derived(view?.detail.kind === "cloudflare-token" && choices === null);
  const zone = $derived(choices?.zones.find((one) => one.id === values.zoneId) ?? null);
  const policies = $derived(choices?.policies.filter((policy) => policy.accountId === zone?.accountId) ?? []);
  const domainWrong = $derived.by((): boolean => {
    const domain = (values.baseDomain ?? "").trim().toLowerCase();
    if (!zone || domain === "") return false;
    return domain !== zone.name && !domain.endsWith(`.${zone.name}`);
  });

  /** The fields drawn now: a Cloudflare connection asks for its token first and for the rest afterwards. */
  const fields = $derived.by((): SecretRequestField[] => {
    if (!view) return [];
    if (view.detail.kind !== "cloudflare-token") return view.fields;
    return view.fields.filter((field) => (field.name === "apiToken") === (choices === null));
  });

  /** What the disabled button waits for, by the id of the text that says it. */
  const blockedBy = $derived.by((): string | undefined => {
    if (!view) return undefined;
    if (stopped) return "secret-full";
    if (view.addressCheck === "not-official" && !confirmed) return "secret-confirm-text";
    const empty = fields.find((field) => (values[field.name] ?? "") === "");
    if (empty) return `secret-label-${empty.name}`;
    return domainWrong ? "secret-domain-rule" : undefined;
  });

  const endText = $derived.by((): string => {
    if (!view || view.state === "waiting") return "";
    const at = view.endedAt ? time(view.endedAt) : "";
    if (late && view.state === "stored") {
      if (view.kind === "workflow-webhook") return at ? fmt(words.webhook.madeBefore, { time: at }) : words.webhook.madeBeforeNoTime;
      return at ? fmt(words.state.notSaved, { time: at }) : words.state.notSavedNoTime;
    }
    if (view.kind === "workflow-webhook") {
      if (view.state === "stored") return webhook ? fmt(words.webhook.made, { time: at }) : words.webhook.lost;
      if (view.state === "address-changed") return words.stateBy.webhookChanged;
    }
    if (view.kind === "host-credential" && view.state === "address-changed") return words.stateBy.hostsChanged;
    if (view.state === "stored") return fmt(replaced ? words.state.storedReplaced : words.state.stored, { time: at });
    return words.state[view.state];
  });

  const failureText = $derived.by((): string => {
    if (!failure) return "";
    const made = view?.kind === "workflow-webhook";
    if (failure.kind === "value") {
      if (failure.problem === "characters" && view?.kind !== "http-connection-header") return words.value["characters-stored"];
      return words.value[failure.problem];
    }
    // Said above the address, where the person has to look.
    if (failure.kind === "changed") return "";
    if (failure.kind === "unconfirmed") return words.failure.unconfirmed;
    if (failure.kind === "connection") return words.failure.connection;
    if (failure.kind === "invalid") return words.failure.invalid;
    if (failure.kind === "refused") return words.failure[failure.refusal];
    if (failure.kind === "limit") return words.problem.limit;
    if (failure.kind === "refresh") return made ? words.failure.notMade : words.failure.notStored;
    return made ? words.failure.unsureMade : words.failure.unsure;
  });

  const problemText = $derived(
    outcome.kind === "request"
      ? ""
      : {
          "not-found": words.problem.notFound,
          "person-required": words.problem.personRequired,
          "not-admin": words.problem.notAdmin,
          "server-admin": words.problem.serverAdmin,
          "signed-out": words.problem.signedOut,
          limit: words.problem.limit,
          unavailable: words.problem.unavailable,
          unreachable: words.problem.unreachable,
        }[outcome.kind],
  );

  const service = $derived(view?.detail.kind === "http-connection-header" && view.detail.connection?.kind === "github" ? "GitHub" : "Jira");
  const bearer = $derived(view?.detail.kind === "http-connection-header" && view.detail.format === "bearer");
  const facts = $derived(view ? requestFacts(view, i18n.t, time) : { main: [], more: [] });
  const title = $derived(view?.kind === "workflow-webhook" ? words.webhookTitle : words.title);

  /** Stored is not gone out: a connection sends its value with later requests, and a host may be offline. */
  const saved = $derived(view?.state === "stored");
  const address = $derived(view?.address == null ? null : shownAddress(view.address));
  const waitingText = $derived.by((): string => {
    if (!view) return "";
    const end = deadline(view, now, i18n.locale, site.value.timezone);
    const text = view.kind === "workflow-webhook" ? words.stateBy.webhookWaiting : words.state.waiting;
    return fmt(text, { count: end.minutes, time: end.until });
  });

  /** What a host credential does besides storing, said before the value is entered. */
  const warnings = $derived.by((): { id: string; text: string }[] => {
    if (view?.detail.kind !== "host-credential") return [];
    const { credential } = view.detail;
    const tags = credential.targets.flatMap((target) => ("tag" in target ? [target.tag] : []));
    return [
      ...(tags.length > 0 ? [{ id: "tags", text: fmt(words.warning.tags, { tags: tags.join(", ") }) }] : []),
      ...(credential.replaceExisting
        ? [{ id: "overwrite", text: fmt(words.warning.overwrite, { path: credential.target || fmt(i18n.t.hostCredentials.ownFile, { name: view.target.name }) }) }]
        : []),
    ];
  });

  const fieldLabel = (name: string): string => {
    if (name === "value" && view?.detail.kind === "http-connection-header") return fmt(words.form.headerValue, { header: view.detail.header });
    // The words of the Cloudflare settings.
    if (name === "zoneId") return i18n.t.dash.cloudflare.zone;
    if (name === "accessPolicyId") return i18n.t.dash.cloudflare.policy;
    return (words.fields as Record<string, string>)[name] ?? name;
  };

  const action = $derived.by((): string => {
    if (view?.kind === "workflow-webhook") return busy ? words.webhook.making : words.webhook.button;
    if (choosing) return busy ? words.cloudflare.checking : words.cloudflare.next;
    return busy ? words.form.saving : words.form.save;
  });
  const pressable = $derived(
    !!view && (choosing ? (values.apiToken ?? "") !== "" : canSave(view, values, confirmed) && !domainWrong && !stopped),
  );
</script>

<svelte:head>
  <title>{title} · PDMux</title>
  <meta name="referrer" content="no-referrer" />
</svelte:head>
<svelte:window onpagehide={() => { forget(); webhook = null; }} />

<!-- A piece is a box of its own, and in it each label: a line breaks between pieces, after a dot inside a piece that
     alone is too long, and inside a label only when that one is. -->
{#snippet pieces(list: string[])}<bdo dir="ltr">{#each list as piece, index (index)}<span class="inline-block max-w-full" data-piece>{#each piece.split(/(?<=\.)/) as label, at (at)}<span class="inline-block max-w-full">{label}</span>{/each}</span>{/each}</bdo>{/snippet}

{#snippet factList(rows: Fact[])}
  <dl class="grid grid-cols-[minmax(0,max-content)_minmax(0,1fr)] gap-x-4 gap-y-1">
    {#each rows as fact (fact.id)}
      <dt class="text-muted-foreground">{fact.label}</dt>
      <dd class="min-w-0 wrap-anywhere">
        <span data-testid="secret-fact-{fact.id}"><bdi>{fact.value}</bdi></span>
        {#if fact.note}<span class="text-muted-foreground ml-1 inline-block text-xs" data-testid="secret-name-note">{fact.note}</span>{/if}
      </dd>
    {/each}
  </dl>
{/snippet}

<main class="min-w-0" data-testid="secret-request" data-state={view ? view.state : outcome.kind}>
  <Card.Root class="gap-2">
    <Card.Header>
      <Card.Title><h1>{title}</h1></Card.Title>
    </Card.Header>
    <Card.Content class="flex min-w-0 flex-col gap-2">
      {#if !view}
        <p class="text-sm" role="alert" data-testid="secret-problem">{problemText}</p>
        <div class="flex flex-wrap gap-2">
          {#if outcome.kind === "signed-out"}
            <Button href="/login?redirect={encodeURIComponent(`/secret-requests/${requestId}`)}" class="pointer-coarse:h-11">{words.signIn}</Button>
          {:else}
            {#if outcome.kind === "unreachable" || outcome.kind === "limit"}
              <Button variant="outline" class="pointer-coarse:h-11" disabled={!ready} onclick={() => void reread()}>{words.retry}</Button>
            {/if}
            <Button variant="outline" href="/" class="pointer-coarse:h-11">{words.home}</Button>
          {/if}
        </div>
      {:else}
        {#if webhook}
          <!-- What the address is for, then one box: made, and not to be seen again. -->
          <p class="text-sm font-medium wrap-anywhere" data-testid="secret-workflow-name"><bdi>{view.target.name}</bdi></p>
          <div class="border-status-warning/40 bg-status-warning/10 flex items-start gap-2 rounded-lg border px-3 py-2 text-sm" role="status" data-testid="secret-state">
            <TriangleAlertIcon class="text-status-warning mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <p class="min-w-0 font-medium">{endText} {words.webhook.keep}</p>
          </div>
        {:else}
          <p class={["text-sm", view.state !== "waiting" && "bg-surface rounded-lg border p-3 font-medium"]} role="status" data-testid="secret-state">
            {view.state === "waiting" ? waitingText : endText}
          </p>
        {/if}
        {#if view.state === "waiting" && failure?.kind === "changed"}
          <p class="border-status-warning/40 bg-status-warning/10 flex items-start gap-2 rounded-lg border px-3 py-2 text-sm font-medium" role="alert" data-testid="secret-changed">
            <TriangleAlertIcon class="text-status-warning mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <span class="min-w-0">{view.kind === "workflow-webhook" ? words.failure.changedMade : words.failure.changed}</span>
          </p>
        {/if}
        {#if view.state === "waiting" && stopped}
          <p id="secret-full" class="border-status-warning/40 bg-status-warning/10 rounded-lg border px-3 py-2 text-sm wrap-anywhere" data-testid="secret-full">
            {fmt(words.hosts.fullStops, { hosts: fullHosts.join(", "), limit: HOST_CREDENTIAL_LIMITS.perHost })}
          </p>
        {/if}
        {#if view.state === "stored" && view.detail.kind === "vm-provider" && !view.detail.confirmed}
          <p class="border-status-warning/40 bg-status-warning/10 rounded-lg border px-3 py-2 text-sm" data-testid="secret-unconfirmed">{words.vm.unconfirmed}</p>
        {/if}
        {#if webhook}
          <div class="text-sm"><NewWebhookShown {webhook} /></div>
        {:else if view.state === "stored" && view.kind === "workflow-webhook" && view.target.id}
          <Button href="/workflows/{encodeURIComponent(view.target.id)}" class="self-start pointer-coarse:h-11" data-testid="secret-open-workflow">{words.webhook.open}</Button>
        {/if}

        {#if !webhook}
          <section class="bg-surface flex min-w-0 flex-col gap-1 rounded-lg border px-3 py-2" data-testid="secret-destination">
            {#if view.detail.kind === "host-credential"}
              <p class="text-muted-foreground text-xs">{saved ? words.destinationHostsSaved : words.destinationHosts}</p>
              <HostList hosts={view.detail.hosts} />
            {:else if view.detail.kind === "workflow-webhook"}
              <p class="text-muted-foreground text-xs">{saved ? words.destinationWorkflowMade : words.destinationWorkflow}</p>
              <p class="text-xl font-semibold wrap-anywhere" data-testid="secret-host"><bdi>{view.target.name}</bdi></p>
            {:else}
              <p class="text-muted-foreground text-xs">{saved ? words.destinationSaved : words.destination}</p>
              <!-- The host is the largest text of the page, in full: what it ends with tells whose it is. -->
              {#if address}
                <p class="font-mono text-xl font-semibold wrap-anywhere" data-testid="secret-host">{@render pieces(address.host)}</p>
                <p class="text-ui font-mono wrap-anywhere" data-testid="secret-address">{@render pieces(address.full)}</p>
                {#if !saved && view.addressCheck === "unknown"}<p class="text-sm" data-testid="secret-whose">{words.addressUnknown}</p>{/if}
              {:else if view.detail.kind === "notification-target"}
                <p class="text-xl font-semibold wrap-anywhere" data-testid="secret-host">{channelName(words, view.detail.channel)}</p>
                {#if !saved && view.detail.addressHidden}
                  <p class="text-sm" data-testid="secret-address-hidden">{view.detail.addressHidden === "entered" ? words.addressEntered : words.addressStored}</p>
                {/if}
              {:else}
                <p class="text-xl font-semibold wrap-anywhere" data-testid="secret-host"><bdi>{view.target.name}</bdi></p>
                {#if !saved}<p class="text-sm" data-testid="secret-address-hidden">{words.addressHidden}</p>{/if}
              {/if}
            {/if}
          </section>

          <div class="min-w-0 text-sm" data-testid="secret-facts">{@render factList(facts.main)}</div>
        {/if}

        {#if view.state === "waiting"}
          <form method="post" class="flex min-w-0 flex-col gap-2 text-sm" autocomplete="off" onsubmit={save} data-testid="secret-form">
            {#if view.addressCheck === "not-official"}
              <section class="border-status-warning/40 bg-status-warning/10 grid gap-1 rounded-lg border px-3 py-2" data-testid="secret-unofficial">
                <h2 class="text-status-warning flex items-start gap-2 font-medium">
                  <TriangleAlertIcon class="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                  <span class="min-w-0">{fmt(words.unofficialTitle, { service })}</span>
                </h2>
                <p>{words.unofficial}</p>
                <Label class="flex min-h-9 items-center gap-3 leading-snug pointer-coarse:min-h-11">
                  <Checkbox class="bg-background" bind:checked={confirmed} disabled={!ready || busy} data-testid="secret-confirm" />
                  <span id="secret-confirm-text">{words.form.confirmAddress}</span>
                </Label>
              </section>
            {/if}
            {#each warnings as warning (warning.id)}
              <p class="border-status-warning/40 bg-status-warning/10 flex items-start gap-2 rounded-lg border px-3 py-2 wrap-anywhere" data-testid="secret-warning-{warning.id}">
                <TriangleAlertIcon class="text-status-warning mt-0.5 size-4 shrink-0" aria-hidden="true" />
                <span class="min-w-0">{warning.text}</span>
              </p>
            {/each}
            {#if view.detail.kind === "workflow-webhook"}
              <p data-testid="secret-webhook-before">{view.replaces ? words.webhook.stopsOld : words.webhook.once}</p>
              {#if view.detail.workflow && !view.detail.workflow.enabled}
                <p data-testid="secret-workflow-off">{words.webhook.disabled}</p>
              {/if}
            {/if}
            {#if view.detail.kind === "cloudflare-token" && choices}
              <div>
                <p role="status">{words.cloudflare.checked}</p>
                <Button variant="link" class="h-11 p-0 underline" disabled={busy} onclick={forget} data-testid="secret-token-again">{words.cloudflare.again}</Button>
              </div>
            {/if}
            {#each fields as field (field.name)}
              <div class="flex min-w-0 flex-col gap-1.5">
                <Label id="secret-label-{field.name}" for="secret-{field.name}" class="wrap-anywhere">{fieldLabel(field.name)}</Label>
                {#if field.name === "zoneId"}
                  <Select.Root type="single" disabled={busy} value={values.zoneId ?? ""} onValueChange={chooseZone}>
                    <Select.Trigger id="secret-zoneId" class="w-full min-w-0 pointer-coarse:h-11" data-testid="secret-zone">
                      <SelectName text={zone?.name ?? i18n.t.dash.cloudflare.chooseZone} />
                    </Select.Trigger>
                    <Select.Content>
                      {#each choices?.zones ?? [] as one (one.id)}<Select.Item class="pointer-coarse:min-h-11" value={one.id}>{one.name} ({one.accountName})</Select.Item>{/each}
                    </Select.Content>
                  </Select.Root>
                  {#if choices && choices.zones.length === 0}<p data-testid="secret-no-zone">{words.cloudflare.noZone}</p>{/if}
                {:else if field.name === "accessPolicyId"}
                  <Select.Root type="single" disabled={busy || !zone} value={values.accessPolicyId ?? ""} onValueChange={(id) => (values.accessPolicyId = id)}>
                    <Select.Trigger id="secret-accessPolicyId" class="w-full min-w-0 pointer-coarse:h-11" data-testid="secret-policy">
                      <SelectName text={policies.find((one) => one.id === values.accessPolicyId)?.name ?? i18n.t.dash.cloudflare.choosePolicy} />
                    </Select.Trigger>
                    <Select.Content>
                      {#each policies as one (one.id)}<Select.Item class="pointer-coarse:min-h-11" value={one.id}>{one.name}</Select.Item>{/each}
                    </Select.Content>
                  </Select.Root>
                  {#if zone && policies.length === 0}<p data-testid="secret-no-policy">{words.cloudflare.noPolicy}</p>{/if}
                {:else if view.detail.kind === "host-credential"}
                  <!-- ⚠ No `name`, as below. Several lines, stored as they are: a one-line input would drop the breaks. -->
                  <Textarea
                    id="secret-{field.name}"
                    class="max-h-60 font-mono [-webkit-text-security:disc]"
                    rows={4}
                    maxlength={field.maxLength}
                    autocomplete="off"
                    autocapitalize="none"
                    autocorrect="off"
                    spellcheck={false}
                    data-1p-ignore
                    data-lpignore="true"
                    data-bwignore
                    disabled={!ready || busy || stopped}
                    aria-invalid={failure?.kind === "value" && failure.field === field.name ? true : undefined}
                    bind:value={() => values[field.name] ?? "", (next) => (values[field.name] = String(next))}
                    data-testid="secret-input"
                  />
                {:else}
                  <!-- ⚠ No `name`: a form the browser sends by itself then has nothing of it to put into an address. -->
                  <Input
                    id="secret-{field.name}"
                    type={field.name === "baseDomain" ? "text" : "password"}
                    class="font-mono pointer-coarse:h-11"
                    maxlength={field.maxLength}
                    autocomplete="off"
                    autocapitalize="none"
                    autocorrect="off"
                    spellcheck={false}
                    data-1p-ignore
                    data-lpignore="true"
                    data-bwignore
                    disabled={!ready || busy}
                    aria-invalid={(failure?.kind === "value" && failure.field === field.name) || (field.name === "baseDomain" && domainWrong) ? true : undefined}
                    aria-describedby={bearer ? "secret-format" : field.name === "baseDomain" && domainWrong ? "secret-domain-rule" : undefined}
                    bind:value={() => values[field.name] ?? "", (next) => (values[field.name] = String(next))}
                    data-testid={field.name === "baseDomain" ? "secret-domain" : "secret-input"}
                  />
                  {#if field.name === "baseDomain" && zone && domainWrong}
                    <p id="secret-domain-rule" class="text-status-danger">{fmt(words.cloudflare.domainRule, { zone: zone.name })}</p>
                  {/if}
                {/if}
              </div>
            {/each}
            {#if bearer}
              <p id="secret-format" class="text-muted-foreground text-xs">{words.form.bearer}</p>
            {/if}
            {#if view.detail.kind === "vm-provider"}
              <p data-testid="secret-will-try">{words.vm.willTry}</p>
            {/if}
            {#if trying}
              <div class="grid gap-1.5" data-testid="secret-trying">
                <p role="status">{fmt(words.vm.trying, { seconds: Math.min(tried, TRY_SECONDS) })}</p>
                <Progress value={Math.min(tried, TRY_SECONDS)} max={TRY_SECONDS} aria-label={words.vm.willTry} />
              </div>
            {/if}
            {#if failureText}
              <p class="text-status-danger text-sm" role="alert" data-testid="secret-failure">{failureText}</p>
            {/if}
            <Button
              type="submit"
              class="self-start pointer-coarse:h-11 pointer-coarse:min-w-24"
              disabled={!ready || busy || !pressable}
              aria-describedby={pressable ? undefined : blockedBy}
              data-testid="secret-save"
            >
              {action}
            </Button>
          </form>
        {:else if !webhook}
          <Button variant="outline" href="/" class="self-start pointer-coarse:h-11">{words.home}</Button>
        {/if}
        <div class="min-w-0 text-sm">
          <Collapsible.Root bind:open={detailsOpen}>
            <Collapsible.Trigger>
              {#snippet child({ props })}
                <Button {...props} variant="ghost" size="sm" class="gap-1 px-0 pointer-coarse:h-11" disabled={!ready} data-testid="secret-details">
                  <ChevronDownIcon class="size-4 {detailsOpen ? 'rotate-180' : ''}" aria-hidden="true" />
                  {words.details}
                </Button>
              {/snippet}
            </Collapsible.Trigger>
            <Collapsible.Content data-testid="secret-details-body">{@render factList(webhook ? [...facts.main, ...facts.more] : facts.more)}</Collapsible.Content>
          </Collapsible.Root>
        </div>
      {/if}
    </Card.Content>
  </Card.Root>
</main>
