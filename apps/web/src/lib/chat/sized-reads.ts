import { ApiError } from "@podosoft/podokit-api-client";

/**
 * Asks for a page of some size, and for one of the server's own where the server knows no sizes: one up to
 * 0.34.1 refuses a parameter it does not know. Each thread finds out for itself, so a server that was updated since is asked
 * for small pages again.
 */
export class SizedReads {
  private refused = false;

  async read<T>(ask: (limit?: number) => Promise<T>, limit: number | undefined): Promise<T> {
    if (this.refused || limit === undefined) return ask();
    try {
      return await ask(limit);
    } catch (cause) {
      if (!(cause instanceof ApiError && cause.code === "VALIDATION_ERROR")) throw cause;
      const page = await ask();
      // Only now: where that is refused too, it was not for the size.
      this.refused = true;
      return page;
    }
  }
}
