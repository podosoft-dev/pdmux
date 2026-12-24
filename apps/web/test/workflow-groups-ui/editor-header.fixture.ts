/** A saved workflow whose draft raises a route warning, for the editor page's header. */
const at = (x: number) => ({ x, y: 0 });
const host = "8f1c2a1e-9b7d-4c3a-8e21-5d6f7a8b9c01";
const gone = [{ name: "gone", when: { exit: 0, match: "^G" } }];
const exec = { hostId: host, command: "true", outcomes: gone };
const line = (from: string, to: string) =>
  ({ id: `${from}-${to}`, from, to, when: "success" });
export const LONG = "Nightly release check of the build hosts";
export type Kind = { name?: string; problem?: boolean;
  issues?: boolean; team?: boolean };
export function editorData(kind: Kind = {}) {
  const nodes: object[] = [
    { id: "start", type: "trigger.manual", config: {}, position: at(0) },
    { id: "check", type: "host.exec", config: exec, position: at(320) },
    { id: "wait", type: "delay", config: { ms: 1000 }, position: at(640) },
  ];
  const edges = [line("start", "check"), line("check", "wait")];
  // Nothing leads to this one: one problem, beside the warning.
  if (kind.problem) nodes.push({ id: "lost", type: "delay",
    config: { ms: 1000 }, position: at(960) });
  // A step that reads an issue gives the editor its fourth tab.
  if (kind.issues) {
    nodes.push({ id: "read", type: "issue.get", position: at(1280),
      config: { connectionId: "c", issue: "1" } });
    edges.push(line("wait", "read"));
  }
  const name = kind.name ?? LONG;
  const share = { teamId: "t", level: "run",
    teamName: "Release operations team" };
  const sharing = kind.team ? { origin: "team", share } : undefined;
  const definition = { schema: "pdmux.workflow/v1", name,
    inputs: [], nodes, edges };
  return { user: { id: kind.team ? "member" : "o" }, canManage: false,
    hosts: [{ id: host, label: "build-host", tags: [] }],
    connections: [], programs: null,
    workflow: { id: "w", ownerId: "o", currentVersion: 1, name,
      enabled: !!kind.team, sharing, definition } };
}
