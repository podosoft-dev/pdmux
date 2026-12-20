<script lang="ts">
  /**
   * What a command step printed: while it runs, what the page asks for once a second; when it ended, what the step stores.
   *
   * ⚠ ONE LIST FOR BOTH, SO THE SAME BOXES STAY. The stored result takes the live text's place in them: nothing is drawn anew, and
   * somebody who scrolled up in a box keeps what they read.
   */
  import { untrack } from "svelte";

  import { getI18n } from "#lib/i18n/index.js";
  import type { ExecResultView } from "../exec-attempts";
  import { keepPlace, readBox } from "../keep-place";
  import { waitsToLookAgain } from "../step-pending";
  import { followOutput, liveSentence, liveStreams, NOTHING_YET, thisPage, type LiveShown, type LiveStepView, type StreamText } from "../live-output";
  import type { WorkflowStepView } from "../types";
  import OutputTail from "./output-tail.svelte";

  let { step, result, ask = null }: {
    step: WorkflowStepView;
    /** What the ended command is stored with. */
    result: ExecResultView | null;
    /** Asks the server what the step's command has printed; null where nobody follows it. */
    ask?: ((stepId: string, since: string | null) => Promise<LiveStepView>) | null;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows.runView);
  const underWay = $derived(step.nodeType === "host.exec" && !result?.ran && !waitsToLookAgain(step) && (step.status === "running" || step.status === "waiting"));
  const one = $derived(`${step.id}:${step.attempt}`);
  let shown = $state<LiveShown>(NOTHING_YET);

  $effect(() => {
    void one;
    if (!underWay || !ask) return;
    const [asker, stepId] = untrack(() => [ask, step.id] as const);
    shown = NOTHING_YET;
    return followOutput((since) => asker(stepId, since), (next) => void hold(() => (shown = next)), thisPage());
  });

  const streams = $derived<StreamText[]>(
    result?.ran
      ? ([["stderr", result.stderr], ["stdout", result.stdout]] as const).flatMap(([key, text]) => (text ? [{ key, text, cut: result.truncated }] : []))
      : underWay ? liveStreams(shown, copy.live.gap) : [],
  );
  const said = $derived(underWay && ask ? liveSentence(shown, copy.live) : null);

  let area = $state<HTMLElement | null>(null);
  /** Draws new text without moving a box somebody reads: one above it may grow or appear, and the page is scrolled by as much. */
  function hold(change: () => void): Promise<void> {
    return keepPlace(area?.closest<HTMLElement>('[data-testid="workflow-run-scroll"]') ?? null, readBox(area), change);
  }
</script>

{#if streams.length > 0 || said}
  <div bind:this={area} class="grid min-w-0 gap-3" data-testid="workflow-step-streams" data-live={underWay ? shown.state : undefined}>
    {#each streams as stream (`${one}:${stream.key}`)}
      <div class="grid min-w-0 gap-1" data-testid="workflow-step-stream" data-stream={stream.key}>
        <p class="text-muted-foreground"><span class="font-medium">{copy.rows[stream.key]}</span> <span class="font-mono text-2xs">{stream.key}</span>{#if stream.cut}{" "}<span>({copy.rows.tail})</span>{/if}</p>
        <OutputTail text={stream.text} label={copy.rows[stream.key]} held={copy.live.held} />
      </div>
    {/each}
    {#if said}<p class="text-muted-foreground break-words" data-testid="workflow-step-live-said">{said}</p>{/if}
  </div>
{/if}
