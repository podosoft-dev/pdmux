<script lang="ts">
  /**
   * Signing a CLI in on one host with a device code: the host is chosen, the CLI there prints a code, and the person
   * types it on the program's own page.
   *
   * ⚠ THE CODE IS ONLY HERE. The server keeps it in memory, so leaving this page stops the sign-in: nobody could enter
   * the code afterwards, and the CLI on the host would wait for it until it gives up.
   */
  import ChevronLeftIcon from "@lucide/svelte/icons/chevron-left";
  import { onDestroy } from "svelte";
  import { toast } from "svelte-sonner";
  import { writeClipboard } from "@pdmux/ui";
  import SelectName from "#lib/components/select-name.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import * as ToggleGroup from "#lib/components/ui/toggle-group/index.js";
  import { errorCode } from "#lib/dashboard/api.js";
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";
  import { useShellState } from "#lib/dashboard/shell-state.svelte.ts";
  import { DEVICE_SIGN_IN_PROGRAMS, signInLink, signInOfKey, signInsApi, type DeviceSignInProgram, type DeviceSignInView } from "#lib/host-credentials/delivery.js";
  import { credentialWords } from "#lib/host-credentials/words.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { FOOTER_BUTTON } from "#lib/popups/popup-classes.js";
  import { SELECT_NAME_CONTENT } from "#lib/select-name-content.js";
  import { scopeHosts } from "#lib/host-credentials/scope-hosts.svelte.js";

  let { onClose }: { onClose: () => void } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.hostCredentials.signIn);
  const shell = useShellState();
  const scope = scopeHosts(shell);
  const hosts = $derived(scope.hosts.filter((host) => host.connected && host.enabled));
  const POLL_MS = 2000;

  let program = $state<DeviceSignInProgram>(DEVICE_SIGN_IN_PROGRAMS[0]);
  let hostId = $state("");
  let current = $state<DeviceSignInView | null>(null);
  let starting = $state(false);
  let failure = $state<string | null>(null);
  let unreachable = $state(false);
  /** One of the person's API keys is signing the chosen host in: it goes on until the person stops it. */
  let ofKey = $state<{ id: string; key: string } | null>(null);
  let now = $state(Date.now());
  /** The host's name as it was chosen: the fleet may lose the host while the sign-in runs. */
  let hostLabel = $state("");

  const phase = $derived(ofKey ? "of-key" : failure ? "failed" : starting ? "preparing" : (current?.state ?? "choose"));
  const live = $derived(current !== null && failure === null && (current.state === "preparing" || current.state === "waiting"));
  const link = $derived(signInLink(current?.url ?? null));
  const minutes = $derived(current?.expiresAt ? Math.floor((Date.parse(current.expiresAt) - now) / 60_000) : null);

  let gone = false;
  function stop(signIn: DeviceSignInView): void {
    // Nothing to say when it fails: the sign-in ends by itself when its time is over.
    void signInsApi.stop(signIn.hostId, signIn.id).catch(() => undefined);
  }
  onDestroy(() => {
    gone = true;
    if (current && live) stop(current);
  });

  async function start(): Promise<void> {
    const host = hosts.find(({ id }) => id === hostId);
    if (!host || starting) return;
    [starting, failure, current, unreachable, hostLabel, ofKey] = [true, null, null, false, host.label, null];
    try {
      const started = await signInsApi.start(host.id, program);
      // Left while the answer was on its way.
      if (gone) stop(started);
      else current = started;
    } catch (cause) {
      ofKey = signInOfKey(cause);
      if (!ofKey) failure = credentialWords(errorCode(cause), i18n.t);
    } finally {
      starting = false;
      now = Date.now();
    }
  }

  async function takeOver(): Promise<void> {
    if (!ofKey || starting) return;
    const { id } = ofKey;
    starting = true;
    try {
      await signInsApi.stop(hostId, id);
    } catch (cause) {
      // Over meanwhile: then the host is free.
      if (errorCode(cause) !== "SIGN_IN_NOT_FOUND") [ofKey, failure] = [null, credentialWords(errorCode(cause), i18n.t)];
    } finally {
      starting = false;
    }
    if (!failure && !gone) await start();
  }

  async function ask(asked: DeviceSignInView): Promise<void> {
    now = Date.now();
    try {
      const answer = await signInsApi.get(asked.hostId, asked.id);
      if (current?.id === asked.id) [current, unreachable] = [answer, false];
    } catch (cause) {
      if (current?.id !== asked.id) return;
      if (errorCode(cause) === "SIGN_IN_NOT_FOUND") failure = credentialWords("SIGN_IN_NOT_FOUND", i18n.t);
      else unreachable = true;
    }
  }
  /** Counts the answers, failed ones too: each one asks for the next. */
  let asks = $state(0);
  $effect(() => {
    void asks;
    if (!live || !current) return;
    const asked = current;
    const timer = setTimeout(() => void ask(asked).finally(() => (asks += 1)), POLL_MS);
    return () => clearTimeout(timer);
  });

  async function copyCode(): Promise<void> {
    if (current?.userCode && await writeClipboard(current.userCode)) toast.success(copy.copied);
    else toast.error(copy.copyFailed);
  }

  function again(): void {
    [current, failure] = [null, null];
    void start();
  }
