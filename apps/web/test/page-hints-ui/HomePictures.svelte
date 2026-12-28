<script lang="ts">
  /** The three parts of the home page that draw a host's or a session's picture, each as the app mounts it. */
  import HomeHosts from "../../src/lib/dashboard/overview/home-hosts.svelte";
  import HomeNeeds from "../../src/lib/dashboard/overview/home-needs.svelte";
  import HomeSessions from "../../src/lib/dashboard/overview/home-sessions.svelte";
  import type { ShellHostRow } from "../../src/lib/dashboard/host-rows.svelte";
  import { host, NOW } from "./shell";

  const rows = [{ view: host, host: { id: host.id, name: host.label }, agents: [] }] as unknown as ShellHostRow[];
  const session = (name: string): never => ({ key: name, hostId: host.id, hostName: host.label, name, icon: "claude", slot: {}, activity: null, run: null }) as never;
  const none = (): void => undefined;
</script>

<div class="flex flex-col gap-4 p-4">
  <HomeNeeds items={[{ kind: "session", key: "s", session: session("fix-42-coupon"), age: null }]} variant="card" now={NOW} onOpenSession={none} onAnswered={async () => undefined} />
  <HomeSessions groups={{ working: [session("checkout-api")], done: [], idle: [] }} variant="card" onOpenSession={none} onOpenTerminals={none} />
  <HomeHosts {rows} issues={[]} now={NOW} variant="card" />
</div>
