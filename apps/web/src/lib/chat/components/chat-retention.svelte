<script lang="ts">
  /** How long the organization keeps AI conversations, for who may change it. */
  import { conversationsApi } from "#lib/conversations/api.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { getI18n } from "#lib/i18n/index.js";
  import ConfirmActions from "#lib/popups/confirm-actions.svelte";
  import ConfirmFrame from "#lib/popups/confirm-frame.svelte";

  let { open = $bindable(false), current, onSaved }: { open?: boolean; current: number; onSaved: (days: number) => void } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.conversations);
  let days = $state<number | undefined>();
  let saving = $state(false);
  let failed = $state(false);
  const valid = $derived(!!days && Number.isInteger(days) && days >= 1 && days <= 365);

  $effect(() => {
    if (!open) return;
    days = current;
    failed = false;
  });

  async function save(): Promise<void> {
    if (saving || !valid) return;
    saving = true;
    failed = false;
    try {
      const { retentionDays } = await conversationsApi.retention(days!);
      onSaved(retentionDays);
      open = false;
    } catch {
      failed = true;
    } finally {
      saving = false;
    }
  }
</script>

<ConfirmFrame bind:open title={copy.retention} description={copy.policy} testId="chat-retention" busy={saving}>
  <label class="grid gap-1 text-sm">{copy.days}<Input type="number" min={1} max={365} class="tap-target" bind:value={days} data-testid="chat-retention-days" /></label>
  {#if failed}<p class="text-status-danger text-sm" role="alert">{copy.saveFailed}</p>{/if}
  <ConfirmActions label={copy.save} tone="default" disabled={!valid} busy={saving} testId="chat-retention-save" onCancel={() => (open = false)} onConfirm={() => void save()} />
</ConfirmFrame>
