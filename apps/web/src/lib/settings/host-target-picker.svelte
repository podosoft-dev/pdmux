<script lang="ts">
  /**
   * Where something goes: the chosen tags and hosts, and a list to add another from. The label and what is wrong with the
   * choice are the form's, whose label points at `<name>-target`.
   */
  import { HOST_CREDENTIAL_LIMITS, type HostCredentialTarget } from "@pdmux/core";
  import ServerIcon from "@lucide/svelte/icons/server";
  import TagIcon from "@lucide/svelte/icons/tag";
  import XIcon from "@lucide/svelte/icons/x";
  import SelectName from "#lib/components/select-name.svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import type { HostView } from "#lib/dashboard/types.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { SELECT_NAME_CONTENT } from "#lib/select-name-content.js";

  let { name, targets = $bindable(), hosts, known = [] }: {
    name: string;
    targets: HostCredentialTarget[];
    /** The hosts one can choose from, and whose tags are offered. */
    hosts: readonly HostView[];
    /** Names of hosts that were chosen earlier and may be gone from the list. */
    known?: readonly { hostId: string; label: string }[];
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.hostCredentials);
  const form = $derived(copy.form);

  const tags = $derived([...new Set([...hosts.flatMap((host) => host.tags), ...targets.flatMap((target) => ("tag" in target ? [target.tag] : []))])].sort((a, b) => a.localeCompare(b)));
  const freeTags = $derived(tags.filter((tag) => !targets.some((target) => "tag" in target && target.tag === tag)));
  const freeHosts = $derived(hosts.filter(({ id }) => !targets.some((target) => "hostId" in target && target.hostId === id)));
  const hostName = (id: string): string => hosts.find((host) => host.id === id)?.label ?? known.find(({ hostId }) => hostId === id)?.label ?? id;
  const targetName = (target: HostCredentialTarget): string => ("tag" in target ? fmt(copy.tag, { tag: target.tag }) : hostName(target.hostId));

  function add(choice: string): void {
    const [what, id] = [choice.slice(0, choice.indexOf(":")), choice.slice(choice.indexOf(":") + 1)];
    if (id !== "") targets = [...targets, what === "tag" ? { tag: id } : { hostId: id }];
  }
</script>

{#if targets.length > 0}
  <ul class="flex flex-wrap gap-2" data-testid={`${name}-chosen`}>
    {#each targets as target, index ("tag" in target ? `tag:${target.tag}` : `host:${target.hostId}`)}
      <li class="bg-surface-recess text-ui flex max-w-full min-w-0 items-center gap-1.5 rounded-md ps-2">
        {#if "tag" in target}<TagIcon class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />{:else}<ServerIcon class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />{/if}
        <span class="min-w-0 py-1 wrap-anywhere">{targetName(target)}</span>
        <Button variant="ghost" size="icon-sm" class="shrink-0 pointer-coarse:size-11" aria-label={fmt(form.removeTarget, { target: targetName(target) })} onclick={() => (targets = targets.filter((_, at) => at !== index))}><XIcon class="size-3.5" aria-hidden="true" /></Button>
      </li>
    {/each}
  </ul>
{/if}
{#if freeTags.length + freeHosts.length > 0}
  <Select.Root type="single" disabled={targets.length >= HOST_CREDENTIAL_LIMITS.targets} bind:value={() => "", add}>
    <Select.Trigger id={`${name}-target`} class="tap-target w-full min-w-0" data-testid={`${name}-target`}><SelectName text={form.addTarget} class="text-muted-foreground" /></Select.Trigger>
    <Select.Content class={SELECT_NAME_CONTENT}>
      {#if freeTags.length > 0}
        <Select.Group>
          <Select.GroupHeading>{form.tags}</Select.GroupHeading>
          {#each freeTags as tag (tag)}<Select.Item class="tap-target" value={`tag:${tag}`}><SelectName text={tag} wrap /></Select.Item>{/each}
        </Select.Group>
      {/if}
      {#if freeHosts.length > 0}
        <Select.Group>
          <Select.GroupHeading>{form.hosts}</Select.GroupHeading>
          {#each freeHosts as host (host.id)}<Select.Item class="tap-target" value={`host:${host.id}`}><SelectName text={host.label} wrap /></Select.Item>{/each}
        </Select.Group>
      {/if}
    </Select.Content>
  </Select.Root>
{:else if targets.length === 0}
  <p class="text-muted-foreground text-sm">{form.noChoices}</p>
{/if}
