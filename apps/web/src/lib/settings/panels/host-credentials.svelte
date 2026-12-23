<script lang="ts">
  /**
   * The scope's host credentials: what each is, where it goes and how it stands on every host, and the ways to add,
   * change, send again and withdraw one. Only for a signed-in person who may manage the fleet; `settings-dialog.svelte`
   * draws the tab for nobody else.
   *
   * A stored value is never answered by the server, so it is nowhere on this page.
   *
   * Changes apply at once, like the connections of this window. Adding and signing in take the list's place, because
   * nothing opens over the settings window but a confirm.
   */
  import type { HostCredentialList, HostCredentialView } from "@pdmux/core";
  import ChevronDownIcon from "@lucide/svelte/icons/chevron-down";
  import KeySquareIcon from "@lucide/svelte/icons/key-square";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import { onMount } from "svelte";
  import { toast } from "svelte-sonner";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Collapsible from "#lib/components/ui/collapsible/index.js";
  import PageHeading from "#lib/dashboard/components/page-heading.svelte";
  import { useShellState } from "#lib/dashboard/shell-state.svelte.ts";
  import { credentialsApi } from "#lib/host-credentials/api.js";
  import { applyCredential, type CredentialHost } from "#lib/host-credentials/delivery.js";
  import { standings, standingTone, unsettled, withdrawal } from "#lib/host-credentials/standing.js";
  import { credentialFailure, credentialWords } from "#lib/host-credentials/words.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import ConfirmActions from "#lib/popups/confirm-actions.svelte";
  import ConfirmFrame from "#lib/popups/confirm-frame.svelte";
  import CredentialHosts from "../host-credential-hosts.svelte";
  import DeviceSignIn from "../host-credential-sign-in.svelte";
  import CredentialForm from "../host-credential-form.svelte";
  import { useSettings } from "../settings-state.svelte.js";

  const i18n = getI18n();
  const copy = $derived(i18n.t.hostCredentials);
  const shell = useShellState();
  const settings = useSettings();
  /** While something is on its way to a host the list is read again this often. */
  const REREAD_MS = 10_000;
  /** How long changes made elsewhere are gathered: a credential for thirty hosts is thirty of them, and one read. */
  const GATHER_MS = 1_000;

  let list = $state<HostCredentialList | null>(null);
  let failed = $state(false);
  let expanded = $state<string | null>(null);
  let view = $state<{ kind: "form"; row: HostCredentialView | null } | { kind: "sign-in" } | null>(null);
  let removing = $state<HostCredentialView | null>(null);
  let busy = $state(false);
  let sending = $state(false);

  // The window's own footer gives way to the form's, which has its own Cancel and Save.
  $effect(() => {
    settings?.setSubpage(view !== null);
    return () => settings?.setSubpage(false);
  });

  const connected = $derived(new Set(shell.feed.hosts.filter((host) => host.connected).map(({ id }) => id)));

  /** Answers of overlapping reads may come in any order: only the last one asked for counts. */
  let asked = 0;
  async function load(): Promise<void> {
    const mine = ++asked;
    try {
      const answer = await credentialsApi.list();
      if (mine === asked) [list, failed] = [answer, false];
    } catch {
      // What was read before stays: the page does not take back what it knew because one read failed.
      if (mine === asked) failed = true;
    }
  }
  onMount(() => void load());

  const waiting = $derived(list !== null && view === null && unsettled(list));
  $effect(() => {
    if (!waiting) return;
    const timer = setInterval(() => { if (!document.hidden) void load(); }, REREAD_MS);
    return () => clearInterval(timer);
  });

  // What was changed elsewhere. A form has its own copy, and the list is read again when it closes.
  $effect(() => {
    if (view !== null) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = shell.feed.onCredentialsChanged(() => {
      timer ??= setTimeout(() => {
        timer = undefined;
        void load();
      }, GATHER_MS);
    });
    return () => {
      stop();
      clearTimeout(timer);
    };
  });

  function closeView(): void {
    view = null;
    void load();
  }

  async function sendAgain(credential: Pick<HostCredentialView, "id" | "name">, hostId?: string): Promise<void> {
    if (sending) return;
    sending = true;
    try {
      await applyCredential(credential.id, hostId);
      toast.success(fmt(copy.applied, { name: credential.name }));
    } catch (cause) {
      toast.error(credentialFailure(cause, i18n.t));
    } finally {
      sending = false;
      await load();
    }
  }

  const leaving = $derived(removing ? withdrawal(removing.hosts, connected) : null);
  async function confirmRemove(): Promise<void> {
    if (!removing || busy) return;
    busy = true;
    try {
      await credentialsApi.remove(removing.id);
      toast.success(fmt(copy.remove.done, { name: removing.name }));
      removing = null;
      await load();
    } catch (cause) {
      toast.error(credentialFailure(cause, i18n.t));
    } finally {
      busy = false;
    }
  }

  function place(credential: HostCredentialView): string {
    if (credential.kind === "env") return credential.target;
    if (credential.kind === "file") return credential.target === "" ? fmt(copy.ownFile, { name: credential.name }) : `~/${credential.target}`;
    return (copy.logins as Record<string, string>)[credential.target] ?? credential.target;
  }

  function goesTo(credential: HostCredentialView): string[] {
    return credential.targets.map((target) =>
      "tag" in target ? fmt(copy.tag, { tag: target.tag }) : (credential.hosts.find(({ hostId }) => hostId === target.hostId)?.label ?? shell.feed.hosts.find(({ id }) => id === target.hostId)?.label ?? target.hostId));
  }

  function summary(credential: HostCredentialView): { text: string; tone: string }[] {
    const total = credential.hosts.length;
    const all = standings(credential.hosts, credential.code === "CREDENTIAL_UNREADABLE");
    if (all.length === 0) return [{ text: copy.summary.none, tone: "text-muted-foreground" }];
    if (all.length === 1 && all[0]?.standing === "applied") return [{ text: fmt(copy.summary.applied, { count: total }), tone: "text-foreground" }];
    return all.filter(({ standing }) => standing !== "applied").map(({ standing, count }, index) => ({
      text: fmt(index === 0 && count < total ? copy.summary.of : copy.summary.more, { state: copy.states[standing], count, total }),
      tone: standingTone(standing),
    }));
  }
