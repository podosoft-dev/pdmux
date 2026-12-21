<script lang="ts">
  import { STATE_LAST_COMMENT, stateConditions, stateValueEntries, type IssueStateCondition } from "@pdmux/core";
  import { Label } from "#lib/components/ui/label/index.js";
  import { Switch } from "#lib/components/ui/switch/index.js";
  import { Textarea } from "#lib/components/ui/textarea/index.js";
  import { getI18n } from "#lib/i18n/index.js";
  import IssueChoice from "./issue-choice.svelte";

  let { id, names, value, filter, editable, onChange }: {
    id: string;
    names: readonly string[];
    value: unknown;
    filter: boolean;
    editable: boolean;
    onChange: (next: Record<string, unknown> | undefined) => void;
  } = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows.issueEditor);
  const rows = $derived(new Map<string, string | IssueStateCondition>(filter ? stateConditions(value) : stateValueEntries(value)));
  // A value whose declaration was removed must still be visible so the person can remove or restore it.
  const keys = $derived([...new Set([...names, ...rows.keys()])].filter(Boolean));

  function set(name: string, next?: string | IssueStateCondition): void {
    const changed = new Map(rows);
    if (next === undefined) changed.delete(name);
    else changed.set(name, next);
    onChange(changed.size ? Object.fromEntries(changed) : undefined);
  }

  function written(item: string | IssueStateCondition | undefined): string {
    if (!item || typeof item === "string") return item ?? "";
    return "is" in item ? item.is : item.isNot;
  }

  function condition(negative: boolean, text: string): IssueStateCondition {
    return negative ? { isNot: text } : { is: text };
  }
</script>

<div class="grid min-w-0 gap-3" data-testid="issue-values">
  {#if !keys.length}<p class="text-muted-foreground text-xs">{copy.needNames}</p>{/if}
  {#each keys as name, index (name)}
    {@const key = id + "-" + index}
    {@const item = rows.get(name)}
    {@const active = item !== undefined}
    {@const negative = typeof item === "object" && "isNot" in item}
    {@const text = written(item)}
    <div class="grid min-w-0 gap-2">
      <div class="flex min-w-0 items-center gap-3">
        <Switch id={key} class="tap-area" disabled={!editable} checked={active}
          onCheckedChange={(on) => set(name, on ? (filter ? { is: "" } : "") : undefined)} />
        <Label class="min-w-0 [overflow-wrap:anywhere]" for={key}>{name}</Label>
      </div>
      {#if active}
        {#if filter}
          <IssueChoice id={key + "-op"} label={copy.compare} value={negative ? "isNot" : "is"}
            options={[{ value: "is", label: copy.is }, { value: "isNot", label: copy.isNot }]} {editable}
            onChange={(op) => set(name, condition(op === "isNot", text))} />
          <div class="flex items-center gap-3">
            <Switch id={key + "-last"} class="tap-area" disabled={!editable} checked={text === STATE_LAST_COMMENT}
              onCheckedChange={(on) => set(name, condition(negative, on ? STATE_LAST_COMMENT : ""))} />
            <Label for={key + "-last"}>{copy.useLast}</Label>
          </div>
        {/if}
        {#if !filter || text !== STATE_LAST_COMMENT}
          <Label for={key + "-text"}>{filter ? copy.literal : copy.template}</Label>
          <Textarea id={key + "-text"} rows={2} value={text} disabled={!editable} class="tap-target"
            oninput={(event) => set(name, filter ? condition(negative, event.currentTarget.value) : event.currentTarget.value)} />
        {/if}
      {/if}
    </div>
  {/each}
</div>
