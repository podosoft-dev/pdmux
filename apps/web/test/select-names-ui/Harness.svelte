<script lang="ts">
  import { onDestroy } from "svelte";
  import CommitDock from "../../src/lib/dashboard/components/commit-dock.svelte";
  import FilesDock from "../../src/lib/dashboard/components/files-dock.svelte";
  import { FilesDock as FilesState } from "../../src/lib/dashboard/files-dock.svelte";
  import { GitDock } from "../../src/lib/dashboard/git-dock.svelte";
  import * as Select from "../../src/lib/components/ui/select/index.js";
  import SelectName from "../../src/lib/components/select-name.svelte";
  import type { HostView, RepoRow } from "../../src/lib/dashboard/types";

  // `?name=long|korean|short|spaced|unbroken`, `?w=<panel px>`, `?dark`, `?panel=git|files`.
  const query = new URLSearchParams(location.search);
  const NAMES: Record<string, string> = {
    long: "build-machine-with-a-very-long-host-name-and-no-spaces-at-all-0123456789.example.internal",
    // Hangul written as escapes: the public repository carries no Korean prose, and this is a long name for measuring.
    korean: "\uc5f0\uad6c\uc2e4 \uc11c\ubc84\uc2e4 \ub450 \ubc88\uc9f8 \uc904 \uc67c\ucabd\uc5d0\uc11c \uc138 \ubc88\uc9f8 \ub799\uc5d0 \uc788\ub294 \uc544\uc8fc \uae34 \uc774\ub984\uc758 \uac1c\ubc1c\uc6a9 \ud638\uc2a4\ud2b8",
    short: "dev",
    spaced: "a long host name that has spaces in it and goes on for a while",
    // 60 characters with no space or hyphen: nothing to wrap at but inside the word.
    unbroken: "buildmachine0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKL",
  };
  const name = NAMES[query.get("name") ?? "short"] ?? "dev";
  const repoName = NAMES[query.get("repo") ?? query.get("name") ?? "short"] ?? "repo";
  const width = Number(query.get("w") ?? 420);
  if (query.has("dark")) document.documentElement.classList.add("dark");

  const hostId = "11111111-1111-4111-8111-111111111111";
  const hosts = [
    { id: hostId, label: name, capabilities: ["files", "files-transfer-v1"] },
    { id: "22222222-2222-4222-8222-222222222222", label: NAMES.long, capabilities: ["files"] },
  ] as HostView[];
  const git = new GitDock();
  git.hostId = hostId;
  git.repos = [
    { id: "r1", hostId, path: `/home/example/${repoName}`, name: repoName, headBranch: "main", headSha: "0123456789abcdef", detached: false, ahead: 0, behind: 0, dirtyCount: 0, dirtySubmodules: 0, truncated: false, limit: 200, pendingDetails: 0, hasWorkingDiff: false, lastSnapshotAt: new Date().toISOString(), error: null, remoteRefs: null, remoteCheckedAt: null, remoteError: null },
    { id: "r2", hostId, path: "/home/example/other", name: NAMES.korean, headBranch: "main", headSha: "0123456789abcdef", detached: false, ahead: 0, behind: 0, dirtyCount: 0, dirtySubmodules: 0, truncated: false, limit: 200, pendingDetails: 0, hasWorkingDiff: false, lastSnapshotAt: new Date().toISOString(), error: null, remoteRefs: null, remoteCheckedAt: null, remoteError: null },
  ] as RepoRow[];
  git.repoId = "r1";
  git.reposLoaded = true;
  const files = new FilesState();
  files.hostId = hostId;
  files.path = "";
  files.dir = { path: "", home: "/home/example", entries: [{ name: "notes.md", dir: false, symlink: false, size: 12, mode: 0o600, modified: 1 }], dropped: 0, truncated: false, error: null };
  onDestroy(() => files.transfers.dispose());
</script>
<main class="pdmux flex h-screen min-w-0 flex-col" style:width={`${width}px`} data-testid="harness">
  {#if (query.get("panel") ?? "git") === "git"}
    <CommitDock dock={git} {hosts} onScreen={false} onHostChange={() => {}} onRepoChange={() => {}} onToggleRefs={() => {}} onDetach={() => {}} />
  {:else if query.get("panel") === "form"}
    <!-- A form column as the settings dialogs draw it: a grid whose cells hold full-width selects. -->
    <div class="grid gap-3 p-3" data-testid="form">
      {#each ["tap-target w-full min-w-0", "min-w-0 max-w-full"] as cls (cls)}
        <Select.Root type="single" value="a">
          <Select.Trigger class={cls} title={name} data-testid={`form-${cls.startsWith("tap") ? "full" : "auto"}`}><SelectName text={name} /></Select.Trigger>
          <Select.Content class="max-w-[min(24rem,var(--bits-select-content-available-width))]">
            <Select.Item value="a"><SelectName text={name} wrap /></Select.Item>
            <Select.Item value="b"><SelectName text="second" wrap /></Select.Item>
          </Select.Content>
        </Select.Root>
      {/each}
    </div>
  {:else}
    <FilesDock {files} {hosts} onHostChange={() => {}} onOpenDir={() => {}} onNavigate={() => {}} />
  {/if}
</main>
