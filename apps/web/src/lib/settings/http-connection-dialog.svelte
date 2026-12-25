<script lang="ts">
  /**
   * One HTTP connection: where an `http.request` goes, which methods it may use and
   * which headers go with it.
   *
   * ⚠ A SAVED HEADER'S VALUE IS NEVER SHOWN, BECAUSE IT IS NEVER SENT HERE. An edit lists
   * the saved headers by name with an empty value, which means "keep it"; typing a value
   * replaces it. Only at the same address: once it changes, each saved header needs its value
   * again (`sameAddress`), and the form says so before Save. The form checks what the server checks (`httpConnectionProblems`).
   */
  import {
    HTTP_CONNECTION_KINDS,
    httpConnectionProblems,
    isIssueTrackerKind,
    ISSUE_TRACKER_DEFAULT_BASE_URL,
    ISSUE_TRACKER_METHODS,
    JIRA_DEPLOYMENTS,
    sameAddress,
    WORKFLOW_HTTP_METHODS,
    type HttpConnectionKind,
    type JiraDeployment,
  } from "@pdmux/core";
  import GlobeIcon from "@lucide/svelte/icons/globe";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import XIcon from "@lucide/svelte/icons/x";
  import { toast } from "svelte-sonner";
  import PopupIcon from "#lib/components/popup-icon.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import ChevronLeftIcon from "@lucide/svelte/icons/chevron-left";
  import { Checkbox } from "#lib/components/ui/checkbox/index.js";
  import * as Dialog from "#lib/components/ui/dialog/index.js";
  import DialogClose from "#lib/popups/dialog-close.svelte";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import { Switch } from "#lib/components/ui/switch/index.js";
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";
  import { errorCode } from "#lib/dashboard/api.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { connectionsApi, type HttpConnectionBody, type HttpConnectionRow } from "#lib/workflows/connections.js";

  let {
    open = $bindable(false),
    inline = false,
    row,
    mayUseInternal = true,
    onSaved,
    onStale,
  }: {
    open?: boolean;
    /**
     * Drawn in place of the list it edits (the settings window's AI programs and HTTP connections
     * tabs), with a back button, instead of as a dialog over the window: nothing opens over the
     * settings window but a confirm (contract §6 rule 4).
     */
    inline?: boolean;
    /** The connection being edited; null adds a new one. */
    row: HttpConnectionRow | null;
    /** Whether the reader may make a connection internal, or change the address of an internal one. */
    mayUseInternal?: boolean;
    onSaved?: (row: HttpConnectionRow) => void;
    /** Somebody else changed the connection meanwhile: `row` is not what is stored any more. */
    onStale?: () => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.httpConnections);
  interface HeaderDraft {
    name: string;
    value: string;
    /** Saved before this edit: an empty value keeps it. */
    saved: boolean;
  }
  interface Draft {
    name: string;
    baseUrl: string;
    methods: string[];
    headers: HeaderDraft[];
    internal: boolean;
    kind: HttpConnectionKind;
    deployment: JiraDeployment;
    siteUrl: string;
  }
  let draft = $state<Draft>(blank());
  let saving = $state(false);
  let failure = $state<string | null>(null);
  let touched = $state(false);
  let content = $state<HTMLElement | null>(null);
  let form = $state<HTMLElement | null>(null);

  function blank(): Draft {
    return { name: "", baseUrl: "https://", methods: ["GET", "POST"], headers: [{ name: "Authorization", value: "", saved: false }], internal: false, kind: "http", deployment: "cloud", siteUrl: "" };
  }

  /**
   * A new kind brings what it needs: every method its steps use, and its usual address when
   * the field still holds nothing of the person's own (empty, or the last kind's default).
   */
  function chooseKind(kind: HttpConnectionKind): void {
    const previous = draft.kind;
    draft.kind = kind;
    if (!isIssueTrackerKind(kind)) return;
    // The last tracker's own set is not the person's choice: it goes with that tracker.
    const previousSet = isIssueTrackerKind(previous) ? [...ISSUE_TRACKER_METHODS[previous]].sort().join() : null;
    const kept = previousSet !== null && [...draft.methods].sort().join() === previousSet ? [] : draft.methods;
    draft.methods = [...new Set([...kept, ...ISSUE_TRACKER_METHODS[kind]])];
    const untouched = draft.baseUrl.trim() === "" || draft.baseUrl.trim() === "https://" || (isIssueTrackerKind(previous) && draft.baseUrl === ISSUE_TRACKER_DEFAULT_BASE_URL[previous]);
    if (untouched) draft.baseUrl = ISSUE_TRACKER_DEFAULT_BASE_URL[kind];
  }

  /** What goes in the Authorization header for this kind, in words. */
  const authHint = $derived.by((): string => {
    if (draft.kind === "github") return copy.dialog.authGithub;
    if (draft.kind === "jira") return draft.deployment === "datacenter" ? copy.dialog.authJiraDatacenter : copy.dialog.authJiraCloud;
    return "";
  });

  $effect(() => {
    if (open) {
      draft = row
        ? {
            name: row.name,
            baseUrl: row.baseUrl,
            methods: [...row.methods],
            headers: row.headerNames.map((name) => ({ name, value: "", saved: true })),
            internal: row.internal,
            kind: row.kind,
            deployment: row.deployment ?? "cloud",
            siteUrl: row.siteUrl ?? "",
          }
        : blank();
      failure = null;
      touched = false;
    }
  });

  const body = $derived.by((): HttpConnectionBody => ({
    name: draft.name.trim(),
    baseUrl: draft.baseUrl.trim(),
    methods: WORKFLOW_HTTP_METHODS.filter((method) => draft.methods.includes(method)),
    headers: draft.headers
      .filter((header) => header.name.trim() !== "")
      .map((header) => ({ name: header.name.trim(), ...(header.saved && header.value === "" ? {} : { value: header.value }) })),
    internal: draft.internal,
    kind: draft.kind,
    // Jira's settings go only with a Jira connection: the server refuses them on any other.
    deployment: draft.kind === "jira" ? draft.deployment : null,
    siteUrl: draft.kind === "jira" && draft.siteUrl.trim() !== "" ? draft.siteUrl.trim() : null,
  }));
  const title = $derived(row ? fmt(copy.dialog.titleEdit, { name: row.name }) : copy.dialog.titleNew);
  const moved = $derived(row !== null && !sameAddress(row.baseUrl, draft.baseUrl));
  const savedNames = $derived(moved ? [] : (row?.headerNames ?? []));
  const missing = (header: HeaderDraft): boolean => moved && header.saved && header.value === "";
  const asksAgain = $derived(draft.headers.some(missing));
  const problems = $derived(httpConnectionProblems(body, savedNames));

  function problemOf(field: string): string | null {
    if (!touched) return null;
    // A saved header without its value is said above the headers, as soon as the address changes.
    const problem = problems.find((entry) => entry.field === field && entry.code !== "CONNECTION_HEADER_VALUE_REQUIRED");
    return problem ? ((copy.errors as Record<string, string>)[problem.code] ?? copy.errors.other) : null;
  }

  function toggleMethod(method: string, on: boolean): void {
    draft.methods = on ? [...new Set([...draft.methods, method])] : draft.methods.filter((value) => value !== method);
  }

  async function save(event: Event): Promise<void> {
    event.preventDefault();
    touched = true;
    if (problems.length > 0 || saving) {
      // The headers can be below what is in view: go to the first one that waits for its value.
      if (problems.every((entry) => entry.code === "CONNECTION_HEADER_VALUE_REQUIRED")) form?.querySelector<HTMLElement>("[data-asks-again]")?.focus();
      return;
    }
    saving = true;
    failure = null;
    try {
      const saved = row ? await connectionsApi.update(row.id, body) : await connectionsApi.create(body);
      toast.success(fmt(copy.saved, { name: saved.name }));
      open = false;
      onSaved?.(saved);
    } catch (cause) {
      const code = errorCode(cause);
      if (code === "CONNECTION_CHANGED") onStale?.();
      failure = (copy.errors as Record<string, string>)[code] ?? copy.errors.other;
    } finally {
      saving = false;
    }
  }
