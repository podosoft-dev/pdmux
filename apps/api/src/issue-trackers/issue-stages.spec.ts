import { describe, expect, it } from "bun:test";
import type { IssueStage } from "@pdmux/core";
import type { ResolvedConnection } from "../http-connections/http-connections.service";
import type { EgressRequest, EgressSender } from "../http-connections/http-egress";
import { issueTrackerClient } from "./index";
import { jiraQuery } from "./jira";
import { stageValues } from "./stage-values";
import type { IssueChange, IssueQuery, IssueTrackerClient } from "./tracker";

// Project item and Jira transition fixtures follow their public REST descriptions. No live project is used.
type Reply = { json?: unknown; status?: number; link?: string };
type Tracker = Required<IssueTrackerClient>;
interface Call {
  method: string;
  path: string;
  body: unknown;
}

function fixture(kind: "jira" | "github", replies: Reply[], options: Partial<ResolvedConnection> = {}): {
  client: Tracker; sent: Call[]; connection: ResolvedConnection; send: EgressSender;
} {
  const connection: ResolvedConnection = {
    id: "1", name: "tracker", kind, deployment: kind === "jira" ? "cloud" : null, siteUrl: null,
    target: { origin: kind === "jira" ? "https://tracker.example" : "https://api.github.com", basePath: "" },
    methods: ["GET", "POST", "PATCH", "DELETE", "PUT"], headers: { Authorization: "Bearer fixture" }, internal: false,
    ...options,
  };
  const sent: Call[] = [];
  const send: EgressSender = async (request: EgressRequest) => {
    expect(request.url.origin).toBe(connection.target.origin);
    expect(request.headers.Authorization).toBe("Bearer fixture");
    expect(request.allowPrivate).toBe(false);
    const reply = replies.shift();
    if (!reply) throw new Error("Unexpected tracker call " + request.method + " " + request.url.pathname);
    sent.push({ method: request.method, path: request.url.pathname + request.url.search, body: request.body && JSON.parse(request.body) });
    return {
      status: reply.status ?? 200, body: Buffer.from(reply.json === undefined ? "" : JSON.stringify(reply.json)),
      headers: { "content-type": "application/json", link: reply.link }, truncated: false, address: "203.0.113.1",
    };
  };
  const client = issueTrackerClient(connection, send, 5000);
  if (!client?.stageOf || !client.moveStage) throw new Error("Tracker must support workflow stages");
  return { client: { ...client, stageOf: client.stageOf, moveStage: client.moveStage }, sent, connection, send };
}

const waiting: IssueStage = { id: "waiting", jira: { statuses: ["10"] }, github: { state: "open" } };
const working: IssueStage = { id: "work", jira: { statuses: ["21", "22"] }, github: { state: "open", label: "in work" } };
const review: IssueStage = { id: "review", jira: { statuses: ["30"] }, github: { state: "open", label: "review" } };
const done: IssueStage = { id: "done", peopleOnly: true, jira: { statuses: ["40"] }, github: { state: "closed" } };
const stages = [waiting, working, review, done];
const query: IssueQuery = { project: "OPS", labels: [], author: null, order: "oldest", jql: null };
const change: IssueChange = { stages, addLabels: ["other"], removeLabels: [], status: "Resolve", assignee: "@none", comment: "done" };
const path = "/rest/api/3/issue/OPS-7";
const gh = "/repos/org/app/issues/7";
const issue = { number: 7, id: 777, labels: [{ name: "other" }], assignees: [], state: "open" };
const jira = { json: { key: "OPS-7", fields: { status: { id: "10", name: "Waiting" }, assignee: null, updated: "2026-12-10T12:00:00.000+0000" } } };
const choices = { json: { transitions: [
  { id: "3", name: "Start", to: { id: "22", name: "In progress" } },
  { id: "4", name: "Resolve", to: { id: "40", name: "Completed" } },
  { id: "5", name: "Begin", to: { id: "21", name: "Working" } },
] } };

describe("[TC-PDAUTO-661] [TC-PDAUTO-662] Select issues by workflow stages", () => {
  it("uses status ids instead of the open category and reports a fresh Jira owner", async () => {
    expect(jiraQuery({ ...query, stages: [working, done] })).toBe('project = "OPS" AND status in (21, 22, 40) ORDER BY created ASC, key ASC');
    const { client, sent } = fixture("jira", [{ json: { fields: { ...jira.json.fields, assignee: { accountId: "user-id" } } } }]);
    expect(await client.stageOf("OPS-7", stages)).toEqual({
      stage: "waiting", assigneeId: "user-id", updatedAt: "2026-12-10T12:00:00.000Z", url: "https://tracker.example/browse/OPS-7",
    });
    expect(sent[0]?.path).toBe(path + "?fields=status,assignee,updated");
    const dc = fixture("jira", [{ json: { fields: { ...jira.json.fields, assignee: { name: "account" } } } }], { deployment: "datacenter" });
    expect((await dc.client.stageOf("OPS-7", stages)).assigneeId).toBe("account");
    expect(dc.sent[0]?.path).toStartWith("/rest/api/2/");
  });

  it("limits the GitHub search by the selected states and uses complete labels for a fresh stage", async () => {
    const { client, sent } = fixture("github", [{ json: [] }, { json: [] }, { json: { ...issue, labels: ["x", "In Work"], assignees: [{ login: "mike" }] } }]);
    await client.find({ ...query, project: "org/app", stages: [done] });
    await client.find({ ...query, project: "org/app", stages: [working, done] });
    expect(sent[0]?.path).toContain("?state=closed&");
    expect(sent[1]?.path).toContain("?state=all&");
    expect(await client.stageOf("org/app#7", stages)).toMatchObject({ stage: "work", assigneeId: "mike" });
  });
});

