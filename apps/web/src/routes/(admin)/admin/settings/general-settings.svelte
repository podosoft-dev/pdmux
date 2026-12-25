<script lang="ts">
  import LabelIcon from "#lib/components/label-icon.svelte";
  import BrushIcon from "@lucide/svelte/icons/brush";
  import GlobeIcon from "@lucide/svelte/icons/globe";
  import WrenchIcon from "@lucide/svelte/icons/wrench";
  import UploadIcon from "@lucide/svelte/icons/upload";
  import PopupIcon from "#lib/components/popup-icon.svelte";
  import { Languages } from "@lucide/svelte";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Switch } from "#lib/components/ui/switch/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import * as Card from "#lib/components/ui/card/index.js";
  import { toast } from "svelte-sonner";
  import { api } from "#lib/api.js";
  import { errorCode } from "#lib/dashboard/api.js";
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";
  import { getI18n } from "#lib/i18n/index.js";
  import { defaultLocale, LOCALES, localeNames, resolveLocale } from "#lib/i18n/messages.js";
  import { site, type SiteSettings } from "#lib/site.svelte.js";

  const i18n = getI18n();
  const t = $derived(i18n.t.general);

  // Text fields, seeded from the current site settings.
  const s = $derived(site.value);
  let form = $state({
    name: "",
    description: "",
    supportEmail: "",
    footerText: "",
    termsUrl: "",
    privacyUrl: "",
    locale: defaultLocale,
    timezone: "",
  });
  let maintenanceMode = $state(false);
  let allowSignup = $state(true);
  let seeded = $state(false);
  $effect(() => {
    if (seeded || !site.initialized) return;
    form = {
      name: s.name ?? "",
      description: s.description ?? "",
      supportEmail: s.supportEmail ?? "",
      footerText: s.footerText ?? "",
      termsUrl: s.termsUrl ?? "",
      privacyUrl: s.privacyUrl ?? "",
      locale: resolveLocale(s.locale),
      timezone: s.timezone ?? "",
    };
    maintenanceMode = s.maintenanceMode === "true";
    allowSignup = s.allowSignup !== "false";
    seeded = true;
  });

  let saving = $state(false);
  let faviconInput = $state<HTMLInputElement | null>(null);
  let faviconFileName = $state<string | null>(null);
  async function save(): Promise<void> {
    saving = true;
    try {
      const payload: Record<string, string> = {
        ...form,
        maintenanceMode: String(maintenanceMode),
        allowSignup: String(allowSignup),
      };
      await api.put("/site/settings", payload);
      site.patch(payload as Partial<SiteSettings>); // live: browser title updates now
      toast.success(t.saved);
    } catch (cause) {
      toast.error(errorCode(cause) === "SITE_LINK_INVALID" ? i18n.t.settings.siteLinkInvalid : t.saveError);
    } finally {
      saving = false;
    }
  }

  const ICON_TYPES = ".svg,.png,.ico";
  let uploading = $state(false);
  const faviconSrc = $derived(
    s.hasFavicon ? `/api/site/favicon?v=${s.faviconVersion ?? ""}` : "/favicon.svg",
  );
  async function uploadFavicon(e: Event): Promise<void> {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    faviconFileName = file.name;
    if (file.size > 1024 * 1024) {
      toast.error(t.iconTooBig);
      input.value = "";
      return;
    }
    uploading = true;
    try {
      const body = new FormData();
      body.append("file", file);
      const res = await fetch("/api/site/favicon", { method: "POST", body });
      if (!res.ok) throw new Error(String(res.status));
      const { version } = (await res.json()) as { version: string | null };
      site.patch({ hasFavicon: true, faviconVersion: version }); // live: favicon refetches
      toast.success(t.iconSaved);
    } catch {
      toast.error(t.iconError);
    } finally {
      uploading = false;
      input.value = "";
    }
  }
</script>

