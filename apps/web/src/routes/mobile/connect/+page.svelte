<script lang="ts">
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Card from "#lib/components/ui/card/index.js";
  import { getI18n } from "#lib/i18n/index.js";
  import type { PageData } from "./$types";

  let { data }: { data: PageData } = $props();
  const i18n = getI18n();
  let busy = $state(false);
  let failed = $state(false);

  async function approve(): Promise<void> {
    busy = true;
    failed = false;
    try {
      const response = await fetch("/api/auth/mobile/authorize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_id: data.clientID, state: data.state, code_challenge: data.challenge }),
      });
      if (!response.ok) throw new Error("MOBILE_AUTH_FAILED");
      const result: unknown = await response.json();
      if (!result || typeof result !== "object" || !("code" in result) || typeof result.code !== "string") {
        throw new Error("MOBILE_AUTH_CODE_MISSING");
      }
      const query = new URLSearchParams({ code: result.code, state: data.state });
      window.location.href = `dev.podosoft.pdmux.ios://auth/callback?${query}`;
    } catch {
      failed = true;
    } finally {
      busy = false;
    }
  }
</script>

<svelte:head><title>{i18n.t.mobileConnect.title} · PDMux</title></svelte:head>
<div class="mx-auto flex w-full max-w-xl flex-1 items-center p-6">
  <Card.Root class="w-full">
    <Card.Header>
      <Card.Title>{i18n.t.mobileConnect.title}</Card.Title>
      <Card.Description>{i18n.t.mobileConnect.description}</Card.Description>
    </Card.Header>
    <Card.Content class="space-y-4">
      <p>{data.userName}</p>
      <Button disabled={busy} onclick={approve}>{i18n.t.mobileConnect.approve}</Button>
      {#if failed}<p class="text-status-danger" role="alert">{i18n.t.mobileConnect.failed}</p>{/if}
    </Card.Content>
  </Card.Root>
</div>
