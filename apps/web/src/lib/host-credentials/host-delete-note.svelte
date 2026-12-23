<script lang="ts">
  /**
   * In the question before a host is deleted: the credentials that would stay on the machine, because its agent is away
   * or too old to take them off. Once the row is gone nothing can. Nothing is drawn where there are none, or for
   * somebody who may not see a host's credentials: the note would tell them that there are some.
   */
  import { onMount } from "svelte";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { ApiError } from "@podosoft/podokit-api-client";
  import { leftBehindOn } from "./delivery.js";

  let { hostId }: { hostId: string } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.hostCredentials.hostDelete);
  let names = $state<string[]>([]);
  let failed = $state(false);
  onMount(async () => {
    try {
      names = await leftBehindOn(hostId);
    } catch (cause) {
      failed = !(cause instanceof ApiError && (cause.statusCode === 403 || cause.statusCode === 404));
    }
  });
</script>

{#if names.length > 0}
  <p class="text-status-danger wrap-anywhere" data-testid="host-delete-credentials">{fmt(copy.keeps, { names: names.join(", ") })} {copy.issuer}</p>
{:else if failed}
  <p class="text-status-warning" data-testid="host-delete-credentials-unknown">{copy.failed}</p>
{/if}
