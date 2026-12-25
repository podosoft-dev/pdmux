<script lang="ts">
  import SignInFrame from "../../../(auth)/+layout.svelte";
  import SecretRequest from "#lib/secret-requests/secret-request.svelte";
  import type { PageData } from "./$types";

  let { data }: { data: PageData } = $props();
</script>

<!-- Keyed: what was typed for one request must not be in the field of the next. -->
<SignInFrame>
  {#key data.requestId}
    <SecretRequest requestId={data.requestId} initial={data.outcome} />
  {/key}
</SignInFrame>
