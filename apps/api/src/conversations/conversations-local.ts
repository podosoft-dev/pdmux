import type { AgentLocalService } from "../agents/agent-local.service";
import type { ConversationService } from "./conversations.service";

/** A probe carries no text. Neither errors nor acknowledgements repeat anything from the event. */
export function registerConversationOperations(local: AgentLocalService, service: ConversationService): void {
  local.register("conversationProbe", async (caller, request) => {
    const capture = request.conversation && await service.probe(caller, request.conversation);
    return { code: "ok", message: "", ...(capture ? { conversation: capture } : {}) };
  });
  local.register("conversationAppend", async (caller, request) => {
    if (!request.conversation || !await service.append(caller, request.conversation)) {
      return { code: "CONVERSATION_INACTIVE", message: "The conversation is not connected" };
    }
    return { code: "ok", message: "" };
  });
}
