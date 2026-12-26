import type { MuxSession } from "@pdmux/protocol";

import { sessionKeyOf } from "../automation/session-dispatch.service";
import type { Host } from "../hosts/host.entity";
import type { Conversation } from "./conversation.entity";

type Target = Pick<Conversation, "backend" | "sessionKey">;

// ⚠ THIS FILE IMPORTS NOTHING OF THE CHATS BUT TYPES. The service, its retention and the messages that wait all read it: with
// these in the service, the three imported each other in a circle, and a constant was read before it was there.

/** How long a hook that asked whether to report a message may bring it. */
export const PROBE_LIFE_MS = 30_000;

export function reported(host: Pick<Host, "lastHeartbeat">, target: Target): MuxSession | undefined {
  return host.lastHeartbeat?.sessions.find((item) => sessionKeyOf(item, target.backend) === target.sessionKey);
}

/** Whether the session a chat is of runs on with the same program, in another conversation of it. */
export function movedOn(row: Conversation, current: MuxSession | undefined): boolean {
  const activity = current?.activity;
  return current?.createdAt === row.sessionCreatedAt && (activity?.profile ?? activity?.program) === row.provider
    && !!row.cliId && !!activity?.conversation && row.cliId !== activity.conversation.id;
}

/** Whether the session a host reports is still the one the chat is of, with the same program and conversation. */
export function matches(row: Conversation, current: MuxSession | undefined): boolean {
  const activity = current?.activity;
  const provider = activity?.profile ?? activity?.program;
  return current?.createdAt === row.sessionCreatedAt && (!provider || provider === row.provider)
    && (!row.cliId || !activity?.conversation || row.cliId === activity.conversation.id);
}
