import { ChatSeen, ChatSeenSince } from "../chat/chat-seen.entity";
import { ConversationRequest } from "../conversations/conversation-request.entity";
import { Conversation, ConversationMessage, ConversationRetention } from "../conversations/conversation.entity";
import { DesktopConnection } from "../desktop/desktop-connection.entity";
import { DesktopRecord } from "../desktop/desktop-record.entity";
import { DesktopLink, DesktopLinkBlock } from "../desktop/desktop-link.entity";
import type { DataSourceOptions } from "typeorm";
import { AiCliInstall, AiCliInstallStateRow, AiCliInstallTargetRow } from "../ai-cli-installs/ai-cli-install.entity";
import { AiProgram } from "../ai-programs/ai-program.entity";
import { WorkflowAi } from "../ais/workflow-ai.entity";
import { HostCredential, HostCredentialStateRow, HostCredentialTargetRow } from "../host-credentials/host-credential.entity";
import { HttpConnection } from "../http-connections/http-connection.entity";
import { AgentAuthFailure } from "../agents/agent-auth-failure.entity";
import { AgentEnrollment } from "../agents/agent-enrollment.entity";
import { AgentToken } from "../agents/agent-token.entity";
import { AutomationSlot } from "../automation/automation-slot.entity";
import { WorkClaim } from "../claims/work-claim.entity";
import { SessionNote, SessionNoteMute } from "../notes/session-note.entity";
import { SessionAutomationChoice } from "../automation/session-automation-choice.entity";
import { SessionAutomation } from "../automation/session-automation.entity";
import { SessionDispatch } from "../automation/session-dispatch.entity";
import { FileTransfer, FileTransferEntry } from "../file-transfers/file-transfer.entity";
import { FleetSetting } from "../fleet/fleet-setting.entity";
import { ResourceShare } from "../fleet/resource-share.entity";
import { ApiKeyPermission } from "../key-permissions/key-permission.entity";
import { SecretRequest } from "../secret-requests/secret-request.entity";
import { IdentityIcon } from "../identity-icons/identity-icon.entity";
import { RepoCommit } from "../git/repo-commit.entity";
import { RepoRef } from "../git/repo-ref.entity";
import { Repo } from "../git/repo.entity";
import { HostGitRoot } from "../hosts/host-git-root.entity";
import { HostService } from "../hosts/host-service.entity";
import { Host } from "../hosts/host.entity";
import { HostConnector } from "../integrations/host-connector.entity";
import { IntegrationConnection } from "../integrations/integration-connection.entity";
import { ServiceExposure } from "../integrations/service-exposure.entity";
import { HostMcpKey } from "../mcp/host-mcp-key.entity";
import { UserMcpKey } from "../mcp/user-mcp-key.entity";
import { HostMetricSample } from "../metrics/host-metric-sample.entity";
import { UserHostPref } from "../prefs/user-host-pref.entity";
import { UserLayout } from "../prefs/user-layout.entity";
import { HostVm } from "../vm/host-vm.entity";
import { VmProvider } from "../vm/vm-provider.entity";
import { Workflow, WorkflowCostMark, WorkflowIssueRecord, WorkflowNotifyMemory, WorkflowRun, WorkflowStep, WorkflowVersion } from "../workflows/workflow.entity";
import { WorkflowIssueMove } from "../workflows/issue-move.entity";

// This owned file is never overwritten by `podo update`. List the
// application's TypeORM entities here: the migration data source loads them,
// so `migration:generate` compares them with the database and code that uses
// `appDataSource` gets their repositories. pdmux's runtime data source
// (app-data-source.ts) loads the same list.
export type AppEntities = NonNullable<DataSourceOptions["entities"]>;

export const APP_ENTITIES = [
  ChatSeen,
  ChatSeenSince,
  DesktopRecord,
  DesktopConnection,
  DesktopLink,
  DesktopLinkBlock,
  FileTransfer,
  FileTransferEntry,
  AgentAuthFailure,
  AgentEnrollment,
  AiProgram,
  WorkflowAi,
  AiCliInstall,
  AiCliInstallTargetRow,
  AiCliInstallStateRow,
  HostCredential,
  HostCredentialStateRow,
  HostCredentialTargetRow,
  HttpConnection,
  AgentToken,
  AutomationSlot,
  FleetSetting,
  Host,
  HostConnector,
  HostGitRoot,
  HostMcpKey,
  HostMetricSample,
  HostService,
  IntegrationConnection,
  Repo,
  RepoCommit,
  RepoRef,
  ServiceExposure,
  SessionAutomation,
  SessionAutomationChoice,
  SessionDispatch,
  UserHostPref,
  UserLayout,
  UserMcpKey,
  HostVm,
  VmProvider,
  Workflow,
  WorkflowVersion,
  WorkflowRun,
  WorkflowStep,
  WorkflowNotifyMemory,
  WorkflowCostMark,
  WorkflowIssueRecord,
  WorkflowIssueMove,
  WorkClaim,
  SessionNote,
  SessionNoteMute,
  Conversation,
  ConversationMessage,
  ConversationRetention,
  ConversationRequest,
  ResourceShare,
  ApiKeyPermission,
  SecretRequest,
  IdentityIcon,
] satisfies AppEntities;
