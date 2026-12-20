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
  import InfoHint from "#lib/dashboard/components/info-hint.svelte";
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
  <div class="flex items-center gap-1"><Label for="workflow-max-runs">{copy.maxRuns}</Label><span class="-my-3 inline-flex pointer-coarse:my-0"><InfoHint label={copy.maxRuns} text={copy.maxRunsHelp} descriptionId="workflow-max-runs-help" /></span></div>
  <Input id="workflow-max-runs" type="number" inputmode="numeric" class="tap-target w-32" aria-describedby="workflow-max-runs-help workflow-max-runs-empty" value={value?.maxRuns ?? ""} disabled={!editable} oninput={(event) => change({ maxRuns: minutesOf(event.currentTarget.value) })} />
  <p id="workflow-max-runs-empty" class="text-muted-foreground text-xs">{copy.maxRunsEmpty}</p>
  {@render problems("concurrency.maxRuns")}
  {@render problems("concurrency")}
</div>
<div class="grid min-w-0 gap-1.5" data-testid="workflow-settings-group">
  <div class="flex items-center gap-1"><Label for="workflow-lock-group">{copy.group}</Label><span class="-my-3 inline-flex pointer-coarse:my-0"><InfoHint label={copy.group} text={copy.groupHelp} descriptionId="workflow-lock-group-help" /></span></div>
  <Input id="workflow-lock-group" class="tap-target w-full sm:w-80" autocapitalize="none" autocomplete="off" spellcheck={false} placeholder="release" aria-describedby="workflow-lock-group-help workflow-lock-group-format" value={value?.group ?? ""} disabled={!editable} oninput={(event) => change({ group: event.currentTarget.value || undefined })} />
  <p id="workflow-lock-group-format" class="text-muted-foreground text-xs">{copy.groupFormat}</p>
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
    <div class="flex items-center gap-1"><Label for="workflow-lock-mode">{copy.groupMode}</Label><span class="-my-3 inline-flex pointer-coarse:my-0"><InfoHint label={copy.groupMode} text={copy.groupModeHelp} descriptionId="workflow-lock-mode-help" /></span></div>
    <Select.Root type="single" value={value.mode ?? "exclusive"} disabled={!editable} onValueChange={(mode) => change({ mode: mode as WorkflowGroupMode })}>
      <Select.Trigger id="workflow-lock-mode" class="tap-target w-full sm:w-80" aria-describedby="workflow-lock-mode-help" data-testid="workflow-settings-group-mode">{modes[value.mode ?? "exclusive"]}</Select.Trigger>
      <Select.Content>{#each WORKFLOW_GROUP_MODES as mode (mode)}<Select.Item value={mode}>{modes[mode]}</Select.Item>{/each}</Select.Content>
    </Select.Root>
    {@render problems("concurrency.mode")}
  </div>
  <div class="grid gap-1.5">
    <Label for="workflow-lock-wait">{copy.groupWait}</Label>
    <Input id="workflow-lock-wait" type="number" inputmode="numeric" class="tap-target w-32" placeholder="1440" aria-describedby="workflow-lock-wait-empty" value={value.waitMinutes ?? ""} disabled={!editable} oninput={(event) => change({ waitMinutes: minutesOf(event.currentTarget.value) })} />
    <p id="workflow-lock-wait-empty" class="text-muted-foreground text-xs">{copy.groupWaitEmpty}</p>
    {@render problems("concurrency.waitMinutes")}
  </div>
  <div class="grid gap-1.5">
    <Label for="workflow-lock-notice">{copy.groupNotice}</Label>
    <Input id="workflow-lock-notice" type="number" inputmode="numeric" class="tap-target w-32" placeholder="240" aria-describedby="workflow-lock-notice-empty" value={value.noticeMinutes ?? ""} disabled={!editable} oninput={(event) => change({ noticeMinutes: minutesOf(event.currentTarget.value) })} />
    <p id="workflow-lock-notice-empty" class="text-muted-foreground text-xs">{copy.groupNoticeEmpty}</p>
    {@render problems("concurrency.noticeMinutes")}
  </div>
{/if}