<div class="flex flex-col gap-6">
  <div class="grid items-start gap-6 lg:grid-cols-2">
    <Card.Root>
    <Card.Header>
      <Card.Title class="flex items-center gap-2"><LabelIcon icon={BrushIcon} size="section" />{t.brandingTitle}</Card.Title>
    </Card.Header>
    <Card.Content class="flex flex-col gap-4">
      <div class="flex flex-col gap-1.5">
        <div class="flex items-center gap-1"><Label for="site-name">{t.siteName}</Label><span class="-my-3 inline-flex pointer-coarse:my-0"><InfoHint label={t.siteName} text={t.siteNameHint} descriptionId="site-name-help" /></span></div>
        <Input id="site-name" aria-describedby="site-name-help" bind:value={form.name} placeholder={t.siteNamePlaceholder} />
      </div>

      <div class="flex flex-col gap-1.5">
        <Label>{t.favicon}</Label>
        <div class="flex items-center gap-3">
          <img src={faviconSrc} alt="favicon" class="bg-muted size-12 rounded-md border p-1" />
          <div class="flex flex-col gap-1.5">
            <!-- The browser's own file control names its button and empty state in the
                 browser's language, not the app's: hide it and drive it from a button. -->
            <input
              id="favicon-file"
              type="file"
              accept={ICON_TYPES}
              disabled={uploading}
              onchange={uploadFavicon}
              class="sr-only"
              aria-label={t.favicon}
              bind:this={faviconInput}
            />
            <div class="flex min-w-0 items-center gap-2">
              <Button type="button" variant="outline" size="sm" disabled={uploading} onclick={() => faviconInput?.click()}>
                <UploadIcon />{t.faviconChoose}
              </Button>
              <span class="text-muted-foreground truncate text-xs" data-testid="favicon-file-name">
                {uploading ? t.faviconUploading : (faviconFileName ?? t.faviconNoFile)}
              </span>
            </div>
            <p class="text-muted-foreground text-xs">{t.faviconHint}</p>
          </div>
        </div>
      </div>
    </Card.Content>
  </Card.Root>

  <Card.Root class="lg:row-span-2">
    <Card.Header>
      <div class="flex min-w-0 items-center gap-1">
        <Card.Title class="flex min-w-0 items-center gap-2"><!-- Not a circled i: the one beside the title is the hint. --><LabelIcon icon={GlobeIcon} size="section" /><span class="min-w-0 truncate">{t.infoTitle}</span></Card.Title>
        <span class="-my-3 inline-flex"><InfoHint label={t.infoTitle} text={t.infoDesc} /></span>
      </div>
    </Card.Header>
    <Card.Content class="flex flex-col gap-4">
      <div class="flex flex-col gap-1.5">
        <Label for="site-desc">{t.description}</Label>
        <Input id="site-desc" bind:value={form.description} placeholder={t.descriptionPlaceholder} />
      </div>
      <div class="grid gap-4 sm:grid-cols-2">
        <div class="flex flex-col gap-1.5">
          <Label for="support-email">{t.supportEmail}</Label>
          <Input id="support-email" type="email" bind:value={form.supportEmail} placeholder="support@example.com" />
        </div>
        <div class="flex flex-col gap-1.5">
          <Label for="footer">{t.footerText}</Label>
          <Input id="footer" bind:value={form.footerText} placeholder="© 2026 Example" />
        </div>
        <div class="flex flex-col gap-1.5">
          <Label for="terms">{t.termsUrl}</Label>
          <Input id="terms" bind:value={form.termsUrl} placeholder="/terms" />
        </div>
        <div class="flex flex-col gap-1.5">
          <Label for="privacy">{t.privacyUrl}</Label>
          <Input id="privacy" bind:value={form.privacyUrl} placeholder="/privacy" />
        </div>
        <div class="flex flex-col gap-1.5">
          <Label for="locale">{t.locale}</Label>
          <Select.Root type="single" bind:value={form.locale}>
            <Select.Trigger id="locale" class="w-full">
              {localeNames[form.locale] ?? form.locale ?? ""}
            </Select.Trigger>
            <Select.Content>
              {#each LOCALES as locale (locale)}
                <Select.Item value={locale}><PopupIcon icon={Languages} /> {localeNames[locale] ?? locale}</Select.Item>
              {/each}
            </Select.Content>
          </Select.Root>
        </div>
        <div class="flex flex-col gap-1.5">
          <Label for="timezone">{t.timezone}</Label>
          <Input id="timezone" bind:value={form.timezone} placeholder="UTC" />
        </div>
      </div>
    </Card.Content>
  </Card.Root>

  <Card.Root>
    <Card.Header>
      <Card.Title class="flex items-center gap-2"><LabelIcon icon={WrenchIcon} size="section" />{t.opsTitle}</Card.Title>
    </Card.Header>
    <Card.Content class="flex flex-col gap-4">
      <div class="flex items-center justify-between gap-4">
        <div class="flex flex-col">
          <Label>{t.maintenance}</Label>
          <p class="text-muted-foreground text-sm">{t.maintenanceDesc}</p>
        </div>
        <Switch bind:checked={maintenanceMode} aria-label={t.maintenance} />
      </div>
      <div class="flex items-center justify-between gap-4">
        <div class="flex flex-col">
          <Label>{t.allowSignup}</Label>
          <p class="text-muted-foreground text-sm">{t.allowSignupDesc}</p>
        </div>
        <Switch bind:checked={allowSignup} aria-label={t.allowSignup} />
      </div>
    </Card.Content>
  </Card.Root>
  </div>

  <div>
    <Button onclick={save} disabled={saving}>{saving ? t.saving : t.save}</Button>
  </div>
</div>