describe("[TC-PDAUTO-663] Move through an available transition or just change the assignment and comment", () => {
  it("selects the first reachable configured status, never the transition name, then comments last", async () => {
    const { client, sent } = fixture("jira", [jira, choices, { status: 204 }, { status: 201, json: { id: "1" } }]);
    const result = await client.moveStage("OPS-7", stages, "work", null, "Started");
    expect(sent[2]).toEqual({ method: "POST", path: path + "/transitions", body: { transition: { id: "5" } } });
    expect(sent[3]?.path).toBe(path + "/comment");
    expect(result.status).toEqual({ from: "Waiting", to: "Working", transition: "Begin" });
    const settled = fixture("jira", [jira]);
    expect((await settled.client.moveStage("OPS-7", stages, "waiting", null, null)).status?.transition).toBeNull();
    expect(settled.sent.map((call) => call.method)).toEqual(["GET"]);
  });

  it("leaves the assignee alone if a transition does not exist or Jira refuses it", async () => {
    const missing = fixture("jira", [jira, choices]);
    await expect(missing.client.moveStage("OPS-7", stages, "review", "@none", "x")).rejects.toMatchObject({ code: "STAGE_UNREACHABLE", retry: "never" });
    expect(missing.sent.map((call) => call.method)).toEqual(["GET", "GET"]);
    const refused = fixture("jira", [jira, choices, { status: 400, json: { errors: { field: "Required" } } }]);
    await expect(refused.client.moveStage("OPS-7", stages, "work", "@none", "x")).rejects.toMatchObject({ code: "ISSUE_TRANSITION_REFUSED", retry: "never" });
    expect(refused.sent.at(-1)?.path).toBe(path + "/transitions");
  });

  it("adds the next GitHub label first and removes only a stage label that the issue has", async () => {
    const { client, sent } = fixture("github", [
      { json: { ...issue, labels: ["In Work", "other"] } }, { json: [{ name: "review" }] }, { json: [] }, { json: { id: 88 } },
    ]);
    await client.moveStage("org/app#7", stages, "review", null, "Review now");
    expect(sent.map((call) => call.method + " " + call.path)).toEqual([
      "GET " + gh, "POST " + gh + "/labels", "DELETE " + gh + "/labels/in%20work", "POST " + gh + "/comments",
    ]);
    expect(sent[1]?.body).toEqual({ labels: ["review"] });
  });

  it("does not move ambiguous issues or those assigned to a person since the last check", async () => {
    const ambiguous = fixture("github", [{ json: { ...issue, labels: ["in work", "review"] } }]);
    await expect(ambiguous.client.moveStage("org/app#7", stages, "work", null, null)).rejects.toMatchObject({ code: "ISSUE_ELSEWHERE" });
    const latest = fixture("jira", [jira, { json: { fields: { ...jira.json.fields, assignee: { accountId: "someone" } } } }]);
    await latest.client.stageOf("OPS-7", stages);
    await expect(latest.client.moveStage("OPS-7", stages, "work", "@none", null)).rejects.toMatchObject({ code: "ISSUE_ELSEWHERE" });
    expect(latest.sent.map((call) => call.method)).toEqual(["GET", "GET"]);
  });
});

it("[TC-PDAUTO-664] protects resolved transition ids, GitHub labels, and revealed states before any write", async () => {
  const j = fixture("jira", [jira, choices]);
  await expect(j.client.update("OPS-7", change)).rejects.toMatchObject({ code: "STAGE_PEOPLE_ONLY" });
  expect(j.sent.map((call) => call.method)).toEqual(["GET", "GET"]);
  const g = fixture("github", [{ json: { ...issue, state: "closed", labels: ["review"] } }]);
  const protectedStages = [waiting, { ...review, peopleOnly: true }];
  await expect(g.client.update("org/app#7", { ...change, status: "closed:not_planned" })).rejects.toMatchObject({ code: "STAGE_PEOPLE_ONLY" });
  await expect(g.client.update("org/app#7", { ...change, stages: protectedStages, status: null, addLabels: ["REVIEW"] })).rejects.toMatchObject({ code: "STAGE_PEOPLE_ONLY" });
  await expect(g.client.update("org/app#7", { ...change, stages: protectedStages, status: "open" })).rejects.toMatchObject({ code: "STAGE_PEOPLE_ONLY" });
  expect(g.sent.map((call) => call.method)).toEqual(["GET"]);
});

