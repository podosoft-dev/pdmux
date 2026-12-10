<script lang="ts">
  import LabelIcon from "#lib/components/label-icon.svelte";
  import LayoutDashboardIcon from "@lucide/svelte/icons/layout-dashboard";
  import ShieldUserIcon from "@lucide/svelte/icons/shield-user";
  import UserRoundCheckIcon from "@lucide/svelte/icons/user-round-check";
  import MailWarningIcon from "@lucide/svelte/icons/mail-warning";
  import * as Card from "#lib/components/ui/card/index.js";
  import { api } from "#lib/api.js";
  import { getI18n, fmt } from "#lib/i18n/index.js";
  import type { SessionUser } from "../../../app.d.ts";

  type Capabilities = { emailVerification: boolean };
  let { data }: { data: { user: SessionUser; capabilities: Capabilities } } = $props();
  const i18n = getI18n();

  // Unverified-user count — only when email verification is enabled.
  let unverifiedCount = $state<number | null>(null);
  $effect(() => {
    if (!data.capabilities.emailVerification) return;
    void (async () => {
      const { data: res } = await api.auth.admin.listUsers({
        query: { filterField: "emailVerified", filterOperator: "eq", filterValue: false, limit: 1 },
      });
      unverifiedCount = res?.total ?? 0;
    })();
  });
</script>

<div class="flex flex-col gap-6">
  <div>
    <h1 class="flex items-center gap-2 text-2xl font-semibold"><LabelIcon icon={LayoutDashboardIcon} size="page" />{i18n.t.dashboard.title}</h1>
    <p class="text-muted-foreground text-sm">{fmt(i18n.t.dashboard.welcome, { name: data.user.name })}</p>
  </div>
  <div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
    <Card.Root>
      <Card.Header><Card.Title class="flex items-center gap-2"><LabelIcon icon={ShieldUserIcon} size="section" />{i18n.t.dashboard.yourRole}</Card.Title></Card.Header>
      <Card.Content class="text-2xl font-semibold capitalize">{data.user.role ?? "user"}</Card.Content>
    </Card.Root>
    <Card.Root>
      <Card.Header><Card.Title class="flex items-center gap-2"><LabelIcon icon={UserRoundCheckIcon} size="section" />{i18n.t.dashboard.signedInAs}</Card.Title></Card.Header>
      <Card.Content class="text-muted-foreground truncate text-sm">{data.user.email}</Card.Content>
    </Card.Root>
    {#if data.capabilities.emailVerification}
      <Card.Root>
        <Card.Header><Card.Title class="flex items-center gap-2"><LabelIcon icon={MailWarningIcon} size="section" />{i18n.t.dashboard.unverifiedUsers}</Card.Title></Card.Header>
        <Card.Content class="text-2xl font-semibold">{unverifiedCount ?? "—"}</Card.Content>
      </Card.Root>
    {/if}
  </div>
</div>
