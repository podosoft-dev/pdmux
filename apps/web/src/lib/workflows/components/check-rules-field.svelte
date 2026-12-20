<script lang="ts">
  /**
   * A `session.check`'s rules: one bordered row per rule, its id and kind on top, then the
   * fields that kind reads. The shapes, bounds and patterns are `@pdmux/core`'s
   * (`checkRuleFields`, `checkRuleProblems`); this draws them and files the parser's problems
   * under the rule they name. Changing a rule's kind or git test drops the fields the new
   * shape does not read (`ruleWith`), so nothing hidden is saved.
   */
  import { CHECK_CLEAN_SCOPES, CHECK_GIT_TESTS, CHECK_LIMITS, CHECK_RULE_KINDS, CHECK_SHELL_TOOL, type WorkflowIssue } from "@pdmux/core";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import XIcon from "@lucide/svelte/icons/x";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Input } from "#lib/components/ui/input/index.js";
  import { Label } from "#lib/components/ui/label/index.js";
  import * as Select from "#lib/components/ui/select/index.js";
  import { Switch } from "#lib/components/ui/switch/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { checkRulesOf, issueText, newCheckRule, ruleInputsOf, ruleIssues, ruleTakesInput, ruleWith, ruleWithInput, strayRuleIssues } from "../node-form";

  let {
    id,
    value,
    issues,
    editable,
    onChange,
  }: {
    id: string;
    value: unknown;
    /** The node's problems; the ones under each rule are shown on that rule. */
    issues: readonly Pick<WorkflowIssue, "code" | "path">[];
    editable: boolean;
    onChange: (rules: Record<string, unknown>[]) => void;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows);
  const words = $derived(copy.checkRule);
  const rules = $derived(checkRulesOf(value));

  function text(field: unknown): string {
    return typeof field === "string" ? field : "";
  }

  function set(index: number, name: string, next: unknown): void {
    onChange(rules.map((rule, at) => (at === index ? ruleWith(rule, name, next) : rule)));
  }

  function setRule(index: number, next: Record<string, unknown>): void {
    onChange(rules.map((rule, at) => (at === index ? next : rule)));
  }

  function numberOf(raw: string): number | undefined {
    if (raw.trim() === "") return undefined;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : undefined;
  }

  function problems(index: number, field: string | null): string[] {
    const own = ruleIssues(issues, index).filter((issue) => issue.field === field);
    return [...new Set(own.map((issue) => issueText(issue, copy)))];
  }

  /** Problems on a field this rule's form has no box for (`strayRuleIssues`). */
  function stray(index: number, rule: Record<string, unknown>): string[] {
    return [...new Set(strayRuleIssues(issues, index, rule).map((issue) => issueText(issue, copy)))];
  }
</script>

