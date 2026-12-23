/**
 * Several repositories behind one GitHub connection, for the specs of `issue.find`'s `projects`.
 *
 * A refusal has the status, the body and the limit headers of the real one: 404 and 401 were read from api.github.com on 2026-12-23;
 * 403, 429 and 5xx are as documented (https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api).
 */
import { FakeGithub, type Answer, type FakeIssue, type IssueHarness, type Sent } from "./issue-flow.fixture";

const COUNTED = { "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "4990", "x-ratelimit-used": "10", "x-ratelimit-resource": "core" };
const said = (status: number, message: string, headers: Record<string, string> = COUNTED): Answer => ({ status, json: { message, documentation_url: "https://docs.github.com/rest", status: String(status) }, headers });

export const REFUSED = {
  gone: (): Answer => said(404, "Not Found"),
  hidden: (): Answer => said(403, "Resource not accessible by personal access token"),
  moved: (): Answer => ({ ...said(301, "Moved Permanently"), headers: { ...COUNTED, location: "https://api.github.com/repositories/1/issues" } }),
  broken: (): Answer => said(502, "Server Error"),
  credentials: (): Answer => said(401, "Bad credentials", {}),
  /** The primary limit: used up, and back within the hour. */
  spent: (now: number): Answer => said(403, "API rate limit exceeded for user ID 1.", { ...COUNTED, "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(now / 1_000) + 40) }),
  /** A secondary limit, which says how long to wait. */
  hurried: (): Answer => said(429, "You have exceeded a secondary rate limit. Please wait a few minutes before you try again.", { ...COUNTED, "retry-after": "30" }),
} as const;

export class Repositories {
  private readonly held = new Map<string, FakeGithub>();
  /** Answers in the place of a repository's own; null lets it answer. */
  readonly instead = new Map<string, (sent: Sent) => Answer | null>();

  constructor(private readonly h: IssueHarness) {
    h.github.answer = (sent) => {
      const [, name = "", rest = ""] = /^\/repos\/([^/]+\/[^/]+)(\/.*)$/.exec(sent.path) ?? [];
      const instead = this.instead.get(name)?.(sent);
      if (instead) return instead;
      const repository = this.held.get(name);
      if (!repository) return REFUSED.gone();
      const answer = repository.answer({ ...sent, path: `/repos/acme/app${rest}` });
      return { ...answer, json: JSON.parse(JSON.stringify(answer.json).replaceAll("acme/app", name)) as unknown };
    };
  }

  /** A repository with nothing in it yet. */
  of(name: string): FakeGithub {
    const made = this.held.get(name) ?? new FakeGithub(() => this.h.clock.now);
    this.held.set(name, made);
    return made;
  }

  add(name: string, number: number, extra: Partial<FakeIssue> = {}): FakeIssue {
    return this.of(name).add(number, this.h.clock.now - 86_400_000 + number * 60_000, extra);
  }

  /** The repository of every request since the last time this was asked, in order. */
  asked(): string[] {
    return this.h.github.sent.splice(0).map(({ path }) => /^\/repos\/([^/]+\/[^/]+)\//.exec(path)?.[1] ?? path);
  }
}
