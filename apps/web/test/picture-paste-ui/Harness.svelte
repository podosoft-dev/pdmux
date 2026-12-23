<script lang="ts">
  /**
   * The terminals page's grid over a fake relay, with the app's own sender, words and pane menu. A phone has one
   * terminal, its key row and the menu in a header (`phone`); a desktop has two panes side by side on the slab.
   */
  import { Portal } from "bits-ui";
  import "@pdmux/ui/styles.css";
  import "@xterm/xterm/css/xterm.css";
  import { defaultLayout, type GridHost, type TerminalLayout } from "@pdmux/core";
  import { TerminalGrid, terminalPalette, type TerminalAdapter, type TerminalPaneActionContext } from "@pdmux/ui";
  import { terminalApi } from "../../src/lib/dashboard/api";
  import TerminalPaneActions from "../../src/lib/dashboard/components/terminal-pane-actions.svelte";
  import { NoteCounts } from "../../src/lib/notes/notes-counts.svelte";
  import { NotePanel } from "../../src/lib/notes/note-panel.svelte";
  import { pictureSender } from "../../src/lib/dashboard/session-picture";
  import { uiTranslate } from "../../src/lib/dashboard/ui-i18n";
  import { getI18n } from "../../src/lib/i18n";
  import * as Tooltip from "../../src/lib/components/ui/tooltip/index.js";

  const query = new URLSearchParams(location.search);
  const phone = query.has("phone");
  const i18n = getI18n();
  const t = $derived(uiTranslate(i18n.t));
  const sendPicture = pictureSender(terminalApi.picture, () => i18n.t.dash.terminal.picture);

  const IDS = { one: "11111111-1111-4111-8111-111111111111", two: "22222222-2222-4222-8222-222222222222" } as const;
  type Name = keyof typeof IDS;
  const slotOf = (session: Name) => ({ id: session, hostId: "h1", kind: "attach" as const, backend: "native" as const, session, sessionId: IDS[session] });

  const wire: string[] = [];
  const sizes: string[] = [];
  const adapter: TerminalAdapter = {
    open: ({ session }) => ({
      send: (data) => void wire.push(`${session}:${data}`),
      canSend: () => true,
      resize: (cols, rows) => void sizes.push(`${session}:${cols}x${rows}`),
      onData: (listener) => {
        listener(`\u001b[?2004h${Array.from({ length: 40 }, (_, at) => `line ${at + 1} of earlier output`).join("\r\n")}\r\n\r\n> `);
        return () => undefined;
      },
      onExit: () => () => undefined,
      close: () => undefined,
    }),
  };

  let program = $state(query.get("program"));
  let readOnly = $state(query.has("view"));
  let layout = $state<TerminalLayout>({
    ...defaultLayout(),
    mode: phone ? "tab" : "split2",
    sidebarOpen: false,
    dockOpen: false,
    focusId: "one",
    slots: [slotOf("one"), slotOf("two")],
  } as TerminalLayout);
  const CLIS = ["claude", "codex", "opencode", "gemini"];
  const activity = $derived(program === null ? { state: "shell" } : CLIS.includes(program) ? { state: "idle", profile: program } : { state: "program", program });
  const hosts = $derived<GridHost[]>([
    { id: "h1", name: "alpha", online: true, sessions: (["one", "two"] as const).map((name) => ({ name, backend: "native", sessionId: IDS[name], activity })) } as unknown as GridHost,
  ]);
  const palette = terminalPalette(query.has("dark") ? "dark" : "light");
  Object.assign(window, {
    harness: {
      wire,
      sizes,
      run: (next: string | null) => (program = next),
      view: (next: boolean) => (readOnly = next),
      // Another terminal on the screen: a phone turns to it, a desktop gives it the whole grid.
      show: (name: Name) => (layout = { ...layout, focusId: name, ...(phone ? { page: name === "one" ? 0 : 1 } : { zoomId: name === "one" ? null : name }) }),
    },
  });
  const noteSource = { notes: new NoteCounts(), notePanel: new NotePanel() };
</script>

{#snippet actions(context: TerminalPaneActionContext)}
  {#if !phone}<TerminalPaneActions {noteSource} actions={context} slim />{/if}
{/snippet}
{#snippet header(context: TerminalPaneActionContext)}
  {#if context.slot.id === layout.focusId}<Portal to="#phone-actions"><TerminalPaneActions {noteSource} actions={context} compact slim /></Portal>{/if}
{/snippet}

<Tooltip.Provider>
  <!-- As in the app: a phone's header lends its place to the pane's buttons, and the pane draws no head of its own. -->
  {#if phone}<header class="bg-background text-foreground flex h-12 items-center justify-end px-2" id="phone-actions"></header>{/if}
  <main class="bg-background text-foreground grid min-w-0 {phone ? 'h-[calc(100dvh-3rem)] [&_.pdmux-pane-head]:hidden' : 'h-dvh p-2'}" data-testid="part">
    <TerminalGrid
      {layout}
      {hosts}
      {adapter}
      {t}
      slab={phone ? false : { background: palette.background ?? "#2b2b2b", foreground: palette.foreground ?? "#d2d2d2", dark: query.has("dark") }}
      keyBar={phone}
      paneClickAction="focus"
      paneActions={phone ? header : actions}
      onFocus={(id) => (layout = { ...layout, focusId: id })}
      readOnlyFor={() => readOnly}
      onPicture={sendPicture}
    />
  </main>
</Tooltip.Provider>
