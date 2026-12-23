<script lang="ts">
  /**
   * One host credential, new or being changed, in place of the list in the settings window.
   *
   * ⚠ THE SAVED VALUE IS NEVER HERE. The server does not answer it, so an edit starts with an empty field, which means
   * "keep it"; the page says that instead of drawing dots that would look like a value.
   *
   * Before anything is saved the page says which hosts get the value, as the server works it out (`preview`), and who can
   * read it there.
   */
  import { untrack } from "svelte";
  import {
    HOST_CREDENTIAL_KINDS, HOST_CREDENTIAL_LIMITS, HOST_CREDENTIAL_LOGINS, hostCredentialPath, hostCredentialProblems,
    type HostCredentialField, type HostCredentialInput, type HostCredentialKind, type HostCredentialPreview, type HostCredentialTarget, type HostCredentialView,
  } from "@pdmux/core";
  import ChevronLeftIcon from "@lucide/svelte/icons/chevron-left";
  import ServerIcon from "@lucide/svelte/icons/server";
  import TagIcon from "@lucide/svelte/icons/tag";
  import TriangleAlertIcon from "@lucide/svelte/icons/triangle-alert";
  import XIcon from "@lucide/svelte/icons/x";
  import { toast } from "svelte-sonner";
  import SelectName from "#lib/components/select-name.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Checkbox } from "#lib/components/ui/checkbox/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import { Textarea } from "#lib/components/ui/textarea/index.js";
  import * as ToggleGroup from "#lib/components/ui/toggle-group/index.js";
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";
  import { useShellState } from "#lib/dashboard/shell-state.svelte.ts";
  import { credentialsApi } from "#lib/host-credentials/api.js";
  import { scopeHosts } from "#lib/host-credentials/scope-hosts.svelte.js";
  import { credentialFailure, credentialWords, refusedFields } from "#lib/host-credentials/words.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { FOOTER_BUTTON } from "#lib/popups/popup-classes.js";
  import { SELECT_NAME_CONTENT } from "#lib/select-name-content.js";

  let { row, onClose }: {
    /** The credential being changed; null adds a new one. */
    row: HostCredentialView | null;
    onClose: () => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.hostCredentials);
  const form = $derived(copy.form);
  const scope = scopeHosts(useShellState());
  /** Host names drawn before "Show all". */
  const NAMES_SHOWN = 5;
  const LOGINS = Object.keys(HOST_CREDENTIAL_LOGINS);

  const stored = untrack(() => row);
  let name = $state(stored?.name ?? "");
  let kind = $state<HostCredentialKind>(stored?.kind ?? "env");
  /** One place for each way, so that looking at another way does not lose what was typed. */
  let places = $state<Record<HostCredentialKind, string>>({ env: "", file: "", login: LOGINS[0] ?? "", ...(stored ? { [stored.kind]: stored.kind === "file" && stored.target ? `~/${stored.target}` : stored.target } : {}) });
  let replaceExisting = $state(stored?.replaceExisting ?? false);
  let value = $state("");
  let targets = $state<HostCredentialTarget[]>(stored ? [...stored.targets] : []);
  let touched = $state(false);
  let saving = $state(false);
  let failure = $state<string | null>(null);
  let refused = $state<Partial<Record<HostCredentialField, string>>>({});
  let severalLines = $state(false);

  /** The file is named after the credential where it has no path of its own. */
  const ownName = $derived(name.trim() || `<${form.name}>`);

  const input = $derived<HostCredentialInput>({
    name: name.trim(), kind, target: places[kind].trim(), targets,
    ...(kind === "file" ? { replaceExisting } : {}),
    ...(value !== "" ? { value } : {}),
  });
  const problems = $derived(hostCredentialProblems(input, stored !== null));
  function problemOf(field: HostCredentialField): string | null {
    const code = (touched ? problems.find((entry) => entry.field === field)?.code : undefined) ?? refused[field];
    return code ? credentialWords(code, i18n.t) : null;
  }

  // ---------------------------------------------------------------- where it goes

  const tags = $derived([...new Set([...scope.hosts.flatMap((host) => host.tags), ...targets.flatMap((target) => ("tag" in target ? [target.tag] : []))])].sort((a, b) => a.localeCompare(b)));
  const freeTags = $derived(tags.filter((tag) => !targets.some((target) => "tag" in target && target.tag === tag)));
  const freeHosts = $derived(scope.hosts.filter(({ id }) => !targets.some((target) => "hostId" in target && target.hostId === id)));
  const hostName = (id: string): string => scope.hosts.find((host) => host.id === id)?.label ?? stored?.hosts.find(({ hostId }) => hostId === id)?.label ?? id;
  const targetName = (target: HostCredentialTarget): string => ("tag" in target ? fmt(copy.tag, { tag: target.tag }) : hostName(target.hostId));

  function add(choice: string): void {
    const [what, id] = [choice.slice(0, choice.indexOf(":")), choice.slice(choice.indexOf(":") + 1)];
    if (id !== "") targets = [...targets, what === "tag" ? { tag: id } : { hostId: id }];
  }

  let preview = $state<HostCredentialPreview | null>(null);
  let previewFailed = $state(false);
  let previewing = $state(false);
  let allNames = $state(false);
  let asked = 0;
  /** What the preview depends on: neither the value nor a name still being typed. */
  const question = $derived(JSON.stringify(stored ? { id: stored.id, targets } : { kind, target: hostCredentialPath(places[kind].trim()), targets }));
  $effect(() => {
    const request = JSON.parse(question) as Parameters<typeof credentialsApi.preview>[0];
    const mine = ++asked;
    if (request.targets.length === 0) {
      [preview, previewFailed, previewing] = [{ hosts: [] }, false, false];
      return;
    }
    previewing = true;
    const timer = setTimeout(async () => {
      try {
        const answer = await credentialsApi.preview(request);
        if (mine === asked) [preview, previewFailed] = [answer, false];
      } catch {
        if (mine === asked) [preview, previewFailed] = [null, true];
      } finally {
        if (mine === asked) previewing = false;
      }
    }, 250);
    return () => clearTimeout(timer);
  });

  const reached = $derived(preview?.hosts.filter(({ outcome, full }) => outcome === "deliver" && !full).map(({ label }) => label) ?? []);
  const clashing = $derived(preview?.hosts.filter(({ outcome }) => outcome === "conflict").map(({ label }) => label) ?? []);
  const overridden = $derived(preview?.hosts.filter(({ outcome }) => outcome === "overridden").map(({ label }) => label) ?? []);
  const full = $derived(preview?.hosts.filter((host) => host.full).map(({ label }) => label) ?? []);
  /** Hosts that have it assigned now and would not any more. */
  const withdrawn = $derived(stored && preview ? stored.hosts.filter((host) => host.state !== "withdrawing" && !preview?.hosts.some(({ hostId }) => hostId === host.hostId)).map(({ label }) => label) : []);
  const folded = $derived(!allNames && [reached, clashing, overridden, full, withdrawn].some((names) => names.length > NAMES_SHOWN));
  function names(all: readonly string[]): string {
    if (allNames || all.length <= NAMES_SHOWN) return all.join(", ");
    return fmt(form.reachMore, { hosts: all.slice(0, NAMES_SHOWN).join(", "), count: all.length - NAMES_SHOWN });
  }

  // ---------------------------------------------------------------- the value

  /** ⚠ A password field drops line breaks without a word, and what is stored would not be what was pasted. */
  function onPaste(event: ClipboardEvent): void {
    const pasted = event.clipboardData?.getData("text") ?? "";
    severalLines = /[\r\n]/.test(pasted.trim());
    if (severalLines) event.preventDefault();
  }

  async function save(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    [touched, failure, refused] = [true, null, {}];
    if (problems.length > 0 || saving || full.length > 0) return;
    saving = true;
    try {
      const saved = stored
        ? await credentialsApi.update(stored.id, { targets, ...(kind === "file" ? { replaceExisting } : {}), ...(value !== "" ? { value } : {}) })
        : await credentialsApi.create(input);
      value = "";
      toast.success(fmt(form.saved, { name: saved.name }));
      onClose();
    } catch (cause) {
      failure = credentialFailure(cause, i18n.t);
      refused = refusedFields(cause);
    } finally {
      saving = false;
    }
  }

  const valueHelp = $derived(stored ? form.valueKept : form.valueNew);
