import type { IssueQuery, IssueStageSnapshot, IssueTrackerClient, ListedIssue, PassOver } from "../issue-trackers";
import type { CommentedIssues } from "./issue-commented";
import { accountId, IssueMoves } from "./issue-moves";

/** Narrow on the tracker first, then re-read the issue: a search index can still show yesterday's stage. */
export class StageSearch {
  private readonly snapshots = new Map<string, IssueStageSnapshot>();
  private readonly visited = new Set<string>();
  private me?: Promise<string>;

  constructor(private readonly moves: IssueMoves, private readonly assigned: string | null, private readonly peek: boolean, private readonly limit: number) {}

  private async skip(issue: ListedIssue, query: IssueQuery): Promise<boolean> {
    if (this.visited.has(issue.key)) return true;
    this.visited.add(issue.key);
    if (!this.peek && await this.moves.held(issue.key)) return true;
    if (!this.moves.stages.length && !this.assigned) return false;
    const at = await this.moves.read(issue.key);
    if (query.stages && !query.stages.some((stage) => stage.id === at.stage)) return true;
    if (this.assigned) {
      const wanted = this.assigned === "@me" ? await (this.me ??= accountId(this.moves.client)) : this.assigned === "@none" ? null : this.assigned;
      if (at.assigneeId !== wanted) return true;
    }
    this.snapshots.set(issue.key, at);
    return false;
  }

  wrap(): IssueTrackerClient {
    const client = this.moves.client;
    const candidates: IssueTrackerClient["candidates"] = (query, options) => client.candidates(query, {
      ...options,
      passOver: async (issue): Promise<PassOver> => (await options.passOver(issue)) || this.skip(issue, query),
    });
    return {
      ...client, candidates,
      find: async (query, bounded) => {
        const search = candidates(query, { limit: this.limit, passOver: () => false });
        for await (const issue of search.issues) return issue;
        if (search.bounded()) bounded?.(search.filtered());
        return null;
      },
    };
  }

  async count(query: IssueQuery, commented: Pick<CommentedIssues, "passOver" | "stopped"> | null, limit: number) {
    const search = this.wrap().candidates(query, { limit, passOver: (issue) => commented?.passOver(issue) ?? false });
    const keys: string[] = [];
    let more = false;
    for await (const issue of search.issues) {
      if (keys.length === limit) {
        more = true;
        break;
      }
      keys.push(issue.key);
    }
    const claimedCount = await this.moves.claimedCount(keys);
    return { found: keys.length > 0, count: keys.length, claimedCount, countMore: more || search.bounded() || !!commented?.stopped };
  }

  async show(output: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (typeof output.key !== "string" || !this.moves.stages.length) return output;
    const at = this.snapshots.get(output.key) ?? await this.moves.read(output.key);
    if (!this.peek) await this.moves.observe(output.key, at);
    return { ...output, stage: at.stage, assigneeId: at.assigneeId };
  }
}
