<script lang="ts" module>
  // Shapes of the notifier module's /notify/telegram/link API.
  export type TelegramLinkStatus = {
    linked: boolean;
    telegramName: string | null;
    linkedAt: string | null;
    available: boolean;
    bots: string[];
  };
  export type TelegramLinkCode = { code: string; expiresAt: string; bots: string[] };
</script>

<script lang="ts">
  import InfoHint from "#lib/components/info-hint.svelte";
  import LabelIcon from "#lib/components/label-icon.svelte";
  import MessageCircleIcon from "@lucide/svelte/icons/message-circle";
  import CircleCheckIcon from "@lucide/svelte/icons/circle-check";
  import { untrack } from "svelte";
  import { Unlink } from "@lucide/svelte";
  import { toast } from "svelte-sonner";
  import { api } from "#lib/api.js";
  import PopupIcon from "#lib/components/popup-icon.svelte";
  import { Badge } from "#lib/components/ui/badge/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Card from "#lib/components/ui/card/index.js";
  import * as Dialog from "#lib/components/ui/dialog/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import { fmt, formatDateTime, getI18n } from "#lib/i18n/index.js";

  // The account page's Notifications section: link a Telegram account so notification
  // buttons pressed in Telegram decide as this person. The code is shown once and
  // never stored here beyond this page.
  const i18n = getI18n();
  const t = $derived(i18n.t.account.notifications);
  let status = $state<TelegramLinkStatus | null>(null);
  let code = $state<TelegramLinkCode | null>(null);
  let busy = $state(false);
  let unlinkOpen = $state(false);
  const command = $derived(code ? `/start ${code.code}` : "");

  async function refresh(): Promise<void> {
    try {
      status = await api.get<TelegramLinkStatus>("/notify/telegram/link");
      if (status.linked) code = null;
    } catch {
      toast.error(t.loadFailed);
    }
  }

  async function createCode(): Promise<void> {
    busy = true;
    try {
      code = await api.post<TelegramLinkCode>("/notify/telegram/link");
    } catch {
      toast.error(t.codeFailed);
    } finally {
      busy = false;
    }
  }

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(command);
      toast.success(t.copied);
    } catch {
      toast.error(t.copyFailed);
    }
  }

  async function unlink(): Promise<void> {
    busy = true;
    try {
      await api.del("/notify/telegram/link");
      unlinkOpen = false;
      toast.success(t.unlinked);
      await refresh();
    } catch {
      toast.error(t.unlinkFailed);
    } finally {
      busy = false;
    }
  }

  $effect(() => {
    untrack(() => void refresh());
  });

  // While a code is waiting for /start, check every few seconds until it is used or expires.
  $effect(() => {
    if (!code) return;
    const expires = Date.parse(code.expiresAt);
    const timer = setInterval(() => {
      if (Date.now() > expires) {
        code = null;
        return;
      }
      void refresh();
    }, 3000);
    return () => clearInterval(timer);
  });
</script>

<Card.Root data-testid="notify-telegram-link">
  <Card.Header>
    <div class="flex min-w-0 items-center gap-1">
      <Card.Title class="flex items-center gap-2"><LabelIcon icon={MessageCircleIcon} size="section" />{t.telegramTitle}</Card.Title>
      <InfoHint label={t.telegramTitle} text={t.telegramDescription} />
    </div>
    <Card.Description>{t.telegramAccess}</Card.Description>
  </Card.Header>
  <Card.Content class="flex flex-col gap-4">
    {#if !status}
      <p class="text-muted-foreground text-sm">{t.loading}</p>
    {:else if status.linked}
      <div class="flex flex-wrap items-center gap-2" data-testid="notify-telegram-linked">
        <Badge variant="secondary"><LabelIcon icon={CircleCheckIcon} />{t.linked}</Badge>
        <span class="text-sm">{fmt(t.linkedAs, { name: status.telegramName ?? "" })}</span>
        {#if status.linkedAt}
          <span class="text-muted-foreground text-xs">{fmt(t.linkedSince, { time: formatDateTime(status.linkedAt) })}</span>
        {/if}
      </div>
      <div>
        <Button variant="outline" disabled={busy} onclick={() => (unlinkOpen = true)}><Unlink class="size-4" /> {t.unlink}</Button>
      </div>
    {:else if !status.available}
      <p class="text-muted-foreground text-sm" data-testid="notify-telegram-unavailable">{t.unavailable}</p>
    {:else if code}
      <div class="flex flex-col gap-2" data-testid="notify-telegram-code">
        <Label for="notify-telegram-command">{t.codeLabel}</Label>
        <div class="flex flex-col gap-2 sm:flex-row">
          <Input id="notify-telegram-command" readonly value={command} class="font-mono" />
          <Button variant="outline" onclick={copy}>{t.copy}</Button>
        </div>
        <p class="text-muted-foreground text-xs">{fmt(t.codeHelp, { time: formatDateTime(code.expiresAt) })}</p>
        <div class="flex flex-wrap gap-2">
          {#each code.bots as bot (bot)}
            <Button variant="secondary" href={`https://t.me/${bot}?start=${code.code}`} target="_blank" rel="noopener noreferrer">
              {fmt(t.openBot, { bot: `@${bot}` })}
            </Button>
          {/each}
          <Button variant="ghost" onclick={refresh}>{t.checkLinked}</Button>
        </div>
      </div>
    {:else}
      <div>
        <Button disabled={busy} onclick={createCode}>{t.createCode}</Button>
      </div>
    {/if}
  </Card.Content>
</Card.Root>

<Dialog.Root bind:open={unlinkOpen}>
  <Dialog.Content class="sm:max-w-md">
    <Dialog.Header>
      <Dialog.Title class="flex items-center gap-2"><PopupIcon icon={Unlink} /> {t.unlinkTitle}</Dialog.Title>
      <Dialog.Description>{t.unlinkDescription}</Dialog.Description>
    </Dialog.Header>
    <Dialog.Footer>
      <Button variant="outline" onclick={() => (unlinkOpen = false)}>{t.cancel}</Button>
      <Button variant="destructive" disabled={busy} onclick={unlink}>{t.unlink}</Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
