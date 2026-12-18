/** What one readiness run started, to be taken down when it ends. */
export interface ReadinessLeftovers {
  execute: (command: string, args: string[]) => Promise<unknown>;
  container: string;
  /** Absent when the run used SQLite. */
  postgresContainer?: string;
  disposeContexts: () => Promise<unknown>;
  stopStack: () => Promise<unknown>;
  removeFiles: () => Promise<unknown>;
}

/**
 * Take everything down, also when one step fails: a server that does not stop must not leave its
 * database container behind. The first failure is thrown after the last step.
 *
 * ⚠ THE POSTGRES IMAGE DECLARES ITS DATA FOLDER A VOLUME. `--volumes` removes that unnamed volume
 * with its container; without it every run leaves one behind. Named volumes stay.
 */
export async function cleanUpReadiness(run: ReadinessLeftovers): Promise<void> {
  const { execute, container, postgresContainer } = run;
  // A run that failed early never made the container, so a refused removal is not a failure.
  const steps: (() => Promise<unknown>)[] = [
    () => execute("docker", ["rm", "--force", "--volumes", container]).catch(() => undefined),
    run.disposeContexts,
    run.stopStack,
  ];
  if (postgresContainer) {
    steps.push(() => execute("docker", ["rm", "--force", "--volumes", postgresContainer]).catch(() => undefined));
  }
  steps.push(run.removeFiles);

  const failures: unknown[] = [];
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw failures[0];
}
