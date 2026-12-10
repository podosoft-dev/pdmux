<script lang="ts">
  import LabelIcon from "#lib/components/label-icon.svelte";
  import HourglassIcon from "@lucide/svelte/icons/hourglass";
  import { goto } from "$app/navigation";
  import { Button } from "#lib/components/ui/button/index.js";
  import * as Card from "#lib/components/ui/card/index.js";
  import { getI18n } from "#lib/i18n/index.js";

  const i18n = getI18n();
</script>

<Card.Root>
  <Card.Header>
    <Card.Title role="heading" aria-level={1} class="flex items-center gap-2"><LabelIcon icon={HourglassIcon} size="section" />{i18n.t.auth.approvalPendingTitle}</Card.Title>
    <Card.Description>{i18n.t.auth.approvalPendingDesc}</Card.Description>
  </Card.Header>
  <Card.Footer>
    <Button class="w-full" onclick={() => goto("/login")}>{i18n.t.auth.backToSignIn}</Button>
  </Card.Footer>
</Card.Root>
