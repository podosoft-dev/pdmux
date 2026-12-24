<script lang="ts">
  import { DISPATCH_TEXT_MAX } from "@pdmux/core";
  import { fmt, getI18n } from "#lib/i18n/index.js";
  import { Button } from "#lib/components/ui/button/index.js";
  import { Textarea } from "#lib/components/ui/textarea/index.js";
  import { validPrompt, type Answer, type Summary } from "./model";

  let { row, disabled, submit, open }: {
    row: Summary; disabled: boolean; submit: (answer: Answer) => void; open: () => void;
  } = $props();
  const i18n = getI18n();
  const copy = $derived(i18n.t.conversations);
  const ask = $derived(row.ask);
  const question = $derived(ask?.kind === "question" && ask.questions?.length === 1 ? ask.questions[0] : undefined);
  const canAnswer = $derived(row.provider === "claude" && ask?.id && !ask.truncated);
  let answer = $state("");
</script>

<section class="grid max-h-[55%] shrink-0 gap-2 overflow-y-auto border-t px-3 py-2" data-testid="conversation-ask">
  <h3 class="font-medium">{ask?.kind === "permission" || ask?.kind === "plan" ? copy.approval : copy.question}</h3>
  {#if ask?.tool}<code class="wrap-anywhere">{ask.tool}</code>{/if}
  <p dir="auto" class="select-text whitespace-pre-wrap wrap-anywhere">{question?.text || ask?.text || ""}</p>
  {#if canAnswer && ask?.id && (ask.kind === "permission" || ask.kind === "plan") && ask.text.trim()}
    {@const askId = ask.id}
    <div class="flex flex-wrap gap-2">
      <Button {disabled} variant="outline" class="tap-target" onclick={() => submit({ askId, decision: "deny" })}>{copy.deny}</Button>
      {#if ask.kind === "permission"}
        <Button {disabled} class="tap-target" onclick={() => submit({ askId, decision: "approve" })}>{copy.approve}</Button>
      {:else}
        <Button variant="outline" class="tap-target" onclick={open}>{copy.terminal}</Button>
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
    <Button variant="outline" class="tap-target" onclick={open}>{copy.terminal}</Button>
  {/if}
</section>
