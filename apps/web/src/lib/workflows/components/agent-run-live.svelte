<script lang="ts">
  /**
   * What Claude does while an `agent.run` step runs. The CLI prints an event a line, which is nothing a person reads: it is read
   * as the conversation it is. What it writes beside that (`stderr`) is shown as it is.
   */
  import type { Conversation } from "@pdmux/core";
  import { untrack } from "svelte";

  import { getI18n } from "#lib/i18n/index.js";
  import { agentRunDoing, liveConversation } from "../agent-run-view";
  import { countedText } from "../conversation";
  import { followOutput, liveSentence, liveStreams, NOTHING_YET, thisPage, type LiveShown, type LiveStepView } from "../live-output";
  import type { WorkflowStepView } from "../types";
  import ConversationBox from "./conversation-box.svelte";
  import OutputTail from "./output-tail.svelte";

  let { step, ask }: {
    step: WorkflowStepView;
    ask: (stepId: string, since: string | null) => Promise<LiveStepView>;
  } = $props();

  const i18n = getI18n();
  const copy = $derived(i18n.t.workflows.runView);
  const doing = $derived(agentRunDoing(step));
  const follows = $derived(doing === "sent" || doing === "working" || doing === "stopping");
  const one = $derived(`${step.id}:${step.attempt}`);

  let shown = $state.raw<LiveShown>(NOTHING_YET);
  let conversation = $state.raw<Conversation | null>(null);
  let area = $state<HTMLElement | null>(null);
  let box = $state<ReturnType<typeof ConversationBox> | null>(null);

  $effect(() => {
    void one;
    if (!follows) return;
    const [asker, stepId] = untrack(() => [ask, step.id] as const);
    [shown, conversation] = [NOTHING_YET, null];
    return followOutput((since) => asker(stepId, since), (next) => {
      const read = next.stdout === shown.stdout ? null : liveConversation(next.stdout);
      void box?.take(read, area?.closest<HTMLElement>('[data-testid="workflow-run-scroll"]') ?? null, () => ([shown, conversation] = [next, read ?? conversation]));
    }, thisPage());
  });

  const stderr = $derived(liveStreams({ stdout: [], stderr: shown.stderr }, copy.live.gap)[0] ?? null);
  const said = $derived(shown.state === "unsupported" ? copy.agentRun.noLive : liveSentence(shown, copy.live));
</script>

{#if follows}
  <section bind:this={area} class="grid min-w-0 gap-1.5" data-testid="workflow-agent-run-live" data-live={shown.state}>
    {#key one}<ConversationBox bind:this={box} name={`live-${step.id}`} empty={copy.agentRun.nothingSaid} noStart={shown.stdout[0]?.unheard ? copy.conversation.startUnheard : undefined} />{/key}
    {#each conversation ? countedText(conversation, copy.conversation) : [] as sentence (sentence)}<p class="text-muted-foreground" data-testid="workflow-step-conversation-skipped">{sentence}</p>{/each}
    {#if stderr}
      <p class="text-muted-foreground"><span class="font-medium">{copy.rows.stderr}</span> <span class="font-mono text-2xs">stderr</span>{#if stderr.cut}{" "}<span>({copy.rows.tail})</span>{/if}</p>
      <OutputTail text={stderr.text} label={copy.rows.stderr} held={copy.live.held} />
    {/if}
    {#if said}<p class="text-muted-foreground break-words" data-testid="workflow-step-live-said">{said}</p>{/if}
  </section>
{/if}
