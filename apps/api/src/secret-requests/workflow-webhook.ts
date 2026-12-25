import type { EntityManager } from "typeorm";
import { z } from "zod";

import { AppException } from "../common/app-exception";
import type { WebhookNow, WorkflowsService } from "../workflows/workflows.service";
import type { SecretRequest } from "./secret-request.entity";
import type { AskedPlace, PlaceNow, SecretAsk, SecretRequestPlace, WrittenPlace } from "./secret-request-place";

type Webhooks = Pick<WorkflowsService, "webhookNow" | "replaceWebhook">;

/** ⚠ THE PLACE IS THIS VERY ADDRESS, not the workflow's webhook: once somebody replaced it, the request is about another one. */
const slotOf = ({ id, mark }: WebhookNow): string => `${id}:${mark}`;
const markOf = ({ slot }: SecretRequest): string => slot.slice(slot.indexOf(":") + 1);

/**
 * The address of a workflow's webhook, the other way round: the person enters nothing and presses a button, and only then
 * a new address and signing secret are made. Both are in the answer to that press and nowhere else, so nobody can read them
 * again: after an answer that was lost, the person makes another one on the workflow's page or has the AI ask again.
 *
 * ⚠ NOT WRITTEN DOWN AS THE KEY'S (`Workflow.webhookKeyId`): the key never learns the address, so its senders are not the key.
 */
export class WorkflowWebhookPlace implements SecretRequestPlace {
  readonly kind = "workflow-webhook";

  constructor(private readonly workflows: () => Webhooks | null) {}

  private get webhooks(): Webhooks {
    const workflows = this.workflows();
    if (!workflows) throw new AppException("WORKFLOWS_UNAVAILABLE", "Workflows are not available on this server", 404);
    return workflows;
  }

  async ask(organizationId: string, { target, settings }: SecretAsk): Promise<AskedPlace> {
    const id = z.uuid().safeParse(target);
    if (!id.success || Object.keys(settings).length > 0) {
      throw new AppException("VALIDATION_ERROR", "workflow-webhook takes target, the workflow's id, and no settings", 400);
    }
    const now = await this.webhooks.webhookNow(organizationId, id.data);
    if (!now) throw new AppException("WORKFLOW_NOT_WEBHOOK", "There is no workflow of this id here that starts from a webhook", 409);
    return {
      slot: slotOf(now), target: { type: "workflow", id: now.id, name: now.name },
      address: null, addressCheck: "unknown", replaces: now.configured, settings: {},
    };
  }

  async look(request: SecretRequest, within?: EntityManager): Promise<PlaceNow> {
    const now = await this.webhooks.webhookNow(request.organizationId, request.targetId ?? "", within);
    return {
      state: !now ? "target-gone" : slotOf(now) === request.slot ? "waiting" : "address-changed",
      addressCheck: "unknown", replaces: now?.configured ?? false, fields: [],
      detail: { kind: this.kind, workflow: now && { enabled: now.enabled, signature: now.signature } },
    };
  }

  async take(request: SecretRequest): Promise<(manager: EntityManager) => Promise<WrittenPlace>> {
    return async (manager) => {
      const made = await this.webhooks.replaceWebhook(manager, request.organizationId, request.targetId ?? "", markOf(request));
      if (made === "gone") return { state: "target-gone" };
      if (made === "another") return { state: "address-changed" };
      const { url, secret } = made;
      return { state: "stored", replaced: markOf(request) !== "none", about: { signed: secret !== null }, webhook: { url, secret } };
    };
  }
}
