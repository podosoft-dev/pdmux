<script lang="ts">
  import InfoHint from "#lib/components/info-hint.svelte";
  import LabelIcon from "#lib/components/label-icon.svelte";
  import BellIcon from "@lucide/svelte/icons/bell";
  import RadioIcon from "@lucide/svelte/icons/radio";
  import BellRingIcon from "@lucide/svelte/icons/bell-ring";
  import ListFilterIcon from "@lucide/svelte/icons/list-filter";
  import SendIcon from "@lucide/svelte/icons/send";
  import SmartphoneIcon from "@lucide/svelte/icons/smartphone";
  import MailIcon from "@lucide/svelte/icons/mail";
  import WebhookIcon from "@lucide/svelte/icons/webhook";
  import ListChecksIcon from "@lucide/svelte/icons/list-checks";
  import CircleCheckIcon from "@lucide/svelte/icons/circle-check";
  import CircleMinusIcon from "@lucide/svelte/icons/circle-minus";
  import CircleXIcon from "@lucide/svelte/icons/circle-x";
  import { toast } from "svelte-sonner";
  import { api } from "#lib/api.js";
  import { Badge } from "#lib/components/ui/badge/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Card from "#lib/components/ui/card/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import { Switch } from "#lib/components/ui/switch/index.js";
  import * as Tabs from "#lib/components/ui/tabs/index.js";
  import { getI18n } from "#lib/i18n/index.js";
  import NotifyDeliveries from "./notify-deliveries.svelte";
  import NotifyRules from "./notify-rules.svelte";
  import NotifyTargets from "./notify-targets.svelte";

  // Operator notifications (notifier module). The notifier manifest registers
  // this tab only when the module is installed. Secrets are write-only: the API
  // reports whether one is stored, and a blank field keeps it. The default
  // channels receive every notifyOperators() alert; targets and rules route any
  // event, notifyOperators() alerts included (as the event "operators").
  type NotifierView = {
    pushover: { enabled: boolean; hasToken: boolean; hasUserKey: boolean };
    email: { enabled: boolean; recipients: string[] };
    webhook: { enabled: boolean; hasUrl: boolean };
  };
  type ChannelResult = { channel: string; ok: boolean; skipped: boolean; error?: string };

  const i18n = getI18n();
  const t = $derived(i18n.t.settings.notifier);
  let config = $state<NotifierView | null>(null);
  let pushoverEnabled = $state(false);
  let emailEnabled = $state(false);
  let webhookEnabled = $state(false);
  let token = $state("");
  let userKey = $state("");
  let recipients = $state("");
  let webhookUrl = $state("");
  let busy = $state(false);
  let results = $state<ChannelResult[] | null>(null);
  let tab = $state("channels");

  function apply(view: NotifierView): void {
    config = view;
    pushoverEnabled = view.pushover.enabled;
    emailEnabled = view.email.enabled;
    webhookEnabled = view.webhook.enabled;
    recipients = view.email.recipients.join(", ");
    token = "";
    userKey = "";
    webhookUrl = "";
  }

  async function refresh(): Promise<void> {
    try {
      apply(await api.get<NotifierView>("/admin/notifier/config"));
    } catch {
      toast.error(t.loadFailed);
    }
  }

  async function save(): Promise<void> {
    busy = true;
    try {
      const view = await api.put<NotifierView>("/admin/notifier/config", {
        pushover: {
          enabled: pushoverEnabled,
          ...(token.trim() ? { token: token.trim() } : {}),
          ...(userKey.trim() ? { userKey: userKey.trim() } : {}),
        },
        email: {
          enabled: emailEnabled,
          recipients: recipients.split(",").map((entry) => entry.trim()).filter(Boolean),
        },
        webhook: {
          enabled: webhookEnabled,
          ...(webhookUrl.trim() ? { url: webhookUrl.trim() } : {}),
        },
      });
      apply(view);
      toast.success(t.saved);
    } catch {
      toast.error(t.saveFailed);
    } finally {
      busy = false;
    }
  }

  async function sendTest(): Promise<void> {
    busy = true;
    try {
      const result = await api.post<{ ok: boolean; channels: ChannelResult[] }>("/admin/notifier/test");
      results = result.channels;
      if (result.ok) toast.success(t.testSent);
      else toast.error(t.testNothingSent);
    } catch {
      results = null;
      toast.error(t.testFailed);
    } finally {
      busy = false;
    }
  }

  function channelName(channel: string): string {
    if (channel === "pushover") return t.pushoverTitle;
    if (channel === "email") return t.emailTitle;
    if (channel === "webhook") return t.webhookTitle;
    if (channel === "targets") return t.resultTargets;
    return channel;
  }

  function secretPlaceholder(stored: boolean | undefined): string {
    return stored ? t.secretSaved : t.secretMissing;
  }

  $effect(() => {
    void refresh();
  });
</script>

