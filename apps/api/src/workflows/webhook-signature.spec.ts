import { afterEach, describe, expect, it } from "bun:test";
import { createHmac } from "node:crypto";

import { WORKFLOW_SCHEMA } from "@pdmux/core";

import { WorkflowRun } from "./workflow.entity";
import { at, cleanFixtures, fixture, ORG, type Fixture } from "./workflow-http.fixture";

/**
 * Which signature starts a run of a webhook that asks for one. Jira signs in `X-Hub-Signature` as `sha256=<hex>`; GitHub and Gitea
 * send `sha1=<hex>` in that header and the SHA-256 one in `X-Hub-Signature-256`.
 * https://developer.atlassian.com/cloud/jira/platform/webhooks/ (read 2026-12-20; not measured on a live Jira).
 */

afterEach(cleanFixtures);

const OWNER = { id: "owner", name: "Owner", canManage: true };
const BODY = JSON.stringify({ webhookEvent: "comment_created", comment: { body: "Please look 🗂" } });

async function hook(f: Fixture): Promise<{ path: string; secret: string }> {
  const workflow = await f.service.create(ORG, OWNER, {
    schema: WORKFLOW_SCHEMA, name: "On a comment", inputs: [],
    nodes: [{ id: "start", type: "trigger.webhook", config: { signature: true }, position: at }, { id: "later", type: "delay", config: { ms: 1_000 }, position: at }],
    edges: [{ id: "e1", from: "start", to: "later", when: "success" }],
  });
  const { url, secret } = await f.service.rotateWebhook(ORG, workflow.id, OWNER);
  if (!secret) throw new Error("no secret");
  return { path: url.replace(/^\/api/, ""), secret };
}

const hmac = (algorithm: "sha256" | "sha1", secret: string, body = BODY): string => `${algorithm}=${createHmac(algorithm, secret).update(body, "utf8").digest("hex")}`;

describe("[TC-PDAUTO-652] a webhook signed as Jira signs it", () => {
  it("[TC-PDAUTO-652] the signature is the one Atlassian's own example gives", () => {
    expect(hmac("sha256", "It's a Secret to Everybody", "Hello World!")).toBe("sha256=a4771c39fbe90f317c7824e83ddef3caae9cb3d976c214ace1f2937e133263c9");
  });

  it("[TC-PDAUTO-652] X-Hub-Signature with the right SHA-256 starts a run", async () => {
    const f = await fixture();
    const { path, secret } = await hook(f);
    expect((await f.handle(path, BODY, { "x-hub-signature": hmac("sha256", secret) })).status).toBe(202);
    expect(await f.db.getRepository(WorkflowRun).count()).toBe(1);
  });

  it("[TC-PDAUTO-652] a wrong one, SHA-1, another algorithm's name and a bare hash are refused, and start nothing", async () => {
    const f = await fixture();
    const { path, secret } = await hook(f);
    const right = hmac("sha256", secret);
    const hex = right.slice("sha256=".length);
    const wrong = [
      hmac("sha256", secret, `${BODY} `), hmac("sha256", "another secret"), hmac("sha1", secret), hex, `sha1=${hex}`, `sha512=${hex}`, `sha256=${hex.slice(0, -1)}`, `${right}0`, `${right}, ${right}`, "sha256=", "sha256",
    ];
    for (const value of wrong) expect([value, (await f.handle(path, BODY, { "x-hub-signature": value })).status]).toEqual([value, 401]);
    expect(await f.db.getRepository(WorkflowRun).count()).toBe(0);
  });

  it("[TC-PDAUTO-652] where X-Hub-Signature-256 is there too, that one alone decides", async () => {
    const f = await fixture();
    const { path, secret } = await hook(f);
    const right = hmac("sha256", secret);
    const wrong = hmac("sha256", "another secret");
    // As GitHub sends them: its SHA-1 beside a right SHA-256 is no reason to refuse.
    expect((await f.handle(path, BODY, { "x-hub-signature": hmac("sha1", secret), "x-hub-signature-256": right })).status).toBe(202);
    // A second header is not a second try.
    expect((await f.handle(path, BODY, { "x-hub-signature": right, "x-hub-signature-256": wrong })).status).toBe(401);
    expect((await f.handle(path, BODY, { "x-hub-signature": right, "x-pdmux-signature": wrong })).status).toBe(401);
    expect((await f.handle(path, BODY, { "x-hub-signature": right, "x-hub-signature-256": hmac("sha1", secret) })).status).toBe(401);
    expect(await f.db.getRepository(WorkflowRun).count()).toBe(1);
  });
});

describe("[TC-PDAUTO-687] a delivery Jira repeats", () => {
  it("[TC-PDAUTO-687] the same X-Atlassian-Webhook-Identifier answers with the first run, and another number starts another", async () => {
    const f = await fixture();
    const { path, secret } = await hook(f);
    const send = async (id: string): Promise<{ runId: string; duplicate: boolean }> => {
      const answer = await f.handle(path, BODY, { "x-hub-signature": hmac("sha256", secret), "X-Atlassian-Webhook-Identifier": id, "X-Atlassian-Webhook-Retry": "1" });
      expect(answer.status).toBe(202);
      const body = (await answer.json()) as { data?: { runId: string; duplicate: boolean }; runId: string; duplicate: boolean };
      return body.data ?? body;
    };
    const first = await send("2f1c");
    expect(first.duplicate).toBe(false);
    expect(await send("2f1c")).toMatchObject({ runId: first.runId, duplicate: true });
    expect(await f.db.getRepository(WorkflowRun).count()).toBe(1);
    expect((await send("77aa")).duplicate).toBe(false);
    expect(await f.db.getRepository(WorkflowRun).count()).toBe(2);
  });
});