it("[TC-PDAUTO-667] checking a stage alone never changes an issue or asks who owns the credentials", async () => {
  const { client, sent } = fixture("github", [{ json: issue }], { methods: ["GET"] });
  expect((await client.stageOf("org/app#7", stages)).stage).toBe("waiting");
  expect(sent).toEqual([{ method: "GET", path: gh, body: undefined }]);
});

const project = { owner: "Org", number: 4, fieldId: 789, optionId: "abc" };
const board: IssueStage = { id: "board", github: { state: "open", project } };
const another: IssueStage = { id: "next", github: { state: "open", project: { ...project, optionId: "def" } } };
const item = { id: 55, content_type: "Issue", content: issue, fields: [{ id: 789, data_type: "single_select", value: { id: "abc" } }] };

describe("[TC-PDAUTO-668] Move issues already in a GitHub organization project", () => {
  it("uses a cursor without following foreign links, matches by global issue id, writes a single-select option", async () => {
    const { client, sent } = fixture("github", [
      { json: issue }, { json: [{ ...item, content: { ...issue, id: 555 } }], link: '<https://elsewhere.example/items?after=a%2Fb>; rel="next"' },
      { json: [item] }, { json: issue }, { json: [item] }, { json: item },
    ]);
    const mapping = [waiting, board, another];
    expect((await client.stageOf("org/app#7", mapping)).stage).toBe("board");
    await client.moveStage("org/app#7", mapping, "next", null, null);
    expect(sent[1]?.path).toContain("/orgs/org/projectsV2/4/items?");
    expect(sent[1]?.path).toContain("fields=789&");
    expect(sent[2]?.path).toEndWith("&after=a%2Fb");
    expect(sent[5]).toEqual({ method: "PATCH", path: "/orgs/org/projectsV2/4/items/55", body: { fields: [{ id: 789, value: "def" }] } });
  });

  it("never enrolls an issue or changes its owner when no project item exists", async () => {
    const { client, sent } = fixture("github", [{ json: issue }, { json: [] }]);
    await expect(client.moveStage("org/app#7", [waiting, board], "board", "@none", "Start")).rejects.toMatchObject({ code: "STAGE_NOT_IN_PROJECT" });
    expect(sent.map((call) => call.method)).toEqual(["GET", "GET"]);
  });
});

it("[TC-PDAUTO-677] surfaces an unfinished Jira search for a count and stops at its budget", async () => {
  const { client, sent } = fixture("jira", [{ json: { issues: [jira.json], nextPageToken: "more" } }, jira]);
  const result = client.candidates({ ...query, stages: [waiting] }, { limit: 1, passOver: () => false });
  const found: string[] = [];
  for await (const entry of result.issues) found.push(entry.key);
  expect(found).toEqual(["OPS-7"]);
  expect(result.bounded()).toBe(true);
  expect(sent).toHaveLength(2);
});

describe("[TC-PDWEB-562] List the tracker values available for a workflow stage", () => {
  it("groups Jira statuses by id and keeps project types", async () => {
    const status = { id: "34", name: "Working" };
    const { connection, send, sent } = fixture("jira", [{ json: [{ name: "Task", statuses: [status] }, { name: "Feature", statuses: [status] }] }]);
    expect(await stageValues(connection, { project: "OPS" }, send)).toEqual({ kind: "jira", statuses: [{ ...status, issueTypes: ["Task", "Feature"] }] });
    expect(sent[0]?.path).toBe("/rest/api/3/project/OPS/statuses");
  });

  it("returns only the GitHub labels and single-select fields the editor can offer", async () => {
    const { connection, send, sent } = fixture("github", [
      { json: [{ name: "ready" }, { name: "a,b" }] },
      { json: [{ id: 123, name: "Status", data_type: "single_select", options: [{ id: "abc", name: { raw: "Working", html: "unsafe" } }] }] },
    ]);
    await expect(stageValues(connection, { project: "org/.." }, send)).rejects.toMatchObject({ code: "ISSUE_PROJECT_INVALID" });
    expect(await stageValues(connection, { project: "org/app", owner: "Org", number: "4" }, send)).toEqual({
      kind: "github", labels: ["ready"], fields: [{ id: 123, name: "Status", options: [{ id: "abc", name: "Working" }] }],
    });
    expect(sent.map((call) => call.path)).toEqual(["/repos/org/app/labels?per_page=100&page=1", "/orgs/org/projectsV2/4/fields?per_page=100"]);
  });

  it("keeps credentials and the tracker's body out of a refusal", async () => {
    const { connection, send } = fixture("github", [{ status: 403, json: { message: "Bearer fixture" } }]);
    await expect(stageValues(connection, { project: "org/app" }, send)).rejects.toMatchObject({
      code: "ISSUE_TRACKER_DENIED", message: "Could not list issue stages for this connection",
    });
  });
});
