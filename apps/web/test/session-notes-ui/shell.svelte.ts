import { NotePanel } from "../../src/lib/notes/note-panel.svelte";
import { NoteCounts } from "../../src/lib/notes/notes-counts.svelte";

/** The shell the notes' screens read, with no server behind it: its real counts and panel, and a change only when the test announces one. */
const listeners = new Set<() => void>();
const notes = new NoteCounts();
const layout = $state({ sidebarOpen: true, slots: [] });
/** What the panel's host reports: the sessions of the fixture that run on it. */
let hosts = $state.raw(reports(["$3", "$5"]));
function reports(tmuxIds: string[]): { id: string; sessions: { backend: "tmux"; tmuxId: string }[] }[] {
  return [{ id: "11111111-1111-4111-8111-111111111111", sessions: tmuxIds.map((tmuxId) => ({ backend: "tmux", tmuxId })) }];
}
const shell = {
  feed: {
    // Ten minutes after the newest note of the fixture, on one clock whatever the machine's says.
    now: Date.parse("2026-12-18T02:10:00Z"),
    get hosts() {
      return hosts;
    },
    onNotesChanged(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  },
  layout,
  notes,
  notePanel: new NotePanel(),
  toggleList(): void {
    layout.sidebarOpen = !layout.sidebarOpen;
  },
};
notes.listen(shell.feed);
void notes.refresh();
export const useShellState = (): typeof shell => shell;
addEventListener("notes-changed", () => listeners.forEach((listener) => listener()));
addEventListener("host-reported", (event) => (hosts = reports((event as CustomEvent<string[]>).detail)));
