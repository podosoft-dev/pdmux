<script lang="ts">
  /** The administrator's pages and the sign-in page, each as its route draws it, with nothing behind them: the test answers what they read. */
  import type { Component } from "svelte";
  import { Toaster } from "#lib/components/ui/sonner/index.js";
  import { site } from "#lib/site.svelte.js";
  import AgentAuth from "../../src/routes/(admin)/admin/agent-auth/+page.svelte";
  import Organizations from "../../src/routes/(admin)/admin/organizations/+page.svelte";
  import Settings from "../../src/routes/(admin)/admin/settings/+page.svelte";
  import Users from "../../src/routes/(admin)/admin/users/+page.svelte";
  import Login from "../../src/routes/(auth)/login/+page.svelte";
  import Signup from "../../src/routes/(auth)/signup/+page.svelte";

  const part = new URLSearchParams(location.search).get("part") ?? "settings";
  const PAGES = { settings: Settings, organizations: Organizations, "agent-auth": AgentAuth, users: Users, login: Login, signup: Signup } as unknown as Record<string, Component<{ data: unknown; params: object; form: null }>>;
  const Page = PAGES[part]!;
  const on = { magicLink: true, emailOtp: true, username: true, passkey: true, twoFactor: true, organization: true, emailVerification: true, signupApprovalRequired: true, auditLog: true, providers: ["google", "github"] };
  const server = { requireEmailVerification: true, requireSignupApproval: true, allowDelete: false, hibp: false, auditLog: true, sessionIdleTimeoutMinutes: 30 };
  const mail = new URLSearchParams(location.search).get("smtp");
  const smtp = mail
    ? { enabled: true, host: "smtp.example.com", port: 587, secure: mail === "tls", user: "ops", from: "ops@example.com", hasSecret: true }
    : { enabled: false, host: "", port: 587, secure: false, user: "", from: "", hasSecret: false };
  const social = { google: { id: "google", enabled: true, clientId: "client", redirectURI: "", hasSecret: true } };
  const data = { capabilities: on, require2fa: false, authConfig: { social, catalog: [{ id: "google", label: "Google" }, { id: "github", label: "GitHub" }], smtp, server } };
  site.init({ name: "pdmux" });
</script>

<main class="bg-background text-foreground min-h-dvh min-w-0 p-4" data-testid="part"><Page {data} params={{}} form={null} /></main>
<Toaster />
