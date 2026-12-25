<script lang="ts">
  /** The route's own page, over what the route's load would have read from the API the spec answers for. */
  import { readSecretRequest } from "../../src/lib/secret-requests/request";
  import Page from "../../src/routes/(app)/secret-requests/[id]/+page.svelte";
  import { ID } from "./answers";

  const read = async () => ({ requestId: ID, outcome: await readSecretRequest(fetch, ID) }) as never;
</script>

<div class="bg-background text-foreground min-h-dvh">
  {#await read() then data}
    <Page {data} params={{ id: ID }} form={null} />
  {/await}
</div>