</script>

{#if inline}
  {#if open}
    <div class="flex h-full min-h-0 flex-col" data-testid="http-connection-dialog" data-pdmux-inline-editor>
      <div class="border-line-soft flex h-11 shrink-0 items-center gap-1 border-b ps-1 pe-4 text-ui">
        <Button variant="ghost" size="icon" class="pointer-coarse:size-11" onclick={() => (open = false)} disabled={saving} aria-label={copy.title} data-testid="http-connection-dialog-back"><ChevronLeftIcon class="size-4" aria-hidden="true" /></Button>
        <span class="text-muted-foreground shrink-0">{copy.title}</span>
        <span class="text-muted-foreground" aria-hidden="true">/</span>
        <span class="min-w-0 truncate font-medium">{row ? row.name : copy.dialog.titleNew}</span>
        <InfoHint label={title} text={copy.dialog.description} />
      </div>
      {@render formBody()}
      <div class="border-line-soft flex shrink-0 items-center justify-end gap-2 border-t px-5 py-3 max-[899px]:[&>*]:h-11 max-[899px]:[&>*]:flex-1" data-pdmux-popup-footer>
        {@render actions()}
      </div>
    </div>
  {/if}
{:else}
<Dialog.Root bind:open>
  <!-- Focus goes to the dialog, not its first field: on a phone a focused input raises the keyboard over the form. -->
  <Dialog.Content showCloseButton={false} bind:ref={content} tabindex={-1} class="flex max-h-[calc(100dvh-2rem)] flex-col gap-0 p-0 sm:max-w-xl" data-testid="http-connection-dialog"
    onOpenAutoFocus={(event) => { event.preventDefault(); content?.focus(); }}>
    <Dialog.Header class="min-w-0 border-b p-4 pr-12">
      <div class="flex min-w-0 items-center gap-1">
        <Dialog.Title class="flex min-w-0 items-center gap-2"><PopupIcon icon={GlobeIcon} /><span class="min-w-0 truncate">{title}</span></Dialog.Title>
        <span class="-my-3 inline-flex"><InfoHint label={title} text={copy.dialog.description} /></span>
      </div>
      <Dialog.Description class="sr-only">{copy.dialog.description}</Dialog.Description>
    </Dialog.Header>
    {@render formBody()}

    <Dialog.Footer class="mx-0 mb-0 flex-row justify-end gap-2 border-t p-4">
      {@render actions()}
    </Dialog.Footer>
    <DialogClose />
  </Dialog.Content>
</Dialog.Root>
{/if}

{#snippet formBody()}
    <form bind:this={form} id="http-connection-form" class="grid min-h-0 flex-1 content-start gap-4 overflow-y-auto p-4" onsubmit={save}>
      {#if failure}<p class="border-status-danger/40 bg-status-danger/5 text-status-danger rounded-md border p-2 text-sm" role="alert" data-testid="http-connection-failure">{failure}</p>{/if}
      <div class="grid content-start gap-1.5" data-testid="http-connection-field-name">
        <Label for="http-connection-name">{copy.dialog.name}</Label>
        <Input id="http-connection-name" class="font-mono text-sm" value={draft.name} disabled={row !== null} aria-invalid={problemOf("name") !== null}
          oninput={(event) => { draft.name = event.currentTarget.value; }} />
        {#if problemOf("name")}<p class="text-status-danger text-xs" data-testid="http-connection-problem">{problemOf("name")}</p>{/if}
        <p class="text-muted-foreground text-xs">{copy.dialog.nameFixed}</p>
      </div>
      <div class="grid content-start gap-1.5" data-testid="http-connection-field-kind">
        <div class="flex items-center gap-1">
          <Label for="http-connection-kind">{copy.dialog.kind}</Label>
          <span class="-my-3 inline-flex pointer-coarse:my-0"><InfoHint label={copy.dialog.kind} text={copy.dialog.kindHint} descriptionId="http-connection-kind-help" /></span>
        </div>
        <Select.Root type="single" value={draft.kind} onValueChange={(value) => chooseKind(value as HttpConnectionKind)}>
          <Select.Trigger id="http-connection-kind" class="w-full" aria-describedby="http-connection-kind-help" data-testid="http-connection-kind">{copy.kinds[draft.kind]}</Select.Trigger>
          <Select.Content>
            {#each HTTP_CONNECTION_KINDS as kind (kind)}<Select.Item value={kind} data-testid={`http-connection-kind-${kind}`}>{copy.kinds[kind]}</Select.Item>{/each}
          </Select.Content>
        </Select.Root>
      </div>
      {#if draft.kind === "jira"}
        <div class="grid content-start gap-1.5" data-testid="http-connection-field-deployment">
          <Label for="http-connection-deployment">{copy.dialog.deployment}</Label>
          <Select.Root type="single" value={draft.deployment} onValueChange={(value) => { draft.deployment = value as JiraDeployment; }}>
            <Select.Trigger id="http-connection-deployment" class="w-full" data-testid="http-connection-deployment">{copy.deployments[draft.deployment]}</Select.Trigger>
            <Select.Content>
              {#each JIRA_DEPLOYMENTS as deployment (deployment)}<Select.Item value={deployment}>{copy.deployments[deployment]}</Select.Item>{/each}
            </Select.Content>
          </Select.Root>
          {#if problemOf("deployment")}<p class="text-status-danger text-xs" data-testid="http-connection-problem">{problemOf("deployment")}</p>{/if}
        </div>
      {/if}
      <div class="grid content-start gap-1.5" data-testid="http-connection-field-baseUrl">
        <div class="flex items-center gap-1">
          <Label for="http-connection-url">{copy.dialog.baseUrl}</Label>
          <span class="-my-3 inline-flex pointer-coarse:my-0"><InfoHint label={copy.dialog.baseUrl} text={copy.dialog.baseUrlHint} descriptionId="http-connection-url-help" /></span>
        </div>
        <Input id="http-connection-url" class="font-mono text-sm" value={draft.baseUrl} inputmode="url" aria-describedby="http-connection-url-help" aria-invalid={problemOf("baseUrl") !== null}
          oninput={(event) => { draft.baseUrl = event.currentTarget.value; }} />
        {#if problemOf("baseUrl")}<p class="text-status-danger text-xs" data-testid="http-connection-problem">{problemOf("baseUrl")}</p>{/if}
      </div>
      {#if draft.kind === "jira"}
        <div class="grid content-start gap-1.5" data-testid="http-connection-field-siteUrl">
          <Label for="http-connection-site">{copy.dialog.siteUrl}</Label>
          <Input id="http-connection-site" class="font-mono text-sm" value={draft.siteUrl} inputmode="url" placeholder="https://your-site.atlassian.net" aria-invalid={problemOf("siteUrl") !== null}
            oninput={(event) => { draft.siteUrl = event.currentTarget.value; }} />
          {#if problemOf("siteUrl")}<p class="text-status-danger text-xs" data-testid="http-connection-problem">{problemOf("siteUrl")}</p>{/if}
          <p class="text-muted-foreground text-xs">{copy.dialog.siteUrlWhen}</p>
        </div>
      {/if}
      <fieldset class="grid gap-2" data-testid="http-connection-field-methods">
        <legend class="text-sm font-medium">{copy.dialog.methods}</legend>
        <div class="flex flex-wrap gap-x-4 gap-y-2">
          {#each WORKFLOW_HTTP_METHODS as method (method)}
            <Label class="flex items-center gap-2 font-mono text-xs font-normal">
              <Checkbox checked={draft.methods.includes(method)} onCheckedChange={(checked) => toggleMethod(method, checked === true)} data-testid={`http-connection-method-${method}`} />{method}
            </Label>
          {/each}
        </div>
        {#if problemOf("methods")}<p class="text-status-danger text-xs" data-testid="http-connection-problem">{problemOf("methods")}</p>{/if}
      </fieldset>
      <fieldset class="grid gap-2" data-testid="http-connection-field-headers">
        <legend class="text-sm font-medium">{copy.dialog.headers}</legend>
        {#if asksAgain}
          <p id="http-connection-headers-moved" class="text-status-danger text-xs" role="status" data-testid="http-connection-headers-moved">{copy.dialog.headersMoved}</p>
        {:else}
          <p class="text-muted-foreground text-xs">{copy.dialog.headersStored}</p>
        {/if}
        {#if authHint}<p class="text-muted-foreground text-xs" data-testid="http-connection-auth-hint">{authHint}</p>{/if}
        {#each draft.headers as header, index (index)}
          <div class="flex items-center gap-2" data-testid="http-connection-header-row">
            <Input class="w-40 shrink-0 font-mono text-xs" aria-label={copy.dialog.headerName} value={header.name} disabled={header.saved}
              oninput={(event) => { header.name = event.currentTarget.value; }} />
            <Input class="min-w-0 flex-1 font-mono text-xs" type="password" autocomplete="off" aria-label={fmt(copy.dialog.headerValue, { name: header.name || "…" })}
              placeholder={missing(header) ? copy.dialog.headerAgain : header.saved ? copy.dialog.headerKept : copy.dialog.headerValuePlaceholder} value={header.value}
              data-asks-again={missing(header) || undefined} aria-invalid={missing(header) || undefined} aria-describedby={missing(header) ? "http-connection-headers-moved" : undefined}
              oninput={(event) => { header.value = event.currentTarget.value; }} />
            <Button variant="ghost" size="icon-sm" class="shrink-0 pointer-coarse:size-11" aria-label={fmt(copy.dialog.removeHeader, { name: header.name || "…" })}
              onclick={() => { draft.headers = draft.headers.filter((_, at) => at !== index); }}>
              <XIcon class="size-4" aria-hidden="true" />
            </Button>
          </div>
        {/each}
        <Button variant="outline" size="sm" class="w-fit" onclick={() => { draft.headers = [...draft.headers, { name: "", value: "", saved: false }]; }} data-testid="http-connection-add-header">
          <PlusIcon class="size-4" aria-hidden="true" />{copy.dialog.addHeader}
        </Button>
        {#if problemOf("headers")}<p class="text-status-danger text-xs" data-testid="http-connection-problem">{problemOf("headers")}</p>{/if}
      </fieldset>
      <div class="grid gap-1.5 border-t pt-4">
        <Label class="flex items-center gap-2 font-normal">
          <!-- One that is internal can be switched off by anyone who may edit it, and back on before it is saved. -->
          <Switch checked={draft.internal} disabled={!mayUseInternal && !row?.internal} aria-describedby="http-connection-internal-help" onCheckedChange={(checked) => { draft.internal = checked; }} data-testid="http-connection-internal" />
          {copy.dialog.internal}
        </Label>
        <div id="http-connection-internal-help" class="text-muted-foreground grid gap-1 text-xs">
          {#if mayUseInternal || row?.internal}<p>{copy.dialog.internalHint}</p>{/if}
          {#if !mayUseInternal}<p data-testid="http-connection-internal-closed">{copy.dialog.internalClosed}</p>{/if}
        </div>
      </div>
    </form>
{/snippet}

{#snippet actions()}
      <Button variant="outline" onclick={() => (open = false)} disabled={saving}>{copy.dialog.cancel}</Button>
      <Button type="submit" form="http-connection-form" disabled={saving} data-testid="http-connection-save">{saving ? copy.dialog.saving : copy.dialog.save}</Button>
{/snippet}