{#snippet said(messages: string[])}
  {#each messages as message, index (index)}<p class="text-status-danger text-xs" data-testid="workflow-check-rule-problem">{message}</p>{/each}
{/snippet}

{#snippet textBox(index: number, rule: Record<string, unknown>, name: string, label: string, mono: boolean, hint: string | null)}
  {@const boxId = `${id}-${index}-${name}`}
  <div class="grid gap-1">
    <Label for={boxId} class="text-xs font-normal">{label}</Label>
    <Input class={["tap-target", mono ? "font-mono text-xs" : ""]} id={boxId} value={text(rule[name])} disabled={!editable} autocapitalize="none" autocomplete="off" spellcheck={false}
      oninput={(event) => set(index, name, event.currentTarget.value)} data-testid={`workflow-check-rule-${name}`} />
    {@render said(problems(index, name))}
    {#if hint}<p class="text-muted-foreground text-xs">{hint}</p>{/if}
  </div>
{/snippet}

{#snippet conditionBox(index: number, rule: Record<string, unknown>, at: number, name: "field" | "pattern", label: string)}
  {@const boxId = `${id}-${index}-input-${at}-${name}`}
  <div class="grid min-w-0 gap-1">
    <Label for={boxId} class="text-xs font-normal">{label}</Label>
    <Input class="tap-target font-mono text-xs" id={boxId} value={text(ruleInputsOf(rule)[at]?.[name])} disabled={!editable} autocapitalize="none" autocomplete="off" spellcheck={false}
      oninput={(event) => setRule(index, ruleWithInput(rule, at, name, event.currentTarget.value))} data-testid={`workflow-check-rule-input-${name}`} />
    {@render said(problems(index, `input[${at}].${name}`))}
  </div>
{/snippet}

<!-- The conditions on a call's input, one row each: its two boxes sit side by side only where there is room. -->
{#snippet inputConditions(index: number, rule: Record<string, unknown>)}
  {@const conditions = ruleInputsOf(rule)}
  <div class="grid gap-2" role="group" aria-labelledby={`${id}-${index}-input`} data-testid="workflow-check-rule-input">
    <span id={`${id}-${index}-input`} class="text-xs">{words.input}</span>
    {#each conditions as _, at (at)}
      <div class="flex items-start gap-2" data-testid="workflow-check-rule-input-row">
        <div class="grid min-w-0 flex-1 items-start gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
          {@render conditionBox(index, rule, at, "field", words.inputField)}
          {@render conditionBox(index, rule, at, "pattern", words.inputPattern)}
        </div>
        {#if editable}
          <Button variant="ghost" size="icon-sm" class="mt-5 shrink-0 pointer-coarse:size-11" aria-label={fmt(words.inputRemove, { n: at + 1 })} onclick={() => set(index, "input", conditions.filter((_, other) => other !== at))} data-testid="workflow-check-rule-input-remove">
            <XIcon class="size-4" aria-hidden="true" />
          </Button>
        {/if}
      </div>
      {@render said(problems(index, `input[${at}]`))}
    {/each}
    {@render said(problems(index, "input"))}
    <p class="text-muted-foreground text-xs">{words.inputFormat}</p>
    {#if editable && conditions.length < CHECK_LIMITS.inputs}
      <Button variant="outline" size="sm" class="tap-target w-fit" onclick={() => set(index, "input", [...conditions, {}])} data-testid="workflow-check-rule-input-add">
        <PlusIcon class="size-4" aria-hidden="true" />{words.inputAdd}
      </Button>
    {/if}
  </div>
{/snippet}

{#snippet numberBox(index: number, rule: Record<string, unknown>, name: string, label: string)}
  {@const boxId = `${id}-${index}-${name}`}
  <div class="grid min-w-0 gap-1">
    <Label for={boxId} class="text-xs font-normal">{label}</Label>
    <Input class="tap-target" id={boxId} type="number" inputmode="numeric" value={typeof rule[name] === "number" ? String(rule[name]) : ""} disabled={!editable}
      oninput={(event) => set(index, name, numberOf(event.currentTarget.value))} data-testid={`workflow-check-rule-${name}`} />
    {@render said(problems(index, name))}
  </div>
{/snippet}

{#snippet switchRow(index: number, rule: Record<string, unknown>, name: string, label: string, fallback: boolean)}
  {@const boxId = `${id}-${index}-${name}`}
  <div class="flex items-center gap-2">
    <Switch id={boxId} class="tap-area" checked={typeof rule[name] === "boolean" ? rule[name] === true : fallback} disabled={!editable}
      onCheckedChange={(checked) => set(index, name, checked === fallback ? undefined : checked)} data-testid={`workflow-check-rule-${name}`} />
    <Label for={boxId} class="text-xs font-normal">{label}</Label>
  </div>
  {@render said(problems(index, name))}
{/snippet}

<div class="grid gap-3" data-testid="workflow-check-rules">
  {#each rules as rule, index (index)}
    {@const kind = text(rule.kind)}
    <div class="grid gap-2 rounded-md border p-2" data-testid="workflow-check-rule" data-kind={kind} data-rule-id={text(rule.id)}>
      <!-- The kind's basis is the room its longest name takes in either language: where the two do not fit beside each other, it goes under the ID. -->
      <div class="flex flex-wrap items-end gap-2">
        <div class="grid min-w-0 flex-1 basis-24 gap-1">
          <Label for={`${id}-${index}-id`} class="text-xs font-normal">{words.id}</Label>
          <Input class="tap-target font-mono text-xs" id={`${id}-${index}-id`} value={text(rule.id)} disabled={!editable} autocapitalize="none" autocomplete="off" spellcheck={false}
            oninput={(event) => set(index, "id", event.currentTarget.value)} data-testid="workflow-check-rule-id" />
        </div>
        <div class="grid min-w-0 flex-[1.4] basis-44 gap-1">
          <Label for={`${id}-${index}-kind`} class="text-xs font-normal">{words.kind}</Label>
          <Select.Root type="single" value={kind} disabled={!editable} onValueChange={(next) => set(index, "kind", next)}>
            <Select.Trigger id={`${id}-${index}-kind`} class="tap-target w-full min-w-0" data-testid="workflow-check-rule-kind">{(words.kinds as Record<string, string>)[kind] ?? kind}</Select.Trigger>
            <Select.Content>
              {#each CHECK_RULE_KINDS as option (option)}<Select.Item value={option}>{words.kinds[option]}</Select.Item>{/each}
            </Select.Content>
          </Select.Root>
        </div>
        {#if editable}
          <Button variant="ghost" size="icon-sm" class="shrink-0 pointer-coarse:size-11" aria-label={fmt(words.remove, { id: text(rule.id) })} onclick={() => onChange(rules.filter((_, at) => at !== index))} data-testid="workflow-check-rule-remove">
            <XIcon class="size-4" aria-hidden="true" />
          </Button>
        {/if}
      </div>
      {@render said([...problems(index, null), ...problems(index, "id"), ...problems(index, "kind")])}
      {#if kind === "ran" || kind === "didNot"}
        {@render textBox(index, rule, "tool", words.tool, true, words.toolHint)}
        {#if text(rule.tool) === CHECK_SHELL_TOOL}
          {@render textBox(index, rule, "command", words.command, true, words.commandHint)}
        {:else if ruleTakesInput(rule)}
          {@render inputConditions(index, rule)}
        {/if}
        {#if kind === "ran"}
          {@render numberBox(index, rule, "atLeast", words.atLeast)}
          {@render switchRow(index, rule, "afterLastChange", words.afterLastChange, false)}
        {/if}
      {:else if kind === "git"}
        {@const test = text(rule.test)}
        <div class="grid gap-1">
          <Label for={`${id}-${index}-test`} class="text-xs font-normal">{words.test}</Label>
          <Select.Root type="single" value={test} disabled={!editable} onValueChange={(next) => set(index, "test", next)}>
            <Select.Trigger id={`${id}-${index}-test`} class="tap-target w-full" data-testid="workflow-check-rule-test">{(words.tests as Record<string, string>)[test] ?? test}</Select.Trigger>
            <Select.Content>
              {#each CHECK_GIT_TESTS as option (option)}<Select.Item value={option}>{words.tests[option]}</Select.Item>{/each}
            </Select.Content>
          </Select.Root>
          {@render said(problems(index, "test"))}
        </div>
        {#if test === "clean"}
          <!-- Absent is the whole folder, as before the choice existed: only "run" is stored. -->
          {@const scope = text(rule.scope) || "folder"}
          <div class="grid gap-1">
            <Label for={`${id}-${index}-scope`} class="text-xs font-normal">{words.scope}</Label>
            <Select.Root type="single" value={scope} disabled={!editable} onValueChange={(next) => set(index, "scope", next === "folder" ? undefined : next)}>
              <Select.Trigger id={`${id}-${index}-scope`} class="tap-target w-full" data-testid="workflow-check-rule-scope">{(words.scopes as Record<string, string>)[scope] ?? scope}</Select.Trigger>
              <Select.Content>
                {#each CHECK_CLEAN_SCOPES as option (option)}<Select.Item value={option}>{words.scopes[option]}</Select.Item>{/each}
              </Select.Content>
            </Select.Root>
            {#if scope === "run"}<p class="text-muted-foreground text-xs" data-testid="workflow-check-rule-scope-hint">{words.scopeRunHint}</p>{/if}
            {@render said(problems(index, "scope"))}
          </div>
        {:else if test === "branch"}
          {@render textBox(index, rule, "pattern", words.pattern, true, null)}
        {:else if test === "ahead"}
          {@render textBox(index, rule, "base", words.base, true, null)}
          <div class="grid grid-cols-2 items-start gap-2">
            {@render numberBox(index, rule, "min", words.min)}
            {@render numberBox(index, rule, "max", words.max)}
          </div>
        {:else if test === "remoteBranch"}
          <div class="grid grid-cols-2 items-start gap-2">
            {@render textBox(index, rule, "remote", words.remote, true, null)}
            {@render textBox(index, rule, "branch", words.branch, true, null)}
          </div>
          {@render switchRow(index, rule, "exists", words.exists, true)}
        {/if}
      {/if}
      {@render said(stray(index, rule))}
    </div>
  {/each}
  {#if editable}
    <Button variant="outline" size="sm" class="tap-target w-fit" onclick={() => onChange([...rules, newCheckRule(rules)])} data-testid="workflow-check-rule-add">
      <PlusIcon class="size-4" aria-hidden="true" />{words.add}
    </Button>
  {/if}
</div>
