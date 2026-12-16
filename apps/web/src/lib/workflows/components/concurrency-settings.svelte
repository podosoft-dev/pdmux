<script lang="ts">
  /**
   * How many runs of the workflow go together, and the lock group it shares with other workflows. The groups the
   * organization uses already are offered by name, and the other workflows of the chosen one are named: a name typed
   * wrong is a group of its own, which nothing else would say.
   */
  import type { WorkflowConcurrency, WorkflowGroupMode } from "@pdmux/core";
  import { WORKFLOW_GROUP_MODES } from "@pdmux/core";
  import { onMount } from "svelte";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { workflowsApi } from "../api";
  import { groupPeers, minutesOf, withConcurrency } from "../lock-group";
  import type { LockGroupView } from "../types";

  let { value, workflowId, editable, problemsAt, onChange }: {
    value: WorkflowConcurrency | undefined;
    workflowId: string;
    editable: boolean;
    /** The problems at exactly this path, in words. */
    problemsAt: (path: string) => string[];
    onChange: (next: WorkflowConcurrency | undefined) => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows.settings);
  const modes = $derived(copy.groupModes as Record<WorkflowGroupMode, string>);
  let groups = $state<LockGroupView[]>([]);
  const others = $derived(groups.filter((group) => group.name !== value?.group && group.workflows.some((workflow) => workflow.id !== workflowId)));
  const peers = $derived(groupPeers(groups, value?.group, workflowId));
  const change = (patch: Parameters<typeof withConcurrency>[1]): void => onChange(withConcurrency(value, patch));

  onMount(() => {
    // The names are a help; without them the field still takes one.
    workflowsApi.lockGroups().then((read) => (groups = read), () => undefined);
  });
</script>

{#snippet problems(path: string)}
  {#each problemsAt(path) as problem (problem)}<p class="text-status-danger text-xs">{problem}</p>{/each}
{/snippet}

<div class="grid gap-1.5">
  <Label for="workflow-max-runs">{copy.maxRuns}</Label>
  <Input id="workflow-max-runs" type="number" inputmode="numeric" class="tap-target w-32" value={value?.maxRuns ?? ""} disabled={!editable} oninput={(event) => change({ maxRuns: minutesOf(event.currentTarget.value) })} />
  <p class="text-muted-foreground text-xs">{copy.maxRunsHelp}</p>
  {@render problems("concurrency.maxRuns")}
  {@render problems("concurrency")}
</div>
<div class="grid min-w-0 gap-1.5" data-testid="workflow-settings-group">
  <Label for="workflow-lock-group">{copy.group}</Label>
  <Input id="workflow-lock-group" class="tap-target w-full sm:w-80" autocapitalize="none" autocomplete="off" spellcheck={false} placeholder="release" value={value?.group ?? ""} disabled={!editable} oninput={(event) => change({ group: event.currentTarget.value || undefined })} />
  <p class="text-muted-foreground text-xs">{copy.groupHelp}</p>
  {@render problems("concurrency.group")}
  {#if editable && others.length > 0}
    <div class="flex min-w-0 flex-wrap items-center gap-1.5" data-testid="workflow-settings-group-names">
      <span class="text-muted-foreground text-xs">{copy.groupKnown}</span>
      {#each others as group (group.name)}<Button variant="outline" size="sm" class="max-w-full pointer-coarse:h-11" onclick={() => change({ group: group.name })}><span class="truncate">{group.name}</span></Button>{/each}
    </div>
  {/if}
  {#if value?.group}
    <p class="text-muted-foreground text-xs break-words" data-testid="workflow-settings-group-peers">
      {peers.length > 0 ? fmt(copy.groupPeers, { workflows: peers.map((peer) => `${peer.name} (${modes[peer.mode]})`).join(", ") }) : copy.groupAlone}
    </p>
  {/if}
</div>
{#if value?.group}
  <div class="grid gap-1.5">
    <Label for="workflow-lock-mode">{copy.groupMode}</Label>
    <Select.Root type="single" value={value.mode ?? "exclusive"} disabled={!editable} onValueChange={(mode) => change({ mode: mode as WorkflowGroupMode })}>
      <Select.Trigger id="workflow-lock-mode" class="tap-target w-full sm:w-80" data-testid="workflow-settings-group-mode">{modes[value.mode ?? "exclusive"]}</Select.Trigger>
      <Select.Content>{#each WORKFLOW_GROUP_MODES as mode (mode)}<Select.Item value={mode}>{modes[mode]}</Select.Item>{/each}</Select.Content>
    </Select.Root>
    <p class="text-muted-foreground text-xs">{copy.groupModeHelp}</p>
    {@render problems("concurrency.mode")}
  </div>
  <div class="grid gap-1.5">
    <Label for="workflow-lock-wait">{copy.groupWait}</Label>
    <Input id="workflow-lock-wait" type="number" inputmode="numeric" class="tap-target w-32" placeholder="1440" value={value.waitMinutes ?? ""} disabled={!editable} oninput={(event) => change({ waitMinutes: minutesOf(event.currentTarget.value) })} />
    <p class="text-muted-foreground text-xs">{copy.groupWaitHelp}</p>
    {@render problems("concurrency.waitMinutes")}
  </div>
  <div class="grid gap-1.5">
    <Label for="workflow-lock-notice">{copy.groupNotice}</Label>
    <Input id="workflow-lock-notice" type="number" inputmode="numeric" class="tap-target w-32" placeholder="240" value={value.noticeMinutes ?? ""} disabled={!editable} oninput={(event) => change({ noticeMinutes: minutesOf(event.currentTarget.value) })} />
    <p class="text-muted-foreground text-xs">{copy.groupNoticeHelp}</p>
    {@render problems("concurrency.noticeMinutes")}
  </div>
{/if}
