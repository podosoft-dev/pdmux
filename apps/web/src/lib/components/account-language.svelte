<script lang="ts">
  import { invalidateAll } from "$app/navigation";
  import { toast } from "svelte-sonner";
  import { api } from "#lib/api.js";
  import InfoHint from "#lib/components/info-hint.svelte";
  import { Label } from "#lib/components/ui/label/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import { getI18n } from "#lib/i18n/index.js";
  import { writeLocaleCookie } from "#lib/i18n/locale-cookie.js";
  import { LOCALES, localeNames, matchLocale } from "#lib/i18n/messages.js";

  // The account's preferred language (PUT /account/locale). Pages render in it
  // once the person is signed in, and notifications sent to them use it. "Site
  // default" stores null and removes the cookie, so the site language applies.
  let { value }: { value: string | null | undefined } = $props();

  const SITE_DEFAULT = "site-default";
  const i18n = getI18n();
  // Follows `value`, so a choice made elsewhere (the header's language switch)
  // shows here once the page data reloads; a save sets it ahead of that.
  let selected = $derived(matchLocale(value) ?? SITE_DEFAULT);
  let saving = $state(false);

  function label(option: string): string {
    return option === SITE_DEFAULT ? i18n.t.account.languageSiteDefault : (localeNames[option] ?? option);
  }

  async function save(next: string): Promise<void> {
    const previous = selected;
    selected = next;
    saving = true;
    const locale = next === SITE_DEFAULT ? null : next;
    try {
      await api.put("/account/locale", { locale });
      writeLocaleCookie(locale);
      await invalidateAll();
      toast.success(i18n.t.account.languageSaved);
    } catch {
      selected = previous;
      toast.error(i18n.t.account.languageSaveFailed);
    } finally {
      saving = false;
    }
  }
</script>

<div class="flex max-w-md flex-col gap-2" data-testid="account-language">
  <div class="flex items-center gap-1">
    <Label for="account-language">{i18n.t.account.language}</Label>
    <InfoHint label={i18n.t.account.language} text={i18n.t.account.languageHint} descriptionId="account-language-help" />
  </div>
  <Select.Root type="single" value={selected} onValueChange={(next) => next && next !== selected && save(next)} disabled={saving}>
    <Select.Trigger id="account-language" class="w-full" aria-describedby="account-language-help">{label(selected)}</Select.Trigger>
    <Select.Content>
      <Select.Item value={SITE_DEFAULT} label={label(SITE_DEFAULT)}>{label(SITE_DEFAULT)}</Select.Item>
      {#each LOCALES as locale (locale)}
        <Select.Item value={locale} label={label(locale)}>{label(locale)}</Select.Item>
      {/each}
    </Select.Content>
  </Select.Root>
</div>