</script>

{#if view?.kind === "form"}
  <CredentialForm row={view.row} onClose={closeView} />
{:else if view?.kind === "sign-in"}
  <DeviceSignIn onClose={closeView} />
{:else}
  <div class="flex min-h-0 flex-col gap-4 p-4 sm:p-6" data-testid="host-credentials">
    <PageHeading icon={KeySquareIcon} title={copy.title}>
      <div class="flex min-w-0 flex-1 flex-wrap justify-end gap-2">
        <Button class="tap-target" variant="outline" size="sm" onclick={() => (view = { kind: "sign-in" })} data-testid="host-credential-sign-in">{copy.signIn.open}</Button>
        <Button class="tap-target" size="sm" onclick={() => (view = { kind: "form", row: null })} data-testid="host-credential-add"><PlusIcon class="size-4" aria-hidden="true" />{copy.add}</Button>
      </div>
    </PageHeading>

    {#if failed}
      <div class="flex flex-wrap items-center gap-3" data-testid="host-credentials-failed">
        <p class="text-status-danger text-sm" role="alert">{copy.loadFailed}</p>
        <Button class="tap-target" variant="outline" size="sm" onclick={() => void load()}>{copy.retry}</Button>
      </div>
    {/if}

    {#if list === null}
      {#if !failed}<p class="text-muted-foreground text-sm" role="status">{copy.loading}</p>{/if}
    {:else if list.credentials.length === 0}
      <p class="text-muted-foreground text-sm" data-testid="host-credentials-empty">{copy.empty}</p>
    {:else}
      <ul class="border-line-soft divide-line-soft divide-y border-y" aria-label={copy.list}>
        {#each list.credentials as credential (credential.id)}
          <li data-testid={`host-credential-${credential.name}`}>
            <Collapsible.Root open={expanded === credential.id} onOpenChange={(open) => (expanded = open ? credential.id : null)}>
              <Collapsible.Trigger class="hover:bg-state-hover focus-visible:ring-ring group flex w-full min-w-0 items-start gap-3 rounded-md px-2 py-3 text-start outline-none focus-visible:ring-2">
                <span class="grid min-w-0 flex-1 gap-x-4 gap-y-1 min-[900px]:grid-cols-[minmax(0,1.2fr)_minmax(0,1.5fr)_minmax(0,1.1fr)_minmax(0,1.2fr)]">
                  <span class="text-sm font-medium wrap-anywhere">{credential.name}</span>
                  <span class="min-w-0" data-testid="host-credential-place">
                    <span class="text-muted-foreground block text-xs">{copy.kinds[credential.kind]}</span>
                    <code class="font-mono text-xs wrap-anywhere">{place(credential)}</code>
                  </span>
                  <span class="text-ui min-w-0 wrap-anywhere" data-testid="host-credential-targets">
                    {#each goesTo(credential) as target, index (index)}<span class="me-2 inline-block max-w-full">{target}</span>{:else}<span class="text-muted-foreground">{copy.noTargets}</span>{/each}
                  </span>
                  <span class="text-ui min-w-0" data-testid="host-credential-summary">
                    {#each summary(credential) as part, index (index)}<span class={["me-2 inline-block", part.tone]}>{part.text}</span>{/each}
                  </span>
                </span>
                <ChevronDownIcon class="text-muted-foreground mt-0.5 size-4 shrink-0 transition-transform group-data-[state=open]:rotate-180" aria-hidden="true" />
              </Collapsible.Trigger>
              <Collapsible.Content>
                <!-- Drawn once it is unfolded: folded rows would hold every host of every credential. -->
                {#if expanded === credential.id}
                <div class="flex flex-col gap-3 px-2 pt-2 pb-4">
                  {#if credential.code}<p class="text-status-danger text-ui" data-testid="host-credential-unreadable">{credentialWords(credential.code, i18n.t)}</p>{/if}
                  <CredentialHosts hosts={credential.hosts as CredentialHost[]} unreadable={credential.code !== null} busy={sending} onSend={(hostId) => void sendAgain(credential, hostId)} />
                  <div class="flex flex-wrap gap-2">
                    <Button class="tap-target" variant="outline" size="sm" aria-label={fmt(copy.changeName, { name: credential.name })} onclick={() => (view = { kind: "form", row: credential })} data-testid="host-credential-change">{copy.change}</Button>
                    {#if credential.hosts.length > 0}<Button class="tap-target" variant="outline" size="sm" disabled={sending} onclick={() => void sendAgain(credential)} data-testid="host-credential-apply">{copy.applyAll}</Button>{/if}
                    <Button class="tap-target" variant="outline" size="sm" aria-label={fmt(copy.revokeName, { name: credential.name })} onclick={() => (removing = credential)} data-testid="host-credential-revoke">{copy.revoke}</Button>
                  </div>
                </div>
                {/if}
              </Collapsible.Content>
            </Collapsible.Root>
          </li>
        {/each}
      </ul>
    {/if}

    {#if list && list.withdrawing.length > 0}
      <section class="flex flex-col gap-3" aria-labelledby="host-credentials-left" data-testid="host-credentials-left">
        <h3 id="host-credentials-left" class="text-sm font-medium">{copy.left.title}</h3>
        <p class="text-muted-foreground text-ui">{copy.left.body}</p>
        {#each list.withdrawing as gone (gone.id)}
          <div class="flex flex-col gap-1">
            <span class="text-ui font-medium wrap-anywhere">{gone.name}</span>
            <CredentialHosts hosts={gone.hosts as CredentialHost[]} busy={sending} onSend={(hostId) => void sendAgain(gone, hostId)} />
          </div>
        {/each}
      </section>
    {/if}
  </div>
{/if}

<ConfirmFrame
  bind:open={() => removing !== null, (next) => { if (!next && !busy) removing = null; }}
  title={fmt(copy.remove.title, { name: removing?.name ?? "" })}
  testId="host-credential-remove"
  {busy}
>
  {#if leaving}
    <ul class="flex list-disc flex-col gap-1.5 ps-5 text-sm" data-testid="host-credential-remove-what">
      {#if leaving.now > 0}<li>{fmt(copy.remove.now, { count: leaving.now })}</li>{/if}
      {#if leaving.later > 0}<li>{fmt(copy.remove.later, { count: leaving.later })}</li>{/if}
      {#if leaving.now + leaving.later === 0}<li>{copy.remove.nowhere}</li>
      {:else if leaving.sessions > 0}<li>{fmt(copy.remove.sessions, { count: leaving.sessions })}</li>
      {:else if removing?.kind === "env"}<li>{copy.remove.sessionsUnknown}</li>{/if}
      {#if removing?.kind === "login" && leaving.now + leaving.later > 0}<li>{copy.remove.logout}</li>{/if}
    </ul>
    <p class="text-status-danger text-sm">{copy.remove.issuer}</p>
  {/if}
  <ConfirmActions label={copy.remove.confirm} {busy} cancelLabel={copy.remove.cancel} testId="host-credential-remove-confirm" onCancel={() => (removing = null)} onConfirm={() => void confirmRemove()} />
</ConfirmFrame>
