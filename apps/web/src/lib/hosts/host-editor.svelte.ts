import type { CreatedHostEnrollment } from "#lib/dashboard/types.js";
import { getContext, setContext } from "svelte";

/**
 * Which host the edit panel is showing, and at which step. One panel for the whole shell
 * (contract §6 rule 4): the hosts page's Add and row menu, the host page's Edit and install
 * command, and the terminal list's host menu all open the same panel through this.
 */
export type HostEditorMode =
  | { kind: "add" }
  | { kind: "edit"; hostId: string }
  /** The install command for an existing host (it mints a fresh code). */
  | { kind: "install"; hostId: string };

export class HostEditor {
  mode = $state<HostEditorMode | null>(null);
  /**
   * The last code handed over per host, for the life of the page. Minting REPLACES a host's
   * code, so the install step must not mint again each time the panel reopens — that would kill
   * a code already pasted into an ssh session. Regenerate is the only way to a second one.
   */
  readonly codes = new Map<string, CreatedHostEnrollment>();

  add(): void {
    this.mode = { kind: "add" };
  }
  edit(hostId: string): void {
    this.mode = { kind: "edit", hostId };
  }
  install(hostId: string): void {
    this.mode = { kind: "install", hostId };
  }
  close(): void {
    this.mode = null;
  }
}

const KEY = Symbol("host-editor");

export function provideHostEditor(): HostEditor {
  const editor = new HostEditor();
  setContext(KEY, editor);
  return editor;
}

export function useHostEditor(): HostEditor | undefined {
  return getContext<HostEditor | undefined>(KEY);
}
