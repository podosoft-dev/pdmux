<script lang="ts">
  /**
   * The members an approval names as approvers: people who may answer it besides the run's owner
   * and the administrators. Chosen from the organization's members, never typed.
   *
   * ⚠ "LEFT THE ORGANIZATION" IS A CLAIM. It is said only of an id missing from a member list that
   * was read; while the list loads, or when it could not be read, the id is shown as it is and the
   * panel says it does not know. The save asks again from a fresh read (the editor's page).
   */
  import XIcon from "@lucide/svelte/icons/x";
  import { APPROVAL_APPROVERS_MAX } from "@pdmux/core";
  import { onMount } from "svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { workflowsApi } from "../api";
  import { approverIds, withApproverAdded, type WorkflowMember } from "../approval-facts";

  let { value, editable, onChange }: { value: unknown; editable: boolean; onChange: (ids: string[] | undefined) => void } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows.sheet);
  const ids = $derived(approverIds(value));
  let members = $state<WorkflowMember[] | null>(null);
  let failed = $state(false);
  let picked = $state("");
  const byId = $derived(new Map((members ?? []).map((member) => [member.id, member])));
  const choices = $derived((members ?? []).filter((member) => !ids.includes(member.id)));
  const full = $derived(ids.length >= APPROVAL_APPROVERS_MAX);

  onMount(() => {
    workflowsApi
      .members()
      .then((list) => {
        members = list;
      })
      .catch(() => {
        failed = true;
      });
  });

  function add(id: string): void {
    onChange(withApproverAdded(ids, id));
  }

  function remove(id: string): void {
    const next = ids.filter((other) => other !== id);
    onChange(next.length > 0 ? next : undefined);
  }
</script>

<div class="grid gap-2" data-testid="workflow-approvers">
  {#if ids.length > 0}
    <ul class="grid gap-1">
      {#each ids as id (id)}
        {@const member = byId.get(id)}
        {@const left = members !== null && !member}
        <li class="flex min-w-0 items-center gap-2" data-testid="workflow-approver" data-user-id={id} data-left={left ? "true" : undefined}>
          <div class="min-w-0 flex-1">
            <p class="text-ui truncate" title={member?.name ?? id}>{member?.name ?? id}</p>
            {#if left}<p class="text-status-warning text-xs" data-testid="workflow-approver-left">{copy.approverLeft}</p>{/if}
          </div>
          {#if editable}
            <Button variant="ghost" size="icon-sm" class="shrink-0 pointer-coarse:size-11" aria-label={fmt(copy.approverRemove, { name: member?.name ?? id })} onclick={() => remove(id)} data-testid="workflow-approver-remove">
              <XIcon class="size-4" aria-hidden="true" />
            </Button>
          {/if}
        </li>
      {/each}
    </ul>
  {:else}
    <p class="text-muted-foreground text-xs" data-testid="workflow-approvers-none">{copy.approversNone}</p>
  {/if}
  {#if editable}
    <Select.Root
      type="single"
      bind:value={picked}
      disabled={full || choices.length === 0}
      onValueChange={(next) => {
        if (next) add(next);
        picked = "";
      }}
    >
      <Select.Trigger class="tap-target w-full min-w-0" aria-label={copy.approverAdd} data-testid="workflow-approver-add">{copy.approverAdd}</Select.Trigger>
      <Select.Content>
        {#each choices as member (member.id)}
          <Select.Item value={member.id} label={member.name} data-testid="workflow-approver-choice">{member.name}</Select.Item>
        {/each}
      </Select.Content>
    </Select.Root>
    {#if full}<p class="text-muted-foreground text-xs" data-testid="workflow-approvers-full">{fmt(copy.approversMax, { max: APPROVAL_APPROVERS_MAX })}</p>{/if}
  {/if}
  {#if failed}<p class="text-status-danger text-xs" data-testid="workflow-approvers-failed">{copy.membersFailed}</p>{/if}
  <p class="text-muted-foreground text-xs" data-testid="workflow-approvers-hint">{#if ids.length > 0}{copy.approversToo}{" "}{/if}{copy.approversHint}</p>
</div>
