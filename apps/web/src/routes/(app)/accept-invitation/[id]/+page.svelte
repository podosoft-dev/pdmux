<script lang="ts">
  import LabelIcon from "#lib/components/label-icon.svelte";
  import MailOpenIcon from "@lucide/svelte/icons/mail-open";
  import { page } from "$app/state";
  import { goto } from "$app/navigation";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Card from "#lib/components/ui/card/index.js";
  import { api } from "#lib/api.js";
  import { getI18n } from "#lib/i18n/index.js";
  import type { PageData } from "./$types";

  let { data }: { data: PageData } = $props();
  const i18n = getI18n();
  // Only administrators can open the organizations page.
  const next = $derived(
    data.user?.role === "admin"
      ? { href: "/admin/organizations", label: i18n.t.acceptInvitation.goToOrgs }
      : data.capabilities.teams
        ? { href: "/teams", label: i18n.t.acceptInvitation.goToTeams }
        : { href: "/", label: i18n.t.nav.home },
  );
  let status = $state<"pending" | "ok" | "error">("pending");

  async function accept(): Promise<void> {
    const { error } = await api.auth.organization.acceptInvitation({ invitationId: page.params.id ?? "" });
    status = error ? "error" : "ok";
  }

  $effect(() => {
    void accept();
  });
</script>

<div class="mx-auto flex min-h-[60vh] max-w-md items-center">
  <Card.Root class="w-full">
    <Card.Header>
      <Card.Title class="flex items-center gap-2"><LabelIcon icon={MailOpenIcon} size="section" />{i18n.t.acceptInvitation.title}</Card.Title>
      <Card.Description>
        {#if status === "pending"}{i18n.t.acceptInvitation.pending}
        {:else if status === "ok"}{i18n.t.acceptInvitation.ok}
        {:else}{i18n.t.acceptInvitation.error}{/if}
      </Card.Description>
    </Card.Header>
    <Card.Content>
      <Button onclick={() => goto(next.href)}>{next.label}</Button>
    </Card.Content>
  </Card.Root>
</div>
