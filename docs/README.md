# Documentation

These documents record **why pdmux is built the way it is** rather than what was built. Most of the
reasoning came out of failures while actually operating the thing, and those incidents are kept next
to the rules they produced — so a future reader can weigh a rule instead of guessing at its intent.

| Document | What it covers |
|---|---|
| [`install/README.md`](install/README.md) | platform downloads, native builds, first launch, updates, and uninstalling |
| [`ARCHITECTURE.md`](ARCHITECTURE.md) | why push rather than pull, why the terminal is same-origin, read-only git, the component split, verifying by geometry |
| [`CONTRACTS.md`](CONTRACTS.md) | the agent↔server protocol (additions only), enrollment and remote-update frames |
| [`MCP.md`](MCP.md) | the two credentials an AI CLI can hold, what each reaches, and which guarantees changed shape when fleet-wide access arrived |
| [`OPERATIONS.md`](OPERATIONS.md) | deployment shape, agent onboarding, retention, backups, states you see often |
| [`AUTOMATION.md`](AUTOMATION.md) | automated input into sessions: the switches, the agent's compare-then-write, leases, the dispatch queue and its slots |
| [`CLAIMS.md`](CLAIMS.md) | work claims: a session saying what it works on, how overlaps are found and shown, why a claim is a signal and not a lock |
| [`SESSION-NOTES.md`](SESSION-NOTES.md) | session notes: short text left for a session, how a session learns they wait, why a note is information and never an instruction |
| [`WORKFLOWS.md`](WORKFLOWS.md) | workflows: the `pdmux.workflow/v1` definition, node types, how a run executes and resumes, why an unconfirmed step pauses, webhooks |
| [`VM-PROVIDERS.md`](VM-PROVIDERS.md) | a VM provider (Proxmox VE): token privileges, linking, power changes every pane agrees on, creating from a template that enrolls itself, deleting |
| [`AGENT_GO.md`](AGENT_GO.md) | the Go agent's layout, generated versus hand-written, the `go generate` procedure |
| [`USAGE-COLLECTION.md`](USAGE-COLLECTION.md) | ⚠ coding-CLI usage — **the one collector that leans on somebody else's format**. Why the CLI is not executed, and how to find the format again when it moves |
| [`VERSIONING.md`](VERSIONING.md) | the two SemVer lines, `PROTOCOL_VERSION`, the CI checks that keep the manifest honest |
| [`COMPONENTS.md`](COMPONENTS.md) | the `@pdmux/ui` props/events contract and the style boundary (shadcn ↔ the package stylesheet) |
| [`IME_INPUT.md`](IME_INPUT.md) | the input path for composed characters (Korean, Japanese, Chinese) and **its limits** |
| [`DESKTOP.md`](DESKTOP.md) | the embedded SQLite/local-provider profile, desktop lifecycle, backups, remote mode, and platform packaging |
| [`NOTIFICATIONS.md`](NOTIFICATIONS.md) | personal notifications: the kinds, the feed every client reads, the presenter per platform, per-device settings, and the plan for phones |
| [`FILE-TRANSFERS.md`](FILE-TRANSFERS.md) | folder uploads, ZIP64 downloads, progress, resume, conflicts, and private spool deployment |
| [`READINESS.md`](READINESS.md) | isolated production-runtime, browser, real-agent, and optional Cloudflare verification |
| [`CI.md`](CI.md) | what each GitHub Actions workflow proves, measured durations, and the rules that keep the release fast |

Every test title carries a `[TC-AREA-NNN]` tag, and those identifiers appear throughout these
documents. They point into a requirements matrix that is maintained alongside this repository rather
than inside it; the tag in the test is what makes a claim here checkable against code.