</script>

{#snippet problem(field: HostCredentialField)}
  {@const text = problemOf(field)}
  {#if text}<p id={`host-credential-${field}-problem`} class="text-status-danger text-xs" data-testid={`host-credential-problem-${field}`}>{text}</p>{/if}
{/snippet}

<div class="flex h-full min-h-0 flex-col" data-testid="host-credential-form" data-pdmux-inline-editor>
  <div class="border-line-soft flex min-h-11 shrink-0 items-center gap-1 border-b ps-1 pe-4 text-ui">
    <Button variant="ghost" size="icon" class="pointer-coarse:size-11" onclick={onClose} disabled={saving} aria-label={copy.title} data-testid="host-credential-back"><ChevronLeftIcon class="size-4" aria-hidden="true" /></Button>
    <h3 class="min-w-0 truncate font-medium">{stored ? fmt(form.titleEdit, { name: stored.name }) : form.titleNew}</h3>
  </div>

  <form id="host-credential-fields" class="grid min-h-0 flex-1 content-start gap-5 overflow-y-auto p-4 sm:p-6" onsubmit={save} autocomplete="off">
    {#if failure}<p class="text-status-danger text-sm" role="alert" data-testid="host-credential-failure">{failure}</p>{/if}
    {#if stored}<p class="text-muted-foreground text-ui">{form.fixed}</p>{/if}

    <div class="grid gap-1.5">
      <Label for="host-credential-name">{form.name}</Label>
      <Input id="host-credential-name" class="tap-target font-mono text-sm" bind:value={name} disabled={stored !== null} autocomplete="off" autocapitalize="none" spellcheck={false} aria-invalid={problemOf("name") !== null} aria-describedby="host-credential-name-format host-credential-name-problem" />
      {@render problem("name")}
      {#if !stored}<p id="host-credential-name-format" class="text-muted-foreground text-xs">{form.nameFormat}</p>{/if}
    </div>

    <div class="grid gap-1.5">
      <span id="host-credential-kind" class="text-sm font-medium">{form.kind}</span>
      <ToggleGroup.Root type="single" variant="outline" class="flex-wrap" disabled={stored !== null} aria-labelledby="host-credential-kind" bind:value={() => kind, (next) => { if (next) kind = next as HostCredentialKind; }}>
        {#each HOST_CREDENTIAL_KINDS as way (way)}<ToggleGroup.Item value={way} class="tap-target data-[state=on]:bg-state-selected px-3" data-testid={`host-credential-kind-${way}`}>{copy.kinds[way]}</ToggleGroup.Item>{/each}
      </ToggleGroup.Root>
    </div>

    {#if kind === "env"}
      <div class="grid gap-1.5">
        <Label for="host-credential-env">{form.env}</Label>
        <Input id="host-credential-env" class="tap-target font-mono text-sm" bind:value={places.env} disabled={stored !== null} placeholder="GH_TOKEN" autocomplete="off" autocapitalize="characters" spellcheck={false} aria-invalid={problemOf("target") !== null} aria-describedby="host-credential-env-reach host-credential-target-problem" />
        {@render problem("target")}
        <p id="host-credential-env-reach" class="text-muted-foreground text-xs">{form.envReach}</p>
        {#if places.env.trim() === "GH_TOKEN"}<p class="text-status-warning text-xs" data-testid="host-credential-gh-note">{form.ghToken}</p>{/if}
      </div>
    {:else if kind === "file"}
      <div class="grid gap-1.5">
        <div class="flex items-center gap-1">
          <Label for="host-credential-path">{form.path}</Label>
          <span class="-my-3 inline-flex pointer-coarse:my-0"><InfoHint label={form.path} text={form.pathAccess} descriptionId="host-credential-path-help" /></span>
        </div>
        <Input id="host-credential-path" class="tap-target font-mono text-sm" bind:value={places.file} disabled={stored !== null} placeholder="~/.netrc" autocomplete="off" autocapitalize="none" spellcheck={false} aria-invalid={problemOf("target") !== null} aria-describedby="host-credential-path-help host-credential-path-format host-credential-target-problem" />
        {@render problem("target")}
        <p id="host-credential-path-format" class="text-muted-foreground text-xs">{form.pathFormat}</p>
        {#if places.file.trim() === ""}
          <!-- No command is told where it is: without this nobody could use the file. -->
          <p class="text-ui wrap-anywhere" data-testid="host-credential-own-place">{fmt(form.pathOwn, { user: `~/.local/state/pdmux/credentials/${ownName}`, system: `/var/lib/pdmux/credentials/${ownName}` })}</p>
        {/if}
      </div>
      <div class="grid gap-1.5">
        <Label class="tap-target flex items-center gap-2 font-normal">
          <Checkbox bind:checked={replaceExisting} aria-describedby="host-credential-replace-warning" data-testid="host-credential-replace" />{form.replace}
        </Label>
        <p id="host-credential-replace-warning" class={["text-xs", replaceExisting ? "text-status-warning" : "text-muted-foreground"]}>{form.replaceWarning}</p>
      </div>
    {:else}
      <div class="grid gap-1.5">
        <div class="flex items-center gap-1">
          <Label for="host-credential-login">{form.login}</Label>
          <span class="-my-3 inline-flex pointer-coarse:my-0"><InfoHint label={form.login} text={form.loginHelp} descriptionId="host-credential-login-help" /></span>
        </div>
        <Select.Root type="single" disabled={stored !== null} bind:value={places.login}>
          <Select.Trigger id="host-credential-login" class="tap-target w-full min-w-0" aria-describedby="host-credential-login-help"><SelectName text={(copy.logins as Record<string, string>)[places.login] ?? places.login} /></Select.Trigger>
          <Select.Content>
            {#each LOGINS as login (login)}<Select.Item class="tap-target" value={login}>{(copy.logins as Record<string, string>)[login] ?? login}</Select.Item>{/each}
          </Select.Content>
        </Select.Root>
        {@render problem("target")}
        <p class="text-muted-foreground text-xs" data-testid="host-credential-logout">{form.loginRevoke}</p>
      </div>
    {/if}

    <div class="grid gap-1.5">
      <Label for="host-credential-value">{stored ? form.newValue : form.value}</Label>
      {#if kind === "file"}
        <!-- A file has lines, which a password field cannot hold. This one masks what is typed in the same way. -->
        <Textarea id="host-credential-value" class="max-h-40 font-mono [-webkit-text-security:disc]" rows={4} bind:value autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck={false} data-1p-ignore data-lpignore="true" aria-invalid={problemOf("value") !== null} aria-describedby="host-credential-value-help host-credential-value-problem" />
      {:else}
        <Input id="host-credential-value" type="password" class="tap-target font-mono text-sm" bind:value onpaste={onPaste} oninput={() => (severalLines = false)} autocomplete="new-password" spellcheck={false} data-1p-ignore data-lpignore="true" aria-invalid={problemOf("value") !== null || severalLines} aria-describedby="host-credential-value-help host-credential-value-problem" />
      {/if}
      {#if severalLines && kind !== "file"}<p class="text-status-danger text-xs" role="alert" data-testid="host-credential-lines">{form.valueLines}</p>{:else}{@render problem("value")}{/if}
      <p id="host-credential-value-help" class="text-muted-foreground text-xs">{valueHelp}</p>
      {#if stored && value !== ""}<p class="text-status-warning text-xs" data-testid="host-credential-replaced">{form.valueReplaced}</p>{/if}
    </div>

    <div class="grid gap-2">
      <Label for="host-credential-target">{form.targets}</Label>
      {#if targets.length > 0}
        <ul class="flex flex-wrap gap-2" data-testid="host-credential-chosen">
          {#each targets as target, index ("tag" in target ? `tag:${target.tag}` : `host:${target.hostId}`)}
            <li class="bg-surface-recess text-ui flex max-w-full min-w-0 items-center gap-1.5 rounded-md ps-2">
              {#if "tag" in target}<TagIcon class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />{:else}<ServerIcon class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />{/if}
              <span class="min-w-0 py-1 wrap-anywhere">{targetName(target)}</span>
              <Button variant="ghost" size="icon-sm" class="shrink-0 pointer-coarse:size-11" aria-label={fmt(form.removeTarget, { target: targetName(target) })} onclick={() => (targets = targets.filter((_, at) => at !== index))}><XIcon class="size-3.5" aria-hidden="true" /></Button>
            </li>
          {/each}
        </ul>
      {/if}
      {#if freeTags.length + freeHosts.length > 0}
        <Select.Root type="single" disabled={targets.length >= HOST_CREDENTIAL_LIMITS.targets} bind:value={() => "", add}>
          <Select.Trigger id="host-credential-target" class="tap-target w-full min-w-0" data-testid="host-credential-target"><SelectName text={form.addTarget} class="text-muted-foreground" /></Select.Trigger>
          <Select.Content class={SELECT_NAME_CONTENT}>
            {#if freeTags.length > 0}
              <Select.Group>
                <Select.GroupHeading>{form.tags}</Select.GroupHeading>
                {#each freeTags as tag (tag)}<Select.Item class="tap-target" value={`tag:${tag}`}><SelectName text={tag} wrap /></Select.Item>{/each}
              </Select.Group>
            {/if}
            {#if freeHosts.length > 0}
              <Select.Group>
                <Select.GroupHeading>{form.hosts}</Select.GroupHeading>
                {#each freeHosts as host (host.id)}<Select.Item class="tap-target" value={`host:${host.id}`}><SelectName text={host.label} wrap /></Select.Item>{/each}
              </Select.Group>
            {/if}
          </Select.Content>
        </Select.Root>
      {:else if targets.length === 0}
        <p class="text-muted-foreground text-sm">{form.noChoices}</p>
      {/if}
      {@render problem("targets")}

      <div class="text-ui grid gap-1" aria-live="polite" aria-busy={previewing} data-testid="host-credential-reach">
        {#if previewFailed}
          <p class="text-status-danger">{form.reachUnknown}</p>
        {:else if preview}
          {#if preview.hosts.length === 0}<p class="text-muted-foreground">{form.reachNone}</p>{/if}
          {#if reached.length > 0}<p class="wrap-anywhere">{fmt(form.reach, { count: reached.length, hosts: names(reached) })}</p>{/if}
          {#if targets.some((target) => "tag" in target)}<p>{form.reachLater}</p>{/if}
          {#if overridden.length > 0}<p class="text-muted-foreground wrap-anywhere">{fmt(form.overridden, { hosts: names(overridden) })}</p>{/if}
          {#if clashing.length > 0}<p class="text-status-warning wrap-anywhere" data-testid="host-credential-clashing">{fmt(form.clashing, { hosts: names(clashing) })}</p>{/if}
          {#if withdrawn.length > 0}<p class="text-status-warning wrap-anywhere" data-testid="host-credential-withdraws">{fmt(form.withdraws, { count: withdrawn.length, hosts: names(withdrawn) })}</p>{/if}
          {#if full.length > 0}<p class="text-status-danger wrap-anywhere" data-testid="host-credential-full">{fmt(form.full, { limit: HOST_CREDENTIAL_LIMITS.perHost, hosts: names(full) })}</p>{/if}
          {#if folded}<Button variant="outline" size="sm" class="tap-target w-fit" onclick={() => (allNames = true)} data-testid="host-credential-all-names">{form.showAll}</Button>{/if}
        {/if}
      </div>
    </div>

    <!-- Always in the open: who saves a value here decides who may read it. -->
    <div class="border-status-warning/40 text-ui flex gap-2 rounded-lg border p-3" data-testid="host-credential-readers">
      <TriangleAlertIcon class="text-status-warning mt-0.5 size-4 shrink-0" aria-hidden="true" />
      <div class="grid min-w-0 gap-1.5">
        <p class="font-medium">{form.readers}</p>
        <p>{form.readersBody}</p>
        <p>{form.readersOutput}</p>
        {#if kind !== "file"}<p>{form.billing}</p>{/if}
      </div>
    </div>
  </form>

  <div class="border-line-soft flex shrink-0 items-center justify-end gap-2 border-t px-5 py-3 max-[899px]:pb-[calc(0.75rem+env(safe-area-inset-bottom))]" data-pdmux-popup-footer>
    <Button variant="outline" class={FOOTER_BUTTON} onclick={onClose} disabled={saving}>{form.cancel}</Button>
    <Button type="submit" form="host-credential-fields" class={FOOTER_BUTTON} disabled={saving || full.length > 0} data-testid="host-credential-save">{saving ? form.saving : form.save}</Button>
  </div>
</div>
