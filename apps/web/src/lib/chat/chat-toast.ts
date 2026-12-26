import { toast } from "svelte-sonner";
import type { HostView } from "#lib/dashboard/types.js";
import type { Messages } from "#lib/i18n/messages.js";
import { previewText, type Preview } from "./notice-model";
import { aiNameOf, previewHeading } from "./notice-words";

/** The notice of a message no pane can show. One per session: the next takes its place. */
export function chatToast(key: string, preview: Preview, open: () => void, hosts: readonly HostView[], copy: Messages["chatNotice"]): void {
  const { from, about } = previewHeading(preview, aiNameOf(hosts, preview.row, copy), copy);
  toast(`${from} · ${about || preview.row.name}`, {
    id: `chat:${key}`,
    description: previewText(preview),
    action: { label: copy.open, onClick: open },
  });
}
