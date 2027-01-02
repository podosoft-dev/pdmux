<script lang="ts">
  import DownloadIcon from "@lucide/svelte/icons/download";
  import FileIcon from "@lucide/svelte/icons/file";
  import TypeIcon from "@lucide/svelte/icons/type";
  import ZapIcon from "@lucide/svelte/icons/zap";
  import GitCompareIcon from "@lucide/svelte/icons/git-compare";
  import PopupIcon from "#lib/components/popup-icon.svelte";
  import CloudIcon from "@lucide/svelte/icons/cloud";
  import { onMount, tick } from "svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import SelectName from "#lib/components/select-name.svelte";
  import * as Card from "#lib/components/ui/card/index.js";
  import * as Dialog from "#lib/components/ui/dialog/index.js";
  import DialogClose from "#lib/popups/dialog-close.svelte";
  import * as Table from "#lib/components/ui/table/index.js";
  import DataTable from "#lib/components/data-table.svelte";
  import { formatDateTime, getI18n } from "#lib/i18n/index.js";
  import { localeNames } from "#lib/i18n/messages.js";
  import { desktopConnection, signedInToServer, workspaceName, type DesktopStatusView } from "#lib/desktop.js";
  import { conflictFields } from "#lib/desktop/conflict-fields.js";
  import LocalHostCard from "#lib/desktop/local-host-card.svelte";
  import ServerLinkCard from "#lib/desktop/server-link-card.svelte";
  import PageHeading from "#lib/dashboard/components/page-heading.svelte";
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";
  import type { ConnectionPanelData } from "../types.js";
  let { data, refresh, onConnectionChange }: { data: ConnectionPanelData; refresh: () => Promise<void>; onConnectionChange: () => void } = $props();
  const i18n = getI18n();
  let server = $state(""); let code = $state(""); let busy = $state(false); let pending = $state(false); let failed = $state(false);
  /** The workspace whose choice failed: the sign-in holds, in the workspace the app is in. */
  let missed = $state<string | null>(null);
  type Conflict = NonNullable<DesktopStatusView["conflicts"]>[number];
  let conflict = $state<Conflict | null>(null);
  const named = $derived(workspaceName(data.status, i18n.t.desktop.personal));
  /** What a conflict is about, in words: its key holds only ids. */
  function conflictName({ label, local }: Conflict): string {
    if (local.kind === "appearance") return i18n.t.desktop.conflictAppearance;
    const host = label ?? i18n.t.desktop.conflictHost;
    return local.kind === "widgets" ? `${host} · ${i18n.t.pdmux.card.settings}` : host;
  }
  const differing = $derived.by(() => {
    if (!conflict) return [];
    const { dash, desktop, language, theme, workflows } = i18n.t;
    return conflictFields(conflict, {
      name: dash.hosts.label, address: dash.hosts.address, description: dash.hosts.description, tags: dash.hosts.tags, services: dash.hosts.services,
      repositories: dash.gitRoots.title, order: dash.hosts.sortOrder, state: dash.hosts.state, theme: desktop.preferences.appTheme, themes: theme, language: language.label, languages: localeNames,
      widgets: dash.widgets, card: desktop.conflictCard, expanded: desktop.conflictExpanded, collapsed: desktop.conflictCollapsed,
      on: workflows.editor.stateOn, off: workflows.editor.stateOff, none: desktop.conflictNone, deleted: desktop.conflictDeleted,
    });
  });
  const columns = $derived([{ key: "key", icon: TypeIcon, label: i18n.t.desktop.item }, { key: "action", icon: ZapIcon, label: i18n.t.desktop.review }]);
  onMount(() => { server = data.status.serverUrl ?? ""; const timer = setInterval(() => { void refresh(); }, 5_000); return () => clearInterval(timer); });
  async function run(action: () => Promise<unknown>): Promise<void> {
    busy = true; failed = false; missed = null;
    try { await action(); await refresh(); } catch { failed = true; } finally { busy = false; }
  }
  async function change(action: () => Promise<unknown>): Promise<void> {
    onConnectionChange();
    await run(action);
  }
  async function connect(): Promise<void> { const bridge = desktopConnection(); if (bridge) { await bridge.connect(server); pending = true; } }
  async function authenticate(): Promise<void> { const bridge = desktopConnection(); if (bridge) { await bridge.authenticate(code); pending = false; code = ""; } }
  /** The one the app is in, never the one asked for: after a change that failed the list must offer that one again. */
  const workspace = $derived(data.status.scopeId?.startsWith("personal:") ? "personal" : data.status.scopeId ?? "personal");
  async function chooseWorkspace(chosen: string): Promise<void> {
    await change(async () => { await desktopConnection()?.workspace(chosen === "personal" ? null : chosen); });
    if (!failed) return;
    // Said only while the app is elsewhere: after a lost connection it can still arrive there by itself.
    failed = false; missed = chosen;
    await refresh().catch(() => undefined);
    await tick();
    // The control can stand at the window's lower edge: the line under it is brought into sight.
    document.getElementById("desktop-workspace-failed")?.scrollIntoView({ block: "nearest" });
  }
  const workspaceFailed = $derived(missed !== null && missed !== workspace);
  /** Whether the list of workspaces is drawn: a failed change is said under it, else at the card's foot. */
  const choosing = $derived(Boolean(data.status.connected && data.status.organizations?.length));
  async function download(file: string): Promise<void> {
    const response = await fetch(`/api/desktop/agents/${data.agents?.version}/prefetch`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ file }) });
    if (!response.ok) throw new Error("DESKTOP_AGENT_DOWNLOAD_FAILED");
  }
  async function resolve(choice: "local" | "server"): Promise<void> {
    if (!conflict) return;
    const response = await fetch("/api/desktop/resolve", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: conflict.key, choice }) });
    if (!response.ok) throw new Error("DESKTOP_SYNC_FAILED"); conflict = null;
  }
