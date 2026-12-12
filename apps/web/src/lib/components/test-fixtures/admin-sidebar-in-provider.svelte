<script lang="ts">
  // Renders the admin sidebar inside the provider it needs, for unit tests.
  import * as Sidebar from "#lib/components/ui/sidebar/index.js";
  import AdminSidebar from "../admin-sidebar.svelte";
  import type { SessionUser } from "../../../app.d.ts";

  let { user, backLink }: { user: SessionUser; backLink?: boolean } = $props();
</script>

<Sidebar.Provider>
  <AdminSidebar {user} {backLink} />
</Sidebar.Provider>
