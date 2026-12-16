<script lang="ts">
  /** A notify step's detail over the output the address asks for: a short body, a long one with one unbroken line, or one that was cut. */
  import RunStepDetail from "../../src/lib/workflows/components/run-step-detail.svelte";
  import * as Tooltip from "../../src/lib/components/ui/tooltip/index.js";
  const query = new URLSearchParams(location.search);
  const LONG = Array.from({ length: 60 }, (_, line) => `line ${line} of the body, which says what happened in plain words`).join("\n");
  const BODIES: Record<string, string> = {
    short: "All fine",
    long: `${LONG}\n${"https://example.test/".repeat(12)}${"x".repeat(200)}`,
    markup: '<b>bold</b> **star** [a](https://evil.example) <img src=x onerror="alert(1)">',
  };
  const message = BODIES[query.get("body") ?? "short"] ?? BODIES.short;
  const step = {
    id: "s-tell", nodeId: "tell", nodeType: "notify", status: "succeeded", attempt: 1, branch: null, code: null, message: null,
    output: { title: "Release check", message, ...(query.has("cut") ? { truncated: true } : {}) },
    hostId: null, waitingFor: null, deadlineAt: null, decision: null, started: true, createdAt: "2026-12-16T01:00:00.000Z",
    startedAt: "2026-12-16T01:00:00.000Z", finishedAt: "2026-12-16T01:00:01.000Z",
  };
</script>
<main class="bg-background text-foreground min-w-0 p-3" data-testid="part">
  <Tooltip.Provider><RunStepDetail {step} node={null} session={null} now={Date.parse("2026-12-16T01:10:00Z")} /></Tooltip.Provider>
</main>