</script>
{#snippet failedChange()}<p id="desktop-workspace-failed" class="text-status-danger text-sm" role="alert">{i18n.t.desktop.actionFailed}</p>{/snippet}
<div class="flex h-full min-h-0 flex-col gap-5 overflow-y-auto p-6 [scrollbar-width:thin]" data-pdmux-region="page" data-testid="desktop-connection">
  <PageHeading icon={CloudIcon} title={i18n.t.desktop.title} />
  <LocalHostCard />
  {#if data.status.local}
    <Card.Root class="shrink-0">
      <Card.Header><Card.Title class="flex items-center gap-1">{i18n.t.desktop.server}<InfoHint label={i18n.t.desktop.server} text={`${i18n.t.desktop.sharing}\n${i18n.t.desktop.offlineCache}`} /></Card.Title></Card.Header>
      <Card.Content class="space-y-4">
        <p class="text-sm" role="status">{data.status.connected ? (data.status.bridgeConnected ? i18n.t.desktop.connected : i18n.t.desktop.reconnecting) : signedInToServer(data.status) ? i18n.t.desktop.reconnecting : i18n.t.desktop.localOnly}</p>
        <p class="text-muted-foreground text-sm" data-testid="desktop-share-summary">{data.status.notShared ? i18n.t.desktop.notShared : i18n.t.desktop.shareSummary}</p>
        {#if data.status.serverUrl}<p class="text-muted-foreground break-all text-sm">{data.status.serverUrl}{#if named}{` · ${named}`}{/if}</p>{/if}
        {#if choosing && data.status.organizations}
          <div class="grid max-w-xl gap-2"><Label for="desktop-workspace">{i18n.t.desktop.workspace}</Label>
            <Select.Root type="single" bind:value={() => workspace, value => { void chooseWorkspace(value); }}>
              <Select.Trigger id="desktop-workspace" aria-describedby={workspaceFailed ? "desktop-workspace-failed" : undefined} disabled={busy} class="min-w-0 max-w-full" title={named ?? i18n.t.desktop.personal}><SelectName text={named ?? i18n.t.desktop.personal} /></Select.Trigger>
              <Select.Content><Select.Item value="personal">{i18n.t.desktop.personal}</Select.Item>{#each data.status.organizations as organization (organization.id)}<Select.Item value={organization.id}><SelectName text={organization.name} wrap /></Select.Item>{/each}</Select.Content>
            </Select.Root>
            {#if workspaceFailed}{@render failedChange()}{/if}
          </div>
        {/if}
        {#if data.status.lastSync}<p class="text-muted-foreground text-xs">{i18n.t.desktop.lastSync}: {formatDateTime(data.status.lastSync)}</p>{/if}
        <div class="grid max-w-xl gap-2"><Label for="desktop-server">{i18n.t.desktop.serverUrl}</Label><Input id="desktop-server" type="url" bind:value={server} placeholder="https://example.com" disabled={busy} /></div>
        <div class="flex flex-wrap gap-2">
          <Button onclick={() => change(connect)} disabled={busy || !server}>{i18n.t.desktop.signIn}</Button>
          {#if signedInToServer(data.status)}<Button variant="outline" onclick={() => change(async () => { await desktopConnection()?.disconnect(); pending = false; })} disabled={busy}>{i18n.t.desktop.signOut}</Button>{/if}
        </div>
        {#if pending}
          <p class="text-muted-foreground text-sm">{i18n.t.desktop.browserPending}</p>
          <div class="grid max-w-xl gap-2"><Label for="desktop-code">{i18n.t.desktop.code}</Label><Input id="desktop-code" bind:value={code} autocomplete="off" /></div>
          <Button variant="outline" disabled={busy || code.length < 32} onclick={() => change(authenticate)}>{i18n.t.desktop.complete}</Button>
        {/if}
        {#if workspaceFailed}{#if !choosing}{@render failedChange()}{/if}
        {:else if failed || data.status.error}<p class="text-status-danger text-sm" role="alert">{i18n.t.desktop.failed}</p>{/if}
      </Card.Content>
    </Card.Root>
    <ServerLinkCard notShared={data.status.notShared === true} />
    <Card.Root class="shrink-0">
      <Card.Header><Card.Title class="flex items-center gap-1">{i18n.t.desktop.conflicts}<InfoHint label={i18n.t.desktop.conflicts} text={i18n.t.desktop.conflictDescription} /></Card.Title></Card.Header>
      <Card.Content>
        <DataTable {columns} rows={data.status.conflicts ?? []} empty={i18n.t.desktop.noConflicts}>
          {#snippet row(item)}<Table.Cell class="max-w-xs truncate" title={conflictName(item)}>{conflictName(item)}</Table.Cell><Table.Cell><Button size="sm" variant="outline" onclick={() => { conflict = item; }}>{i18n.t.desktop.review}</Button></Table.Cell>{/snippet}
        </DataTable>
      </Card.Content>
    </Card.Root>
    {#if data.agents}
      <Card.Root class="shrink-0"><Card.Header><Card.Title class="flex items-center gap-1">{i18n.t.desktop.agents}<InfoHint label={i18n.t.desktop.agents} text={i18n.t.desktop.agentDescription} /></Card.Title></Card.Header><Card.Content>
        <DataTable columns={[{ key: "file", icon: FileIcon, label: i18n.t.desktop.item }, { key: "available", icon: DownloadIcon, label: i18n.t.desktop.download }]} rows={data.agents.artifacts}>
          {#snippet row(item)}<Table.Cell class="text-xs">{item.file}</Table.Cell><Table.Cell>{#if item.available}<span class="text-muted-foreground text-sm">{i18n.t.desktop.available}</span>{:else}<Button size="sm" variant="outline" disabled={busy} onclick={() => run(() => download(item.file))}>{i18n.t.desktop.download}</Button>{/if}</Table.Cell>{/snippet}
        </DataTable>
      </Card.Content></Card.Root>
    {/if}
  {:else}<p>{i18n.t.desktop.desktopRequired}</p>{/if}
</div>
<Dialog.Root open={Boolean(conflict)} onOpenChange={open => { if (!open) conflict = null; }}>
  <Dialog.Content showCloseButton={false} class="max-h-[85vh] overflow-y-auto sm:max-w-3xl">
    <Dialog.Header><Dialog.Title class="flex items-center gap-2"><PopupIcon icon={GitCompareIcon} />{i18n.t.desktop.review}</Dialog.Title><Dialog.Description>{conflict ? conflictName(conflict) : ""}</Dialog.Description></Dialog.Header>
    {#if differing.length > 0}
      <div class="grid min-w-0 gap-3 text-sm" data-testid="desktop-conflict-fields">
        <div class="grid grid-cols-2 gap-3 border-b pb-2 font-medium"><span>{i18n.t.desktop.localValue}</span><span>{i18n.t.desktop.serverValue}</span></div>
        {#each differing as field (field.name)}
          <section class="min-w-0"><h2 class="text-muted-foreground mb-1 text-xs">{field.name}</h2>
            <div class="grid grid-cols-2 gap-3"><p class="min-w-0 break-words whitespace-pre-line">{field.local}</p><p class="min-w-0 break-words whitespace-pre-line">{field.server}</p></div>
          </section>
        {/each}
      </div>
    {:else}<p class="text-sm" data-testid="desktop-conflict-same">{i18n.t.desktop.conflictSame}</p>{/if}
    <Dialog.Footer><Button variant="outline" disabled={busy} onclick={() => run(() => resolve("server"))}>{i18n.t.desktop.useServer}</Button><Button disabled={busy} onclick={() => run(() => resolve("local"))}>{i18n.t.desktop.useLocal}</Button></Dialog.Footer>
    <DialogClose />
  </Dialog.Content>
</Dialog.Root>