<section class="flex flex-col gap-4" data-testid="notifier-settings">
  <div class="flex min-w-0 items-center gap-1">
    <h2 class="flex items-center gap-2 text-base font-semibold"><LabelIcon icon={BellIcon} size="section" />{t.title}</h2>
    <InfoHint label={t.title} text={[t.subtitle, t.secretHelp]} />
  </div>

  <Tabs.Root bind:value={tab}>
    <Tabs.List class="h-auto flex-wrap">
      <Tabs.Trigger value="channels"><LabelIcon icon={RadioIcon} />{t.tabChannels}</Tabs.Trigger>
      <Tabs.Trigger value="targets"><LabelIcon icon={BellRingIcon} />{t.tabTargets}</Tabs.Trigger>
      <Tabs.Trigger value="rules"><LabelIcon icon={ListFilterIcon} />{t.tabRules}</Tabs.Trigger>
      <Tabs.Trigger value="deliveries"><LabelIcon icon={SendIcon} />{t.tabDeliveries}</Tabs.Trigger>
    </Tabs.List>

    <Tabs.Content value="channels" class="flex flex-col gap-4 pt-2">
      <div class="grid gap-4 lg:grid-cols-3">
        <Card.Root data-channel="pushover">
          <Card.Header>
            <div class="flex items-start justify-between gap-3">
              <div class="flex min-w-0 items-center gap-1">
                <Card.Title class="flex items-center gap-2"><LabelIcon icon={SmartphoneIcon} size="section" />{t.pushoverTitle}</Card.Title>
                <InfoHint label={t.pushoverTitle} text={t.pushoverDescription} />
              </div>
              <Switch aria-label={t.pushoverTitle} bind:checked={pushoverEnabled} disabled={busy || !config} />
            </div>
          </Card.Header>
          <Card.Content class="flex flex-col gap-3">
            <div class="flex flex-col gap-1.5">
              <Label for="notifier-pushover-token">{t.pushoverToken}</Label>
              <Input
                id="notifier-pushover-token"
                type="password"
                autocomplete="off"
                placeholder={secretPlaceholder(config?.pushover.hasToken)}
                bind:value={token}
              />
            </div>
            <div class="flex flex-col gap-1.5">
              <Label for="notifier-pushover-user">{t.pushoverUserKey}</Label>
              <Input
                id="notifier-pushover-user"
                type="password"
                autocomplete="off"
                placeholder={secretPlaceholder(config?.pushover.hasUserKey)}
                bind:value={userKey}
              />
            </div>
          </Card.Content>
        </Card.Root>

        <Card.Root data-channel="email">
          <Card.Header>
            <div class="flex items-start justify-between gap-3">
              <div>
                <Card.Title class="flex items-center gap-2"><LabelIcon icon={MailIcon} size="section" />{t.emailTitle}</Card.Title>
                <Card.Description>{t.emailDescription}</Card.Description>
              </div>
              <Switch aria-label={t.emailTitle} bind:checked={emailEnabled} disabled={busy || !config} />
            </div>
          </Card.Header>
          <Card.Content class="flex flex-col gap-1.5">
            <Label for="notifier-email-recipients">{t.emailRecipients}</Label>
            <Input
              id="notifier-email-recipients"
              type="text"
              inputmode="email"
              autocomplete="off"
              placeholder="ops@example.com"
              bind:value={recipients}
            />
            <p class="text-muted-foreground text-xs">{t.emailRecipientsHint}</p>
          </Card.Content>
        </Card.Root>

        <Card.Root data-channel="webhook">
          <Card.Header>
            <div class="flex items-start justify-between gap-3">
              <div class="flex min-w-0 items-center gap-1">
                <Card.Title class="flex items-center gap-2"><LabelIcon icon={WebhookIcon} size="section" />{t.webhookTitle}</Card.Title>
                <InfoHint label={t.webhookTitle} text={t.webhookDescription} />
              </div>
              <Switch aria-label={t.webhookTitle} bind:checked={webhookEnabled} disabled={busy || !config} />
            </div>
          </Card.Header>
          <Card.Content class="flex flex-col gap-1.5">
            <Label for="notifier-webhook-url">{t.webhookUrl}</Label>
            <Input
              id="notifier-webhook-url"
              type="password"
              autocomplete="off"
              placeholder={secretPlaceholder(config?.webhook.hasUrl)}
              bind:value={webhookUrl}
            />
          </Card.Content>
        </Card.Root>
      </div>

      <p class="text-muted-foreground text-sm">{t.emptyFieldsHint}</p>

      <div class="flex flex-wrap justify-end gap-2">
        <Button variant="outline" disabled={busy || !config} onclick={sendTest}>{t.sendTest}</Button>
        <Button disabled={busy || !config} onclick={save}>{t.save}</Button>
      </div>

      {#if results}
        <Card.Root data-testid="notifier-test-results">
          <Card.Header>
            <Card.Title class="flex items-center gap-2"><LabelIcon icon={ListChecksIcon} size="section" />{t.resultsTitle}</Card.Title>
          </Card.Header>
          <Card.Content>
            <ul class="flex flex-col gap-2">
              {#each results as result (result.channel)}
                <li class="flex flex-wrap items-center gap-2 text-sm" data-result-channel={result.channel}>
                  <span class="min-w-24 font-medium">{channelName(result.channel)}</span>
                  <Badge variant={result.ok ? "secondary" : result.skipped ? "outline" : "destructive"}>
                    <LabelIcon icon={result.ok ? CircleCheckIcon : result.skipped ? CircleMinusIcon : CircleXIcon} />
                    {result.ok ? t.resultSent : result.skipped ? t.resultSkipped : t.resultFailed}
                  </Badge>
                  {#if result.error}
                    <span class="text-muted-foreground break-all">{result.error}</span>
                  {/if}
                </li>
              {/each}
            </ul>
          </Card.Content>
        </Card.Root>
      {/if}
    </Tabs.Content>

    <!-- Tabs.Content keeps inactive panels mounted; these load on mount, so they
         render only while active and show fresh data each time they are opened. -->
    <Tabs.Content value="targets" class="pt-2">{#if tab === "targets"}<NotifyTargets />{/if}</Tabs.Content>
    <Tabs.Content value="rules" class="pt-2">{#if tab === "rules"}<NotifyRules />{/if}</Tabs.Content>
    <Tabs.Content value="deliveries" class="pt-2">{#if tab === "deliveries"}<NotifyDeliveries />{/if}</Tabs.Content>
  </Tabs.Root>
</section>
