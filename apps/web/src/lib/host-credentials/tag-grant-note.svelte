<script lang="ts">
  /**
   * Under a field that sets a host's tags: which credentials the tags being added would hand to the host.
   *
   * It asks only once a tag was added, and `checking` holds the save until the answer is there: a person must not
   * hand out a value because the page had not heard yet that the tag carries one.
   */
  import type { HostCredentialList } from "@pdmux/core";
  import { onDestroy } from "svelte";
  import TriangleAlertIcon from "@lucide/svelte/icons/triangle-alert";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { credentialsApi, ifAllowed } from "./api.js";
  import { grantedBy } from "./standing.js";

  let { hostId, before, after, refused = null, checking = $bindable(false) }: {
    /** Null while the host is being made. */
    hostId: string | null;
    /** The tags the host has, and those it would have. */
    before: readonly string[];
    after: readonly string[];
    /** What the server said when it refused these tags. */
    refused?: string | null;
    checking?: boolean;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.hostCredentials.tagNote);
  const added = $derived(after.some((tag) => !before.includes(tag)));

  /** `undefined`: not asked yet. `null`: this person or this app has none to see. */
  let list = $state<HostCredentialList | null | undefined>(undefined);
  let failed = $state(false);
  let asked = false;
  $effect(() => {
    if (!added || asked) return;
    asked = true;
    checking = true;
    void ifAllowed(credentialsApi.list)
      .then((answer) => { list = answer; })
      .catch(() => { failed = true; })
      .finally(() => { checking = false; });
  });
  onDestroy(() => { checking = false; });

  const granted = $derived(list && added ? grantedBy(list.credentials, hostId, before, after) : null);
</script>

{#if refused}
  <p class="text-status-danger text-xs wrap-anywhere" role="alert" data-testid="tag-grant-refused">{refused}</p>
{:else if checking}
  <p class="text-muted-foreground text-xs" role="status" data-testid="tag-grant-checking">{copy.checking}</p>
{:else if failed && added}
  <p class="text-status-warning text-xs" role="status" data-testid="tag-grant-unknown">{copy.failed}</p>
{:else if granted && granted.given.length + granted.clashing.length > 0}
  <div class="border-status-warning/40 text-ui flex gap-2 rounded-lg border p-3" role="status" data-testid="tag-grant-note">
    <TriangleAlertIcon class="text-status-warning mt-0.5 size-4 shrink-0" aria-hidden="true" />
    <div class="grid min-w-0 gap-1 wrap-anywhere">
      {#if granted.given.length > 0}
        <p>{fmt(copy.given, { count: granted.given.length, names: granted.given.join(", ") })}</p>
        <p>{copy.who}</p>
      {/if}
      {#if granted.clashing.length > 0}<p>{fmt(copy.clashing, { names: granted.clashing.join(", ") })}</p>{/if}
    </div>
  </div>
{/if}
