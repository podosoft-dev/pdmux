<script lang="ts">
  import LabelIcon from "#lib/components/label-icon.svelte";
  import BellIcon from "@lucide/svelte/icons/bell";
  import { ApiError } from "@podosoft/podokit-api-client";
  import { page } from "$app/state";
  import { goto } from "$app/navigation";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Card from "#lib/components/ui/card/index.js";
  import { api } from "#lib/api.js";
  import { fmt, getI18n } from "#lib/i18n/index.js";

  // A notification action link (notifier module). Opening the link only shows
  // what it does: a preview fetch or a prefetch must never take the action, so
  // it runs when the signed-in person confirms.
  type ActionView = {
    title: string;
    label: string;
    style: "primary" | "danger" | null;
    state: "ready" | "used" | "expired";
    chosen: string | null;
    result: string | null;
  };
  type Failure = "invalid" | "expired" | "used" | "forbidden" | "unavailable" | "refused" | "failed";

  const i18n = getI18n();
  const t = $derived(i18n.t.notifyAction);
  const token = $derived(page.params.token ?? "");
  let view = $state<ActionView | null>(null);
  let failure = $state<Failure | null>(null);
  let busy = $state(false);
  // Whether the answer was given here, rather than by someone else or earlier.
  let answeredHere = $state(false);
  // What the app said when it refused the action (`refuseAction` on the API), in its own words.
  let refusal = $state<string | null>(null);

  function replyOf(error: ApiError): string | null {
    const details: unknown = error.details;
    if (typeof details !== "object" || details === null || !("reply" in details)) return null;
    return typeof details.reply === "string" && details.reply ? details.reply : null;
  }

  function failureOf(error: unknown): Failure {
    if (!(error instanceof ApiError)) return "failed";
    refusal = replyOf(error);
    if (refusal) return "refused";
    if (error.code === "ACTION_NOT_FOUND" || error.statusCode === 404 || error.code === "VALIDATION_ERROR") return "invalid";
    if (error.code === "ACTION_EXPIRED") return "expired";
    if (error.code === "ACTION_USED") return "used";
    if (error.code === "ACTION_FORBIDDEN") return "forbidden";
    if (error.code === "ACTION_UNAVAILABLE") return "unavailable";
    return "failed";
  }

  // The app's text (title, button labels) in the page's language, when it sent some.
  function actionPath(): string {
    return `/notify/actions/${encodeURIComponent(token)}?locale=${encodeURIComponent(i18n.locale)}`;
  }

  async function load(): Promise<void> {
    try {
      view = await api.get<ActionView>(actionPath());
      failure = null;
    } catch (error) {
      failure = failureOf(error);
    }
  }

  async function confirm(): Promise<void> {
    busy = true;
    try {
      view = await api.post<ActionView>(actionPath());
      failure = null;
      answeredHere = true;
    } catch (error) {
      failure = failureOf(error);
      // Someone else answered first: show what they chose.
      if (failure === "used") await load();
    } finally {
      busy = false;
    }
  }

  function message(): string {
    if (failure === "refused" && refusal) return refusal;
    if (failure && failure !== "used" && failure !== "failed" && failure !== "refused") return t[failure];
    if (!view) return failure === "failed" ? t.failed : t.loading;
    if (view.state === "expired") return t.expired;
    if (view.state === "used") {
      if (answeredHere && view.result) return fmt(t.done, { result: view.result });
      return view.chosen ? fmt(t.used, { label: view.chosen }) : t.usedUnknown;
    }
    if (failure === "failed") return t.failed;
    return fmt(t.prompt, { label: view.label });
  }

  $effect(() => {
    void token;
    void load();
  });
</script>

<div class="mx-auto flex min-h-[60vh] max-w-md items-center px-4" data-testid="notify-action">
  <Card.Root class="w-full">
    <Card.Header>
      {#if view}<Card.Description>{t.title}</Card.Description>{/if}
      <Card.Title class="flex items-center gap-2 break-words"><LabelIcon icon={BellIcon} size="section" /><span class="min-w-0">{view?.title ?? t.title}</span></Card.Title>
    </Card.Header>
    <Card.Content class="flex flex-col gap-4">
      <p class="text-sm" data-testid="notify-action-message" aria-live="polite">{message()}</p>
      <div class="flex flex-wrap justify-end gap-2">
        <Button variant="outline" onclick={() => goto("/")}>{t.home}</Button>
        {#if view?.state === "ready" && (!failure || failure === "failed")}
          <Button variant={view.style === "danger" ? "destructive" : "default"} disabled={busy} onclick={confirm}>
            {fmt(t.confirm, { label: view.label })}
          </Button>
        {/if}
      </div>
    </Card.Content>
  </Card.Root>
</div>
