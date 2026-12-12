<script lang="ts">
  /**
   * Delete a machine pdmux created: its disks go, then the host and its sessions.
   *
   * The name is typed again, and the server compares it too — a dialog that only asks "are you
   * sure?" is one Enter key away from destroying a disk.
   */
  import { toast } from "svelte-sonner";
  import ConfirmDialog from "#lib/dashboard/components/confirm-dialog.svelte";
  import type { HostView } from "#lib/dashboard/types.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { vmApi } from "./api";
  import { useVmPower } from "./power-controller.svelte";

  let {
    open = $bindable(false),
    host,
    onDone,
  }: {
    open?: boolean;
    host: HostView;
    onDone: () => Promise<void>;
  } = $props();

  const i18n = getI18n();
  const power = useVmPower();
  const name = $derived(host.vm?.name ?? "");

  /** The shared confirm's typing gate compares the name here; the server compares it again. */
  async function confirm(): Promise<boolean> {
    try {
      await vmApi.remove(host.id, name);
      toast.success(fmt(i18n.t.vm.remove.accepted, { name }));
      open = false;
      await onDone();
      return true;
    } catch (error) {
      toast.error(power?.describe(error) ?? String(error));
      return false;
    }
  }
</script>

<ConfirmDialog
  bind:open
  title={fmt(i18n.t.vm.remove.title, { name })}
  warning={`${fmt(i18n.t.vm.remove.body, { provider: host.vm?.provider.name ?? "" })} ${fmt(i18n.t.vm.remove.typeName, { name })}`}
  label={name}
  confirmLabel={i18n.t.vm.remove.action}
  testId="vm-delete"
  onConfirm={confirm}
/>
