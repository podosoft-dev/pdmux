/**
 * Removes what `issue.get` saved to a host, through the same file service the file browser uses.
 *
 * ⚠ ONLY WHAT THE SAVE WROTE, ONE FILE AT A TIME, AND NEVER A FOLDER WITH SOMETHING IN IT. A person or an AI works in that
 * folder while the run goes on. What they added stays, and so does a file of the save whose size is no longer what was
 * written: somebody changed it.
 *
 * ⚠ A FILE IS KNOWN BY ITS NAME AND SIZE, NO MORE. A change that keeps the size is not seen, and neither is the same issue
 * saved again by a later run: whether one saved to this folder is for the caller to ask first (`saved-files.ts`).
 *
 * ⚠ THE AGENT'S ERROR IS A SENTENCE, NOT A CODE, so "it is already gone" is never read out of one. After an error the
 * folder above is listed, and only a listing that lacks the name says the thing is gone.
 *
 * ⚠ NOTHING HERE LOGS A PATH: the names are the tracker's.
 */
import type { IssueSaved } from "@pdmux/core";
import type { FsDir, FsRemoved } from "@pdmux/protocol";

/** What the removal needs of `AgentFilesService`: both throw when the host is off, away or cannot answer. */
export interface HostFileRemover {
  list(organizationId: string, hostId: string, path: string): Promise<FsDir>;
  remove(organizationId: string, hostId: string, path: string, recursive: boolean): Promise<FsRemoved>;
}

/** Whether nothing of the save is left to remove. `folderKept`: its folder stays, for something else is in it. */
export type SavedRemoval = { done: true; folderKept: boolean } | { done: false };

const LATER: SavedRemoval = { done: false };

const parentOf = (path: string): string => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const nameOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/** Whether the host answered and has nothing at `path`. One that did not answer has not said so: its listings are errors up to the home. */
export async function isGone(files: HostFileRemover, organizationId: string, hostId: string, path: string): Promise<boolean> {
  for (let at = path; at !== ""; at = parentOf(at)) {
    const above = await files.list(organizationId, hostId, parentOf(at));
    // The folder above cannot be read: it is gone itself, or it is not; the one above it says.
    if (above.error !== null) continue;
    return !above.truncated && !above.entries.some((entry) => entry.name === nameOf(at));
  }
  return false;
}

/**
 * Whether the folder, or one on the way to it, is a link now. A save writes through none, so what is behind one was moved
 * there since. A folder above that cannot be read, or whose listing is cut, does not say so.
 */
async function isBehindLink(files: HostFileRemover, organizationId: string, hostId: string, folder: string): Promise<boolean> {
  for (let at = folder; at !== ""; at = parentOf(at)) {
    const above = await files.list(organizationId, hostId, parentOf(at));
    if (above.error !== null) return false;
    if (above.entries.some((entry) => entry.name === nameOf(at) && entry.symlink)) return true;
  }
  return false;
}

export async function removeSavedFiles(files: HostFileRemover, organizationId: string, hostId: string, saved: IssueSaved): Promise<SavedRemoval> {
  const attached = saved.files.reduce((sum, file) => sum + (file.size ?? 0), 0);
  const written = [{ path: saved.issuePath, size: saved.bytes - attached }, ...saved.files.map(({ path, size }) => ({ path, size }))];
  let folderKept = false;
  try {
    // The attachments' folder first: the save's own is empty only once that one is gone.
    const folders = saved.files.length > 0 ? [`${saved.folder}/attachments`, saved.folder] : [saved.folder];
    if (await isBehindLink(files, organizationId, hostId, folders[0] ?? saved.folder)) return LATER;
    for (const folder of folders) {
      const listing = await files.list(organizationId, hostId, folder);
      if (listing.error !== null) {
        if (await isGone(files, organizationId, hostId, folder)) continue;
        return LATER;
      }
      const left = new Set(listing.entries.map((entry) => entry.name));
      for (const file of written.filter((each) => parentOf(each.path) === folder)) {
        const entry = listing.entries.find((each) => each.name === nameOf(file.path));
        if (!entry) {
          // A listing cut at its cap does not say the file is gone.
          if (listing.truncated) return LATER;
          continue;
        }
        if (entry.dir || entry.symlink || entry.size !== file.size) continue;
        const removed = await files.remove(organizationId, hostId, file.path, false);
        if (removed.error !== null && !(await isGone(files, organizationId, hostId, file.path))) return LATER;
        left.delete(entry.name);
      }
      if (left.size > 0) {
        folderKept = true;
        continue;
      }
      const removed = await files.remove(organizationId, hostId, folder, false);
      if (removed.error !== null && !(await isGone(files, organizationId, hostId, folder))) return LATER;
    }
  } catch {
    // Off, away, or too busy to ask: the caller tries again later.
    return LATER;
  }
  return { done: true, folderKept };
}

/**
 * The absolute path of a folder a save wrote, or null when the host does not say where its home is.
 *
 * ⚠ FOR A COMMAND'S WORKING FOLDER ONLY. Every file request stays relative to the home (`fsDirSchema.home`).
 */
export async function absoluteFolder(files: Pick<HostFileRemover, "list"> | undefined, organizationId: string, hostId: string, folder: string): Promise<string | null> {
  const listing = await files?.list(organizationId, hostId, folder).catch(() => null);
  return listing?.home ? `${listing.home.replace(/\/+$/, "")}/${folder}` : null;
}
