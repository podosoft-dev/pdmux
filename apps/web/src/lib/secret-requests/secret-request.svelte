<script lang="ts">
  /**
   * One secret request: where the value will go, then the field for it. Everything about it that somebody else wrote,
   * a person or an AI, is drawn as text.
   */
  import ChevronDownIcon from "@lucide/svelte/icons/chevron-down";
  import TriangleAlertIcon from "@lucide/svelte/icons/triangle-alert";
  import { onMount, tick, untrack } from "svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Card from "#lib/components/ui/card/index.js";
  import { Checkbox } from "#lib/components/ui/checkbox/index.js";
  import * as Collapsible from "#lib/components/ui/collapsible/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { site } from "#lib/site.svelte.js";
  import { canSave, readSecretRequest, storeSecretValue, type ReadOutcome, type StoreOutcome } from "./request.js";
  import { deadline, shortTime, shownAddress } from "./shown.js";

  let { requestId, initial }: { requestId: string; initial: ReadOutcome } = $props();
  const i18n = getI18n();
  const words = $derived(i18n.t.secretRequest);

  let outcome = $state.raw<ReadOutcome>(untrack(() => initial));
  const view = $derived(outcome.kind === "request" ? outcome.view : null);

  /** Nothing can be typed or sent before the page's code runs: an earlier press would be the browser's own form. */
  let ready = $state(false);
  let busy = $state(false);
  let values = $state<Record<string, string>>({});
  let confirmed = $state(false);
  let failure = $state.raw<StoreOutcome | null>(null);
  let replaced = $state(false);
  let detailsOpen = $state(false);
  let now = $state(Date.now());

  const time = (value: string): string => shortTime(value, now, i18n.locale, site.value.timezone);

  const forget = (): void => {
    values = {};
  };

  onMount(() => {
    ready = true;
    // The minutes left are counted again while the page stays open.
    const clock = setInterval(() => (now = Date.now()), 10_000);
    return () => clearInterval(clock);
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
    if (next.kind === "request" && next.view.state === "waiting" && shown !== undefined && next.view.digest !== shown) await lookAgain();
    return next;
  }

  async function save(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (!view || busy || !canSave(view, values, confirmed)) return;
    busy = true;
    failure = null;
    const sent = Object.fromEntries(view.fields.map((field) => [field.name, values[field.name] ?? ""]));
    const answer = await storeSecretValue(fetch, view, sent, view.addressCheck === "not-official" && confirmed);
    forget();
    switch (answer.kind) {
      case "stored":
        replaced = answer.stored.replaced;
        outcome = { kind: "request", view: { ...view, state: "stored", replaces: false, endedAt: answer.stored.storedAt } };
        break;
      case "closed":
        outcome = { kind: "request", view: { ...view, state: answer.state, replaces: false, endedAt: null } };
        break;
      case "not-found":
      case "person-required":
      case "not-admin":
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
    }
    busy = false;
  }

  const endText = $derived.by((): string => {
    if (!view || view.state === "waiting") return "";
    if (view.state === "stored") return fmt(replaced ? words.state.storedReplaced : words.state.stored, { time: view.endedAt ? time(view.endedAt) : "" });
    return words.state[view.state];
  });

  const failureText = $derived.by((): string => {
    if (!failure) return "";
    if (failure.kind === "value") return words.value[failure.problem];
    // Said above the address, where the person has to look.
    if (failure.kind === "changed") return "";
    if (failure.kind === "unconfirmed") return words.failure.unconfirmed;
    if (failure.kind === "connection") return words.failure.connection;
    if (failure.kind === "invalid") return words.failure.invalid;
    if (failure.kind === "limit") return words.problem.limit;
    if (failure.kind === "refresh") return words.failure.notStored;
    return words.failure.unsure;
  });

  const problemText = $derived(
    outcome.kind === "request"
      ? ""
      : {
          "not-found": words.problem.notFound,
          "person-required": words.problem.personRequired,
          "not-admin": words.problem.notAdmin,
          "signed-out": words.problem.signedOut,
          limit: words.problem.limit,
          unavailable: words.problem.unavailable,
          unreachable: words.problem.unreachable,
        }[outcome.kind],
  );

  const header = $derived(view?.detail.kind === "http-connection-header" ? view.detail : null);
  const service = $derived(header?.connection?.kind === "github" ? "GitHub" : "Jira");

  const unusual = $derived(header !== null && header.header.toLowerCase() !== "authorization");

  interface Fact { id: string; label: string; value: string }

  /** What decides whether to enter the value. */
  const facts = $derived.by((): Fact[] => {
    if (!view) return [];
    const rows: Fact[] = [
      { id: "target", label: words.facts.target, value: view.target.name },
      { id: "key", label: words.facts.key, value: view.requestedBy.keyName },
    ];
    if (view.state === "waiting") rows.push({ id: "replaces", label: words.facts.stored, value: view.replaces ? words.facts.replaces : words.facts.nothingStored });
    if (header?.connection?.internal) rows.push({ id: "internal", label: words.facts.internal, value: words.facts.internalYes });
    // ⚠ In the open: a server may repeat in its answers what it does not take for a token.
    if (header && unusual) rows.push({ id: "header", label: words.facts.header, value: header.header });
    return rows;
  });

  const details = $derived.by((): Fact[] => {
    if (!view) return [];
    const rows: Fact[] = [];
    if (header) {
      if (!unusual) rows.push({ id: "header", label: words.facts.header, value: header.header });
      if (header.connection) rows.push({ id: "methods", label: words.facts.methods, value: header.connection.methods.join(", ") });
    }
    rows.push({ id: "asked", label: words.facts.asked, value: time(view.createdAt) });
    rows.push({ id: "organization", label: words.facts.organization, value: view.organization?.name ?? words.facts.ownHosts });
    return rows;
  });

  const address = $derived(view?.address == null ? null : shownAddress(view.address));
  const waitingText = $derived.by((): string => {
    if (!view) return "";
    const end = deadline(view, now, i18n.locale, site.value.timezone);
    return fmt(words.state.waiting, { count: end.minutes, time: end.until });
  });

  const fieldLabel = (name: string): string =>
    name === "value" && header ? fmt(words.form.headerValue, { header: header.header }) : name;
</script>

<svelte:head>
  <title>{words.title} · PDMux</title>
  <meta name="referrer" content="no-referrer" />
</svelte:head>
<svelte:window onpagehide={forget} />

<!-- A piece is a box of its own, and in it each label: a line breaks between pieces, after a dot inside a piece that
     alone is too long, and inside a label only when that one is. -->
{#snippet pieces(list: string[])}<bdo dir="ltr">{#each list as piece, index (index)}<span class="inline-block max-w-full" data-piece>{#each piece.split(/(?<=\.)/) as label, at (at)}<span class="inline-block max-w-full">{label}</span>{/each}</span>{/each}</bdo>{/snippet}

{#snippet factList(rows: Fact[])}
  <dl class="grid grid-cols-[minmax(0,max-content)_minmax(0,1fr)] gap-x-4 gap-y-1">
    {#each rows as fact (fact.id)}
      <dt class="text-muted-foreground">{fact.label}</dt>
      <dd class="min-w-0 wrap-anywhere" data-testid="secret-fact-{fact.id}"><bdi>{fact.value}</bdi></dd>
    {/each}
  </dl>
{/snippet}

<main class="min-w-0" data-testid="secret-request" data-state={view ? view.state : outcome.kind}>
  <Card.Root class="gap-2">
    <Card.Header>
      <Card.Title><h1>{words.title}</h1></Card.Title>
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
        <p class={["text-sm", view.state !== "waiting" && "bg-surface rounded-lg border p-3 font-medium"]} role="status" data-testid="secret-state">
          {view.state === "waiting" ? waitingText : endText}
        </p>
        {#if view.state === "waiting" && failure?.kind === "changed"}
          <p class="border-status-warning/40 bg-status-warning/10 flex items-start gap-2 rounded-lg border px-3 py-2 text-sm font-medium" role="alert" data-testid="secret-changed">
            <TriangleAlertIcon class="text-status-warning mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <span class="min-w-0">{words.failure.changed}</span>
          </p>
        {/if}

        <section class="bg-surface flex min-w-0 flex-col gap-1 rounded-lg border px-3 py-2" data-testid="secret-destination">
          <p class="text-muted-foreground text-xs">{words.destination}</p>
          <!-- The host is the largest text of the page, in full: what it ends with tells whose it is. -->
          {#if address}
            <p class="font-mono text-xl font-semibold wrap-anywhere" data-testid="secret-host">{@render pieces(address.host)}</p>
            <p class="text-ui font-mono wrap-anywhere" data-testid="secret-address">{@render pieces(address.full)}</p>
            {#if view.addressCheck === "unknown"}<p class="text-sm" data-testid="secret-whose">{words.addressUnknown}</p>{/if}
          {:else}
            <p class="text-xl font-semibold wrap-anywhere" data-testid="secret-host"><bdi>{view.target.name}</bdi></p>
            <p class="text-sm" data-testid="secret-address-hidden">{words.addressHidden}</p>
          {/if}
        </section>

        <div class="min-w-0 text-sm" data-testid="secret-facts">{@render factList(facts)}</div>

        {#if view.state === "waiting"}
          <form method="post" class="flex flex-col gap-2 text-sm" autocomplete="off" onsubmit={save} data-testid="secret-form">
            {#if view.addressCheck === "not-official"}
              <section class="border-status-warning/40 bg-status-warning/10 grid gap-1 rounded-lg border px-3 py-2" data-testid="secret-unofficial">
                <h2 class="text-status-warning flex items-start gap-2 font-medium">
                  <TriangleAlertIcon class="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                  <span class="min-w-0">{fmt(words.unofficialTitle, { service })}</span>
                </h2>
                <p>{words.unofficial}</p>
                <Label class="flex min-h-9 items-center gap-3 leading-snug pointer-coarse:min-h-11">
                  <Checkbox class="bg-background" bind:checked={confirmed} disabled={!ready || busy} data-testid="secret-confirm" />
                  <span>{words.form.confirmAddress}</span>
                </Label>
              </section>
            {/if}
            {#each view.fields as field (field.name)}
              <div class="flex flex-col gap-1.5">
                <Label for="secret-{field.name}" class="wrap-anywhere">{fieldLabel(field.name)}</Label>
                <!-- ⚠ No `name`: a form the browser sends by itself then has nothing of it to put into an address. -->
                <Input
                  id="secret-{field.name}"
                  type="password"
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
                  aria-invalid={failure?.kind === "value" && failure.field === field.name ? true : undefined}
                  aria-describedby={header?.format === "bearer" ? "secret-format" : undefined}
                  bind:value={() => values[field.name] ?? "", (next) => (values[field.name] = String(next))}
                  data-testid="secret-input"
                />
              </div>
            {/each}
            {#if header?.format === "bearer"}
              <p id="secret-format" class="text-muted-foreground text-xs">{words.form.bearer}</p>
            {/if}
            {#if failureText}
              <p class="text-status-danger text-sm" role="alert" data-testid="secret-failure">{failureText}</p>
            {/if}
            <Button type="submit" class="self-start pointer-coarse:h-11 pointer-coarse:min-w-24" disabled={!ready || busy || !canSave(view, values, confirmed)} data-testid="secret-save">
              {busy ? words.form.saving : words.form.save}
            </Button>
          </form>
        {:else}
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
            <Collapsible.Content data-testid="secret-details-body">{@render factList(details)}</Collapsible.Content>
          </Collapsible.Root>
        </div>
      {/if}
    </Card.Content>
  </Card.Root>
</main>
