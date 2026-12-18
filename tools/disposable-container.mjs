// Removes the containers a check started, together with the data they leave on disk.
//
// ⚠ THE POSTGRES AND REDIS IMAGES DECLARE THEIR DATA FOLDER A VOLUME, and `rm --force` alone leaves
// that unnamed volume behind (50 to 80 MB for a database), where no label finds it. `--volumes`
// removes it with the container. It removes unnamed volumes only: a named one stays.

/** Docker names an unnamed volume with 64 hexadecimal digits. */
const UNNAMED = /^[0-9a-f]{64}$/;

/**
 * Remove the container with exactly this name and label, and its unnamed volumes. No such container
 * is not an error. `docker` runs one docker command and returns what it printed.
 * @param {(args: string[]) => string} docker
 * @returns {string[]} the unnamed volumes that are still there, which should be none
 */
export function removeContainer(docker, name, label) {
  const id = docker(["ps", "--all", "--quiet", "--filter", `name=^/${name}$`, "--filter", `label=${label}`]);
  if (!id) return [];
  const volumes = docker(["inspect", id, "--format", '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{end}}{{end}}'])
    .split(" ").filter((volume) => UNNAMED.test(volume));
  docker(["rm", "--force", "--volumes", id]);
  return volumes.filter((volume) => {
    try {
      docker(["volume", "inspect", volume]);
      return true;
    } catch {
      return false;
    }
  });
}

/**
 * The end of a check, passed or failed: remove every container it started, even when removing one
 * fails, and fail the check when a volume is left. A check that already failed keeps its exit code.
 * @param {(args: string[]) => string} docker
 * @param {string[]} names
 */
export function removeContainersOfCheck(docker, names, label) {
  const left = [];
  const failures = [];
  for (const name of names) {
    try {
      left.push(...removeContainer(docker, name, label));
    } catch (error) {
      failures.push(error);
    }
  }
  if (left.length > 0) {
    console.error(`The check left unnamed volumes behind: ${left.join(", ")}`);
    process.exitCode = process.exitCode || 1;
  }
  if (failures.length > 0) throw failures[0];
}