</script>

<div class="flex h-full min-h-0 flex-col" data-testid="device-sign-in" data-phase={phase} data-pdmux-inline-editor>
  <div class="border-line-soft flex min-h-11 shrink-0 items-center gap-1 border-b ps-1 pe-4 text-ui">
    <Button variant="ghost" size="icon" class="pointer-coarse:size-11" onclick={onClose} aria-label={i18n.t.hostCredentials.title} data-testid="device-sign-in-back"><ChevronLeftIcon class="size-4" aria-hidden="true" /></Button>
    <h3 class="min-w-0 truncate font-medium">{copy.title}</h3>
    <InfoHint label={copy.title} text={copy.help} />
  </div>

  <div class="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4 sm:p-6">
    {#if phase === "choose"}
      <div class="grid max-w-md gap-1.5">
        <Label for="device-sign-in-host">{copy.host}</Label>
        {#if hosts.length === 0}
          <p class="text-muted-foreground text-sm" data-testid="device-sign-in-no-hosts">{copy.noHosts}</p>
        {:else}
          <Select.Root type="single" bind:value={hostId}>
            <Select.Trigger id="device-sign-in-host" class="tap-target w-full min-w-0" data-testid="device-sign-in-host"><SelectName text={hosts.find(({ id }) => id === hostId)?.label ?? copy.chooseHost} /></Select.Trigger>
            <Select.Content class={SELECT_NAME_CONTENT}>
              {#each hosts as host (host.id)}<Select.Item class="tap-target" value={host.id}><SelectName text={host.label} wrap /></Select.Item>{/each}
            </Select.Content>
          </Select.Root>
        {/if}
      </div>
      <div class="grid gap-1.5">
        <span id="device-sign-in-program" class="text-sm font-medium">{copy.program}</span>
        <ToggleGroup.Root type="single" variant="outline" aria-labelledby="device-sign-in-program" bind:value={() => program, (next) => { if (next) program = next as DeviceSignInProgram; }}>
          {#each DEVICE_SIGN_IN_PROGRAMS as cli (cli)}<ToggleGroup.Item value={cli} class="tap-target data-[state=on]:bg-state-selected px-3 font-mono" data-testid={`device-sign-in-program-${cli}`}>{cli}</ToggleGroup.Item>{/each}
        </ToggleGroup.Root>
      </div>
    {:else}
      <div class="mx-auto flex w-full max-w-md flex-col gap-4">
        <p class="text-base font-semibold wrap-anywhere">{fmt(copy.heading, { program, host: hostLabel })}</p>
        <div class="flex flex-col gap-4" aria-live="polite">
          {#if phase === "preparing"}
            <p class="text-muted-foreground text-sm" data-testid="device-sign-in-preparing">{copy.preparing}</p>
          {:else if phase === "of-key" && ofKey}
            <p class="text-sm wrap-anywhere" data-testid="device-sign-in-of-key">{fmt(copy.ofKey, { key: ofKey.key })}</p>
          {:else if phase === "waiting" && current}
            <p class="text-sm">{copy.enter}</p>
            <!-- One line for the code whatever its length: a code broken over two lines is typed wrong. -->
            <p class="bg-surface-recess overflow-x-auto rounded-lg p-4 text-center font-mono text-xl font-semibold tracking-widest whitespace-nowrap select-all" data-testid="device-sign-in-code">{current.userCode ?? ""}</p>
            <div class="flex flex-wrap gap-2">
              {#if link}
                <Button class="tap-target" href={link} target="_blank" rel="noopener noreferrer" data-testid="device-sign-in-link">{copy.openPage}</Button>
              {/if}
              <Button class="tap-target" variant="outline" onclick={() => void copyCode()} data-testid="device-sign-in-copy">{copy.copy}</Button>
            </div>
            {#if !link}<p class="text-status-warning text-sm" data-testid="device-sign-in-no-link">{copy.noLink}</p>{/if}
            <p class="text-status-warning text-sm">{copy.own}</p>
          {:else if phase === "signed-in"}
            <p class="text-status-success text-sm" data-testid="device-sign-in-done">{fmt(copy.done, { program })}</p>
          {:else if phase === "expired"}
            <p class="text-status-danger text-sm" data-testid="device-sign-in-expired">{copy.expired}</p>
          {:else}
            <p class="text-status-danger text-sm" data-testid="device-sign-in-failed">{failure ?? (current?.code ? credentialWords(current.code, i18n.t) : copy.failed)}</p>
          {/if}
          {#if live && unreachable}<p class="text-status-danger text-sm" data-testid="device-sign-in-unreachable">{copy.unreachable}</p>{/if}
        </div>
        {#if phase === "waiting"}
          <!-- Outside the live region: a screen reader would read every minute aloud. -->
          <p class="text-muted-foreground flex flex-wrap gap-x-2 text-sm" data-testid="device-sign-in-left">
            <span>{copy.waiting}</span>
            {#if minutes !== null}<span>{minutes >= 1 ? fmt(copy.minutes, { count: minutes }) : copy.lastMinute}</span>{/if}
          </p>
        {/if}
      </div>
    {/if}
  </div>

  <div class="border-line-soft flex shrink-0 items-center justify-end gap-2 border-t px-5 py-3 max-[899px]:pb-[calc(0.75rem+env(safe-area-inset-bottom))]" data-pdmux-popup-footer>
    {#if phase === "choose"}
      <Button variant="outline" class={FOOTER_BUTTON} onclick={onClose}>{i18n.t.hostCredentials.form.cancel}</Button>
      <Button class={FOOTER_BUTTON} disabled={!hosts.some(({ id }) => id === hostId)} onclick={() => void start()} data-testid="device-sign-in-start">{copy.start}</Button>
    {:else if phase === "of-key"}
      <Button variant="outline" class={FOOTER_BUTTON} onclick={onClose}>{copy.close}</Button>
      <Button class={FOOTER_BUTTON} disabled={starting} onclick={() => void takeOver()} data-testid="device-sign-in-take-over">{copy.takeOver}</Button>
    {:else if phase === "preparing" || phase === "waiting"}
      <Button variant="outline" class={FOOTER_BUTTON} onclick={onClose} data-testid="device-sign-in-stop">{copy.stop}</Button>
    {:else}
      <Button variant="outline" class={FOOTER_BUTTON} onclick={onClose} data-testid="device-sign-in-close">{copy.close}</Button>
      {#if phase !== "signed-in"}<Button class={FOOTER_BUTTON} onclick={again} data-testid="device-sign-in-again">{copy.again}</Button>{/if}
    {/if}
  </div>
</div>
