<script lang="ts">
  import LabelIcon from "#lib/components/label-icon.svelte";
  import VenetianMaskIcon from "@lucide/svelte/icons/venetian-mask";
  import { goto } from "$app/navigation";
  import { api } from "#lib/api.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { getI18n } from "#lib/i18n/index.js";
  import { cn } from "#lib/utils.js";
  import { toast } from "svelte-sonner";

  let { email, class: className }: { email: string; class?: string } = $props();
  const i18n = getI18n();

  async function stopImpersonating(): Promise<void> {
    const { error } = await api.auth.admin.stopImpersonating();
    if (error) {
      toast.error(i18n.t.users.actionFailed);
      return;
    }
    await goto("/admin", { invalidateAll: true });
  }
</script>

<div class={cn("bg-primary text-primary-foreground flex items-center justify-between gap-2 px-4 py-2 text-sm", className)}>
  <span class="flex min-w-0 items-center gap-2"><LabelIcon icon={VenetianMaskIcon} class="size-4" /><span>{i18n.t.users.impersonatingAs.replace("{email}", email)}</span></span>
  <Button variant="secondary" size="sm" onclick={stopImpersonating}>{i18n.t.users.stopImpersonating}</Button>
</div>
