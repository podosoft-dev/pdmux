import { claimRepoKey, SEEN_OVERLAP_LIMITS, seenFreshnessSec, seenOverlaps, seenRepoOrigin, type SeenCheckout, type SeenOverlap } from "@pdmux/core";
import type { WorkingDiff } from "@pdmux/protocol";
import { In, IsNull, MoreThan, MoreThanOrEqual, Not, type Repository } from "typeorm";
import type { Host } from "../hosts/host.entity";
import type { Repo } from "../git/repo.entity";

/** One side of a seen overlap: the host by its label, the checkout by its folder name. */
export interface SeenSideView {
  hostId: string;
  host: string;
  name: string;
  branch: string | null;
}

/**
 * Two checkouts of one repository on two hosts with the same file changed (docs/CLAIMS.md §9).
 * `repo` (the address) and `files` are Git content: null for a read key, like a working diff.
 */
export interface SeenOverlapView {
  repo: string | null;
  a: SeenSideView;
  b: SeenSideView;
  sameBranch: boolean;
  files: string[] | null;
  count: number;
  countAtLeast: boolean;
}

export interface SeenOverlapsView {
  overlaps: SeenOverlapView[];
  /** More pairs than were answered: the list is "at least". */
  more: boolean;
  /** How old a host's report may be and still count. */
  freshSec: number;
}

export interface SeenOverlapsDeps {
  repos: Repository<Repo>;
  hosts: Repository<Host>;
  workingDiff: (hostId: string, repoId: string) => Promise<WorkingDiff | null>;
  gitIntervalSec: (organizationId: string) => Promise<number>;
  now?: () => number;
}

/** Working diffs read for one answer. A repository on more hosts than this answers "at least". */
export const SEEN_CHECKOUTS_READ = 40;
/** Rows looked at for one organization. */
const SEEN_ROWS_READ = 2000;

function changedPaths(diff: WorkingDiff | null): { files: string[]; complete: boolean } {
  if (!diff) return { files: [], complete: false };
  const files = new Set<string>();
  for (const file of [...diff.staged, ...diff.unstaged, ...diff.untracked]) {
    files.add(file.path);
    if (file.oldPath) files.add(file.oldPath);
  }
  return { files: [...files], complete: diff.dropped === 0 };
}

/**
 * What pdmux SEES next to what claims SAY: computed from the stored reports when asked, never stored,
 * and nothing is refused because of it. Organization-scoped like every repository read.
 */
export class SeenOverlapsService {
  constructor(private readonly deps: SeenOverlapsDeps) {}

  async list(organizationId: string, reader: { gitContent: boolean }): Promise<SeenOverlapsView> {
    const freshSec = seenFreshnessSec(await this.deps.gitIntervalSec(organizationId));
    const hosts = await this.deps.hosts.find({ where: { organizationId }, select: { id: true, label: true } });
    if (hosts.length < 2) return { overlaps: [], more: false, freshSec };
    const labels = new Map(hosts.map((host) => [host.id, host.label]));
    const cutoff = new Date((this.deps.now?.() ?? Date.now()) - freshSec * 1000);
    const rows = await this.deps.repos.find({
      where: { hostId: In([...labels.keys()]), origin: Not(IsNull()), dirtyCount: MoreThan(0), missingSince: IsNull(), lastSnapshotAt: MoreThanOrEqual(cutoff) },
      select: { id: true, hostId: true, name: true, headBranch: true, origin: true },
      order: { id: "ASC" },
      take: SEEN_ROWS_READ,
    });
    const byRepo = new Map<string, Repo[]>();
    for (const row of rows) {
      const origin = seenRepoOrigin(row.origin);
      if (!origin) continue;
      byRepo.set(claimRepoKey(origin), [...(byRepo.get(claimRepoKey(origin)) ?? []), { ...row, origin }]);
    }
    const candidates = [...byRepo.keys()].sort()
      .map((key) => byRepo.get(key)!)
      .filter((group) => new Set(group.map((row) => row.hostId)).size > 1)
      .flat();
    let cut = rows.length === SEEN_ROWS_READ || candidates.length > SEEN_CHECKOUTS_READ;
    const checkouts: SeenCheckout[] = await Promise.all(candidates.slice(0, SEEN_CHECKOUTS_READ).map(async (row) => {
      const { files, complete } = changedPaths(await this.deps.workingDiff(row.hostId, row.id).catch(() => null));
      return { repoId: row.id, hostId: row.hostId, name: row.name, branch: row.headBranch, origin: row.origin!, files, filesComplete: complete };
    }));
    const result = seenOverlaps(checkouts, SEEN_OVERLAP_LIMITS);
    cut ||= result.more;
    const view = (side: SeenOverlap["a"]): SeenSideView => ({ hostId: side.hostId, host: labels.get(side.hostId) ?? "", name: side.name, branch: side.branch });
    return {
      overlaps: result.overlaps.map((overlap) => ({
        repo: reader.gitContent ? overlap.repo : null,
        a: view(overlap.a),
        b: view(overlap.b),
        sameBranch: overlap.sameBranch,
        files: reader.gitContent ? overlap.files : null,
        count: overlap.count,
        countAtLeast: overlap.countAtLeast,
      })),
      more: cut,
      freshSec,
    };
  }
}
