<script lang="ts">
  import { iconLabel, type HostIconInfo } from "@pdmux/core";
  import { IdentityIcon } from "@pdmux/ui";
  import { getI18n } from "#lib/i18n/index.js";
  import { hostIdentity } from "../identity";
  import ReachDot from "./reach-dot.svelte";

  let { host, state, label }: {
    host: HostIconInfo & { id: string; label: string };
    state?: "online" | "offline" | "unknown";
    label?: string;
  } = $props();
  const i18n = getI18n();
  const identity = $derived(hostIdentity(host));
  const name = $derived(identity.src ? host.label : (i18n.t.hostIcons.devices as Record<string, string>)[identity.icon] ?? iconLabel(identity.icon));
</script>

<span class="relative inline-flex size-[18px] shrink-0 items-center justify-center">
  <IdentityIcon {...identity} label={name} class="size-full" />
  {#if state && label}
    <span class="bg-background absolute -end-0.5 -bottom-0.5 flex size-2.5 items-center justify-center rounded-full">
      <ReachDot {state} {label} class="size-2.5" />
    </span>
  {/if}
</span>
