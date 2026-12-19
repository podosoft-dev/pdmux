<script lang="ts">
  /**
   * The attempts at a command, or at an `agent.run`, before the one its step shows: a line each (when, how long, how it ended), and what it
   * printed last under the line once it is opened. Several may be open: they are read side by side.
   */
  import ChevronDownIcon from "@lucide/svelte/icons/chevron-down";
  import { Button } from "#lib/components/ui/button/index.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import type { AskConversation } from "../conversation";
  import { execAttempts } from "../exec-attempts";
  import { formatElapsed } from "../run-model";
  import { formatFlowClock, formatFlowDateTime } from "../time";
  import type { WorkflowStepView } from "../types";
  import OutputTail from "./output-tail.svelte";
  import StepConversation from "./step-conversation.svelte";

  let { step, others = new Set<number>(), askConversation = null }: {
    step: Pick<WorkflowStepView, "id" | "nodeType" | "output">;
    /** The attempts whose conversation is another one than the step itself offers. */
    others?: ReadonlySet<number>;
    askConversation?: AskConversation | null;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows.runView);
  const view = $derived(execAttempts(step, copy, i18n.locale));
  let open = $state<number[]>([]);
  const press = (number: number): void => {
    open = open.includes(number) ? open.filter((one) => one !== number) : [...open, number];
  };
</script>

{#if view.kept.length > 0}
  <section class="grid min-w-0 gap-1 text-xs" data-testid="workflow-exec-attempts">
    <p class="text-muted-foreground font-medium">{fmt(copy.judge.earlier, { count: view.older + view.kept.length })}</p>
    {#if view.older > 0}<p class="text-muted-foreground" data-testid="workflow-exec-attempts-older">{fmt(copy.rows.older, { count: view.older })}</p>{/if}
    <ol class="grid min-w-0 gap-0.5">
      {#each view.kept as attempt (attempt.number)}
        {@const isOpen = open.includes(attempt.number)}
        {@const panel = `attempt-${step.id}-${attempt.number}`}
        <li class="grid min-w-0 gap-1" data-testid="workflow-exec-attempt" data-number={attempt.number}>
          <!-- The text starts on the detail's line; the hover reaches 8px past it on both sides. -->
          <Button
            variant="ghost"
            size="sm"
            class="hover:bg-state-hover aria-expanded:bg-transparent aria-expanded:hover:bg-state-hover dark:hover:bg-state-hover relative -mx-[9px] h-auto min-h-7 min-w-0 flex-wrap content-center justify-start gap-x-2 gap-y-0 py-1 pr-8 pl-2 text-left text-xs font-normal tabular-nums pointer-coarse:min-h-11"
            aria-expanded={isOpen}
            aria-controls={isOpen ? panel : undefined}
            onclick={() => press(attempt.number)}
            data-testid="workflow-exec-attempt-line"
          >
            <span class="text-muted-foreground min-w-4">#{attempt.number}</span>
            {#if attempt.at}<time class="w-14 shrink-0 font-mono text-2xs" datetime={attempt.at} title={formatFlowDateTime(attempt.at, i18n.locale)}>{formatFlowClock(attempt.at, i18n.locale)}</time>{/if}
            <span class="min-w-14">{attempt.elapsedMs === null ? "" : formatElapsed(attempt.elapsedMs, i18n.t.workflows.elapsed)}</span>
            {#if attempt.reason}<span class="min-w-0 truncate">{attempt.reason.short}</span>{:else}<span>{copy.rows.exitCode} <span class="font-medium">{attempt.exitCode}</span></span>{/if}
            <span class="sr-only">{copy.rows.tail}</span>
            <ChevronDownIcon class={["text-muted-foreground absolute top-1/2 right-2 size-3.5 -translate-y-1/2 motion-safe:transition-[rotate]", isOpen && "rotate-180"]} aria-hidden="true" />
          </Button>
          {#if isOpen}
            <div id={panel} class="grid min-w-0 gap-1 pb-2" data-testid="workflow-exec-attempt-detail">
              {#if attempt.reason}<p class="break-words">{attempt.reason.text}</p>{/if}
              {#if attempt.stderr}
                <p class="text-muted-foreground"><span class="font-medium">{copy.rows.stderr}</span> <span class="font-mono text-2xs">stderr</span></p>
                <OutputTail text={attempt.stderr} label={`#${attempt.number} ${copy.rows.stderr}: ${copy.rows.tail}`} testid="workflow-exec-attempt-stderr" />
              {/if}
              {#if attempt.stdout}
                {#if attempt.stderr}<p class="text-muted-foreground"><span class="font-medium">{copy.rows.stdout}</span> <span class="font-mono text-2xs">stdout</span></p>{/if}
                <OutputTail text={attempt.stdout} label={`#${attempt.number} ${copy.rows.stdout}: ${copy.rows.tail}`} testid="workflow-exec-attempt-stdout" />
              {/if}
              {#if attempt.ran && !attempt.stdout && !attempt.stderr}<p class="text-muted-foreground">{copy.rows.printedNothing}</p>{/if}
              {#if attempt.cost}<p class="text-muted-foreground tabular-nums">{fmt(attempt.estimated ? copy.judgeCost : copy.cost.command, { cost: attempt.cost })}</p>{/if}
              {#if askConversation && others.has(attempt.number)}<StepConversation stepId={step.id} attempt={attempt.number} goesOn={false} ask={askConversation} />{/if}
            </div>
          {/if}
        </li>
      {/each}
    </ol>
  </section>
{/if}
