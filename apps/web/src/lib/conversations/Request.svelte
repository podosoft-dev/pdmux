<script lang="ts">
  import CircleHelpIcon from "@lucide/svelte/icons/circle-question-mark";
  import { DISPATCH_TEXT_MAX } from "@pdmux/core";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Textarea } from "#lib/components/ui/textarea/index.js";
  import { providers, validPrompt, type Answer, type Summary } from "./model";

  let { row, disabled, submit, open }: {
    row: Summary; disabled: boolean; submit: (answer: Answer) => void;
    /** Shows the terminal. Absent where it is beside this already. */
    open?: () => void;
  } = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.conversations);
  const ask = $derived(row.ask);
  const question = $derived(ask?.kind === "question" && ask.questions?.length === 1 ? ask.questions[0] : undefined);
  const canAnswer = $derived(row.provider === "claude" && ask?.id && !ask.truncated);
  let answer = $state("");
  const approval = $derived(ask?.kind === "permission" || ask?.kind === "plan");
</script>

<section class="border-status-warning/40 bg-status-warning/10 mx-3 mb-2 grid max-h-[45%] min-h-0 shrink auto-rows-max content-start gap-2 overflow-y-auto overscroll-contain rounded-xl border px-3 py-2.5" data-testid="conversation-ask">
  <h3 class="text-status-warning flex items-center gap-1.5 text-xs font-medium">
    <CircleHelpIcon class="size-3.5 shrink-0" aria-hidden="true" />
    {fmt(approval ? i18n.t.chatComposer.approvalWait : i18n.t.chatComposer.questionWait, { ai: providers[row.provider] })}
  </h3>
  {#if ask?.tool}<code class="text-muted-foreground text-xs wrap-anywhere">{ask.tool}</code>{/if}
  <p dir="auto" class="text-sm font-medium select-text whitespace-pre-wrap wrap-anywhere">{question?.text || ask?.text || ""}</p>
  {#if canAnswer && ask?.id && (ask.kind === "permission" || ask.kind === "plan") && ask.text.trim()}
    {@const askId = ask.id}
    <div class="flex flex-wrap gap-2">
      <Button {disabled} variant="outline" class="tap-target" onclick={() => submit({ askId, decision: "deny" })}>{copy.deny}</Button>
      {#if ask.kind === "permission"}
        <Button {disabled} class="tap-target" onclick={() => submit({ askId, decision: "approve" })}>{copy.approve}</Button>
      {:else}
        {#if open}<Button variant="outline" class="tap-target" onclick={open}>{copy.terminal}</Button>{/if}
      {/if}
    </div>
  {:else if canAnswer && ask?.id && question && !question.multi && question.text.trim()}
    {@const askId = ask.id}
    {#each question.options as option, index}
      <Button {disabled} variant="outline" class="tap-target h-auto min-h-8 justify-start py-2 text-start whitespace-normal wrap-anywhere"
        onclick={() => submit({ askId, choice: index + 1 })}>
        <span>{option.label}{#if option.description}<span class="text-muted-foreground block font-normal">{option.description}</span>{/if}</span>
      </Button>
    {/each}
    <Textarea class="min-h-11" rows={2} bind:value={answer} aria-label={copy.answer} placeholder={copy.answer} {disabled} />
    {#if answer.trim() && !validPrompt(answer)}
      <p class="text-status-danger text-xs">{fmt(copy.invalid, { bytes: DISPATCH_TEXT_MAX })}</p>
    {/if}
    <Button disabled={disabled || !validPrompt(answer)} class="tap-target" onclick={() => submit({ askId, text: answer })}>{copy.answer}</Button>
  {:else}
    <p>{copy.terminalOnly}</p>
    {#if open}<Button variant="outline" class="tap-target" onclick={open}>{copy.terminal}</Button>{/if}
  {/if}
</section>
