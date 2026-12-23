import { mkdir, symlink } from "node:fs/promises";
import { join } from "node:path";

/**
 * A PATH below `home` with a shell and `cat`, and nothing else. ⚠ NEVER THE MACHINE'S OWN: a CLI that is installed there
 * comes before the one a spec made, and the spec would sign the real one in and out.
 */
export async function barePath(home: string): Promise<string> {
  const path = join(home, "system");
  await mkdir(path);
  for (const tool of ["sh", "cat"]) await symlink(join("/bin", tool), join(path, tool));
  return path;
}
