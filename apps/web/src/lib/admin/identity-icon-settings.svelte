<script lang="ts">
  import { onMount } from "svelte";
  import { invalidateAll } from "$app/navigation";
  import { iconLabel, REPLACEABLE_ICON_KEYS } from "@pdmux/core";
  import { IdentityIcon, setIdentityPictures } from "@pdmux/ui";
  import ImagesIcon from "@lucide/svelte/icons/images";
  import UploadIcon from "@lucide/svelte/icons/upload";
  import MoonIcon from "@lucide/svelte/icons/moon";
  import RotateCcwIcon from "@lucide/svelte/icons/rotate-ccw";
  import LabelIcon from "#lib/components/label-icon.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import { api } from "#lib/api.js";
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";
  import { identityIconUrl, identityPictureMap, type IdentityIconRef } from "#lib/dashboard/identity-pictures.js";
  import { readHostPicture } from "#lib/hosts/host-icon.js";
  import { getI18n } from "#lib/i18n/index.js";

  type Theme = IdentityIconRef["theme"];
  type Problem = "format" | "size" | "dimensions" | "decode" | "saveFailed";

  const i18n = getI18n();
  const copy = $derived(i18n.t.identityIcons);

  /** Null until it is read: an unread list is not a list without pictures. */
  let list = $state<IdentityIconRef[] | null>(null);
  let loadFailed = $state(false);
  let busy = $state<string | null>(null);
  let problem = $state<{ key: string; kind: Problem } | null>(null);
  let file = $state<HTMLInputElement>();
  let asked: { key: string; theme: Theme } | null = null;

  const pictures = $derived(identityPictureMap(list ?? []));
  setIdentityPictures(() => pictures);

  async function load(): Promise<void> {
    try {
      list = (await api.get<{ icons: IdentityIconRef[] }>("/identity-icons")).icons;
      loadFailed = false;
    } catch {
      loadFailed = true;
    }
  }
  onMount(() => { void load(); });

  const of = (key: string, theme: Theme): IdentityIconRef | undefined => list?.find((ref) => ref.key === key && ref.theme === theme);

  function choose(key: string, theme: Theme): void {
    asked = { key, theme };
    file?.click();
  }

  /** Runs one change, then reads what the server holds, whether it worked or not. */
  async function change(key: string, work: () => Promise<Problem | null>): Promise<void> {
    busy = key;
    problem = null;
    try {
      const kind = await work();
      if (kind) problem = { key, kind };
    } catch {
      problem = { key, kind: "saveFailed" };
    }
    await load();
    await invalidateAll();
    busy = null;
  }

  async function upload(input: HTMLInputElement): Promise<void> {
    const picture = input.files?.[0];
    input.value = "";
    if (!picture || !asked || busy) return;
    const { key, theme } = asked;
    await change(key, async () => {
      const result = await readHostPicture(picture);
      if ("error" in result) return result.error;
      await api.put(`/identity-icons/${key}/${theme}`, { image: result.image });
      return null;
    });
  }

  /** The dark picture first: the general one stays until its companion is gone. */
  async function reset(key: string): Promise<void> {
    await change(key, async () => {
      for (const theme of ["dark", "light"] as const) {
        if (of(key, theme)) await api.del(`/identity-icons/${key}/${theme}`);
      }
      return null;
    });
  }

  function words(kind: Problem): string {
    // One by one: a look-up by name would count every text of the picker as drawn here.
    const { format, size, dimensions, decode } = i18n.t.hostIcons;
    return { format, size, dimensions, decode, saveFailed: copy.saveFailed }[kind];
  }
</script>

<section class="flex min-w-0 flex-col gap-3" data-testid="identity-icon-settings">
  <div class="flex min-w-0 items-center gap-1">
    <h2 class="flex min-w-0 items-center gap-2 text-base font-semibold"><LabelIcon icon={ImagesIcon} size="section" /><span class="min-w-0">{copy.title}</span></h2>
    <span class="-my-3 inline-flex"><InfoHint label={copy.title} text={copy.hint} /></span>
  </div>
  <p class="text-muted-foreground text-xs">{copy.limits}</p>
  <input type="file" hidden bind:this={file} accept="image/png,image/jpeg,image/webp" aria-label={copy.upload}
    data-testid="identity-icon-file" onchange={(event) => void upload(event.currentTarget)} />

  {#if loadFailed}
    <p role="alert" class="text-status-danger text-sm">{copy.loadFailed}</p>
  {:else if list}
    <ul class="grid min-w-0 gap-2 xl:grid-cols-2">
      {#each REPLACEABLE_ICON_KEYS as key (key)}
        {@const name = iconLabel(key)}
        {@const light = of(key, "light")}
        {@const dark = of(key, "dark")}
        <li class="border-line-soft flex min-w-0 flex-col gap-1 rounded-lg border p-2" data-testid={`identity-icon-${key}`}>
          <div class="flex min-w-0 flex-wrap items-center gap-2">
            <!-- With a dark picture beside it, this one stays the light picture on a light patch on both themes. -->
            <span class={["grid size-10 shrink-0 place-items-center rounded-md border", light && dark ? "bg-surface-recess dark:bg-foreground" : "bg-surface-recess"]} data-testid="identity-icon-preview">
              {#if light && dark}
                <img src={identityIconUrl(light)} alt="" class="size-6 object-contain" />
              {:else}
                <IdentityIcon icon={key} class="size-6" />
              {/if}
            </span>
            {#if dark}
              <span class="dark bg-background grid size-10 shrink-0 place-items-center rounded-md border" title={copy.darkPicture} data-testid="identity-icon-dark-preview">
                <img src={identityIconUrl(dark)} alt={copy.darkPicture} class="size-6 object-contain" />
              </span>
            {/if}
            <span class="text-ui min-w-28 flex-1 wrap-anywhere">{name}</span>
            <div class="ms-auto flex flex-wrap justify-end gap-1">
              <Button type="button" variant="outline" size="sm" class="tap-target" disabled={busy !== null}
                aria-label={`${copy.upload}: ${name}`} data-testid="identity-icon-upload" onclick={() => choose(key, "light")}>
                <UploadIcon aria-hidden="true" />{copy.upload}
              </Button>
              {#if light || dark}
                <Button type="button" variant="outline" size="sm" class="tap-target" disabled={busy !== null}
                  aria-label={`${copy.dark}: ${name}`} data-testid="identity-icon-upload-dark" onclick={() => choose(key, "dark")}>
                  <MoonIcon aria-hidden="true" />{copy.dark}
                </Button>
                <Button type="button" variant="ghost" size="sm" class="tap-target" disabled={busy !== null}
                  aria-label={`${copy.reset}: ${name}`} data-testid="identity-icon-reset" onclick={() => reset(key)}>
                  <RotateCcwIcon aria-hidden="true" />{copy.reset}
                </Button>
              {/if}
            </div>
          </div>
          {#if problem?.key === key}<p role="alert" class="text-status-danger text-xs">{words(problem.kind)}</p>{/if}
        </li>
      {/each}
    </ul>
  {/if}
</section>
