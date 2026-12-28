import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { getMetadataArgsStorage } from "typeorm";
import { WELL_FORMED_JSON, WELL_FORMED_TEXT } from "./text-cut";

/**
 * Every entity column that can hold text from outside, and what keeps a NUL or a lone surrogate out of it.
 *
 * ⚠ THIS FAILS WHEN A COLUMN IS ADDED. PostgreSQL refuses a NUL in text and a lone surrogate in jsonb, SQLite accepts both,
 * so a column nobody thought about passes every unit spec and answers 500 (or loses the write in a handler that logs and
 * moves on) on the database the product runs on. A new `jsonb`, `text`, `simple-json` or text-array column has to be
 * classified here: give it `WELL_FORMED_JSON` / `WELL_FORMED_TEXT` on the column, or name why it needs neither. Varchar
 * columns are not walked (there are a hundred and seventy, most of them ids and enums); the ones fed from outside are in
 * `FED_VARCHARS`, which must carry the transformer.
 */

/** Columns without a transformer, and why none is needed. A reason names the place that keeps the text out. */
const EXCEPTIONS: Record<string, string> = {
  // Typed by a person: refused at the service (`assertStorable`, 400 TEXT_NOT_STORABLE), never changed.
  "Host.iconImage": "base64: the server rebuilds a bounded PNG before encoding it",
  "IdentityIcon.image": "base64: the server rebuilds a bounded PNG before encoding it",
  "Host.tags": "typed: HostsService.create/update refuse it",
  // An agent's words: SessionDispatchService keeps only those of FOLDER_TRUST_DECLARES (knownDeclares).
  "SessionDispatch.folderTrustDeclares": "words of ours: knownDeclares keeps only the contract's closed list",
  "Host.accountLabels": "typed: HostsService.update refuses it",
  "Workflow.description": "typed: WorkflowsService.create/update refuse it",
  "FileTransfer.basePath": "typed: `transferPath` refuses a NUL",
  "FileTransfer.selection": "typed: `transferPath` refuses a NUL",
  "FileTransfer.exclusions": "built from paths `transferPath` accepted",
  "FileTransferEntry.path": "typed: `transferPath` refuses a NUL",
  // Typed configuration: refused at the service, measured on PostgreSQL (`workflow-postgres.spec.ts`).
  "WorkflowAi.spec": "read into its own fields by `readAiSpec` and `readAiListSpec`: words of a pattern, numbers and keys, TC-PDAUTO-727",
  "AiProgram.spec": "typed: AiProgramsService.checked refuses it (`assertStorable`, deep), TC-PDHOST-059",
  // A team share's ids: none is typed text that is stored as it came.
  "ResourceShare.teamId": "an id of ours: SharesService.create stores only a team the caller is in now (MEMBERSHIPS), else 404 before any write",
  "ResourceShare.grantedBy": "an id of ours: the signed-in account's user id",
  "ResourceShare.ownerTeamMemberId": "an id of ours: PodoKit's teamMember.id, read from the database when the share is made",
  "VmProvider.config": "typed: VmProvidersService.create/update refuse it (`assertStorable`), TC-PDHOST-060",
  "IntegrationConnection.config": "typed base domain refused, answers from Cloudflare cleaned in CloudflareService.put, TC-PDHOST-062",
  "HttpConnection.methods": "closed list: `httpConnectionProblems` refuses any other method, TC-PDFLOW-460",
  "HttpConnection.headerNames": "header names are checked against a token pattern, TC-PDFLOW-460",
  "FleetSetting.value": "numbers, booleans and JSON.stringify output: a NUL or lone surrogate is escaped text, TC-PDFLOW-460",
  "HostMcpKey.scopes": "closed list: the DTO's IsIn refuses any other scope, and the service refuses it too, TC-PDHOST-061",
  // A session's or a person's words, cleaned by the notes rule; measured on PostgreSQL.
  "SessionNote.text": "cleaned: SessionNotesService.send runs cleanNoteText (a NUL dropped, half of a character made U+FFFD), TC-PDCOORD-108",
  "SessionNote.textKo": "cleaned: SessionNotesService.send runs cleanNoteText on the Korean notice as on the stored one, TC-PDCOORD-142",
  // A run's tags, rendered from templates that can hold an issue's title; measured on PostgreSQL.
  "AutomationSlot.runTags": "cleaned: the session.tag step runs cleanRunTags (a NUL dropped, half of a character made U+FFFD) before setRunTags, its only writer, TC-PDFLOW-480",
  // Refused by the claim rule before anything is stored; measured on PostgreSQL.
  "WorkClaim.paths": "refused: claimValue runs claimPathProblem on every pattern (CLAIM_PATH_INVALID for a NUL or half of a character), TC-PDFLOW-449",
  // Made by the product.
  "Workflow.webhookSecret": "generated token",
  "WorkflowVersion.definition": "JSON.stringify output: a NUL is the six characters \\u0000, not a NUL",
  "WorkflowRun.definition": "JSON.stringify output: a NUL is the six characters \\u0000, not a NUL",
  "IntegrationConnection.secret": "encrypted, base64",
  "HostConnector.secret": "encrypted, base64",
  "HttpConnection.headerSecret": "encrypted, base64",
  "HostCredential.secret": "encrypted, base64",
  "HostCredentialStateRow.sentRevisions": "ids of ours: uuids of the revisions this server sent",
  "HostCredential.createdBy": "an id of ours: the signed-in account's user id",
  "AiCliInstall.files": "made by the recipes: our addresses, hashes held to a pattern, numbers",
  "AiCliInstall.createdBy": "an id of ours: the signed-in account's user id",
  "VmProvider.secret": "encrypted, base64",
  "FileTransfer.currentPath": "a path the transfer already holds",
  "FileTransfer.errorCode": "a code of ours",
  "FileTransfer.etag": "a hash of ours",
  "FileTransferEntry.fingerprint": "checked against the digest pattern before it is stored",
  // Git ingest cleans the whole frame first (`wellFormedDeep` in `GitIngestService.ingest`).
  "RepoCommit.parents": "cleaned: GitIngestService.ingest",
  "RepoCommit.refs": "cleaned: GitIngestService.ingest",
  // The desktop's local SQLite, which accepts both.
  "DesktopRecord.value": "desktop SQLite",
  "DesktopRecord.cachedView": "desktop SQLite",
  "DesktopConnection.state": "desktop SQLite",
};

/** Every varchar (and string-typed) column that has no cleaning transformer, by the reason it needs none. A new one is not here, so the guard fails until somebody answers the question. */
const VARCHAR_SAFE: Record<string, string[]> = {
  "an icon name from the product's list and `light` or `dark`: IdentityIconsService refuses any other, TC-PDHOST-143": ["IdentityIcon.key", "IdentityIcon.theme"],
  "session scope from the access decision, or the active retention scope": [
    "Conversation.organizationId", "ConversationRetention.organizationId",
  ],
  "checked enum in the connect DTO or the local conversation protocol": [
    "Conversation.backend", "Conversation.provider", "ConversationMessage.role",
  ],
  "a native or tmux key already present in the host report; the route refuses unstorable input": ["Conversation.sessionKey"],
  "a request UUID or the conversation UUID and checked current ask id": ["ConversationRequest.key"],
  "stage IDs validated by ISSUE_STAGE_ID on the workflow definition": [
    "WorkflowIssueRecord.stage", "WorkflowIssueMove.fromStage", "WorkflowIssueMove.toStage",
  ],
  "a move outcome, kind or error code assigned by the issue engine": [
    "WorkflowIssueMove.kind", "WorkflowIssueMove.status", "WorkflowIssueMove.code", "WorkflowIssueRecord.giveBackCode",
  ],
  "an id the session or the server made": [
    "Host.organizationId", "AgentEnrollment.createdByUserId", "SessionAutomation.organizationId",
    "SessionAutomation.enabledById", "SessionAutomationChoice.organizationId", "SessionAutomationChoice.decidedById", "AutomationSlot.organizationId", "AutomationSlot.ownerId",
    "SessionDispatch.organizationId", "SessionDispatch.requestedById", "FleetSetting.organizationId",
    "SecretRequest.organizationId", "SecretRequest.userId", "SecretRequest.keyId", "SecretRequest.targetId",
    "ApiKeyPermission.keyId", "ApiKeyPermission.grantedBy", "ApiKeyPermission.endedBy",
    "HostMcpKey.createdByUserId", "UserMcpKey.organizationId", "UserMcpKey.userId",
    "DesktopRecord.scopeId", "DesktopRecord.userId", "DesktopLink.scopeId",
    "DesktopLink.userId", "DesktopLink.deviceId", "DesktopLinkBlock.scopeId",
    "DesktopLinkBlock.userId", "DesktopConnection.userId", "Workflow.organizationId",
    "Workflow.ownerId", "Workflow.webhookKeyId", "WorkflowVersion.allowBypassSetById", "WorkflowVersion.createdById",
    "WorkflowRun.organizationId", "WorkflowIssueRecord.organizationId", "WorkflowIssueMove.organizationId", "WorkflowRun.ownerId", "WorkflowRun.deliveryId",
    "WorkflowRun.startedById", "WorkflowRun.startedViaKeyId", "WorkflowRun.continuedFromNodeId", "WorkflowRun.onlyNodeId",
    "WorkflowStep.organizationId", "WorkflowStep.nodeId", "WorkClaim.organizationId",
    "AiProgram.organizationId", "WorkflowAi.organizationId", "WorkflowAi.updatedBy", "AiProgram.programId", "UserHostPref.userId",
    "UserLayout.userId", "IntegrationConnection.organizationId", "ServiceExposure.organizationId",
    "HostConnector.organizationId", "FileTransfer.userId", "FileTransfer.organizationId",
    "HttpConnection.organizationId", "HostCredential.organizationId", "AiCliInstall.organizationId", "HostVm.organizationId", "HostVm.operationRequestedById",
    "VmProvider.organizationId", "SessionNote.organizationId", "SessionNoteMute.organizationId",
    "ChatSeen.userId", "ChatSeenSince.userId", "ChatSeenSince.organizationId",
    // `personal:` and the signed-in account's id.
    "ResourceShare.homeScope",
  ],
  "a hash or a prefix of ours": [
    "AgentToken.tokenHash", "AgentEnrollment.codeHash", "HostMcpKey.keyHash",
    "HostMcpKey.keyPrefix", "UserMcpKey.keyHash", "UserMcpKey.keyPrefix",
    "DesktopLink.tokenHash", "Workflow.webhookTokenHash", "SessionNote.dedupeKey",
    "VmProvider.confirmedSettings",
  ],
  "a share's session: SharesService.create takes a native session's UUID only (400 otherwise), and the access decision looks up a UUID only": [
    "ResourceShare.sessionKey",
  ],
  "the key of a session that has a note or an AI chat already: a mark is written only for a session the read found; the route refuses unstorable input": [
    "ChatSeen.sessionKey",
  ],
  "a word of ours (a status, a kind, a mode)": [
    "Host.iconMode", "Host.iconKey",
    // The share schemas' closed lists (`@pdmux/protocol/shares`), and the migration's check.
    "ResourceShare.resourceType", "ResourceShare.level",
    "HostService.probe", "AgentAuthFailure.sourceIp", "AgentEnrollment.consumedIp",
    "SessionAutomation.backend", "SessionAutomationChoice.backend", "AutomationSlot.kind", "SessionDispatch.backend",
    "SessionDispatch.action", "SessionDispatch.status", "SessionDispatch.via",
    // knownWhy: a word of FOLDER_TRUST_WHY, else `other`.
    "SessionDispatch.folderTrustWhy",
    "ApiKeyPermission.permission",
    "ChatSeen.backend", "UserMcpKey.tier", "DesktopRecord.kind", "DesktopRecord.origin",
    "SecretRequest.credential", "SecretRequest.kind", "SecretRequest.targetType", "SecretRequest.outcome",
    "Workflow.triggerType", "WorkflowRun.ownerTier", "WorkflowRun.trigger",
    "WorkflowRun.status", "WorkflowRun.cleanupStatus", "WorkflowRun.lockMode", "WorkflowStep.nodeType",
    "WorkflowStep.status", "WorkflowStep.wakeKind", "RepoRef.kind",
    "WorkClaim.backend", "WorkClaim.stage", "IntegrationConnection.provider",
    "ServiceExposure.provider", "ServiceExposure.mode", "ServiceExposure.originScheme",
    "ServiceExposure.status", "HostConnector.provider", "FileTransfer.direction",
    "FileTransfer.state", "FileTransferEntry.kind", "FileTransferEntry.state",
    "HttpConnection.kind", "HttpConnection.deployment", "HostVm.location",
    "HostVm.origin", "HostVm.observedState", "HostVm.operation",
    "HostVm.operationStep", "VmProvider.kind", "SessionNote.backend",
    "SessionNote.senderKind", "SessionNote.kind", "SessionNoteMute.backend", "WorkflowAi.kind",
  ],
  "an AI's name, held to `AI_KEY_PATTERN`, and its label, refused by `assertStorable` (`WorkflowAisService`), TC-PDAUTO-727": [
    "WorkflowAi.key", "WorkflowAi.label",
  ],
  "a host credential's name, kind, target and tags: `hostCredentialProblems` holds them to patterns or refuses a NUL and half of a character, TC-PDHOST-089": [
    "HostCredential.name", "HostCredential.kind", "HostCredential.target", "HostCredentialTargetRow.tag", "HostCredentialStateRow.credentialName", "HostCredentialStateRow.kind", "HostCredentialStateRow.target",
  ],
  "an AI CLI's id, version, check and tags: `aiCliProblems` and the recipes hold them to a pattern or a list, TC-PDHOST-117": [
    "AiCliInstall.programId", "AiCliInstall.version", "AiCliInstall.checkedBy", "AiCliInstallTargetRow.tag", "AiCliInstallStateRow.programId", "AiCliInstallStateRow.appliedVersion",
  ],
  "typed text: the service refuses it (assertStorable)": [
    "Host.label", "Host.description", "Host.address",
    "Host.agentAddress", "HostService.label", "HostService.path",
    "HostService.urlTemplate", "AgentToken.name", "HostMcpKey.label",
    "UserMcpKey.label", "Workflow.name", "HostGitRoot.path",
    "HttpConnection.name", "HttpConnection.baseUrl", "HttpConnection.siteUrl",
    "VmProvider.name",
  ],
  "the host's hello, cleaned in HostsService.applyHello": [
    "Host.agentVersion", "Host.os", "Host.arch",
  ],
  "a name the account service keeps (the signed-in account)": [
    "SessionAutomation.enabledByName", "SessionAutomationChoice.decidedByName", "SessionDispatch.requestedByName", "Workflow.ownerName",
    "WorkflowVersion.createdByName", "WorkflowRun.ownerName", "HostVm.operationRequestedByName",
  ],
  "cut by the shared cut, which drops a NUL (cutText)": [
    "WorkflowRun.startedByName", "WorkflowRun.code", "WorkflowRun.message",
    "WorkflowStep.code", "WorkflowStep.message",
    // A notify step's key: rendered, then cut by @pdmux/core's cutText before it is claimed, which drops a NUL and makes half of a character U+FFFD.
    "WorkflowNotifyMemory.key",
    // Why a workflow paused itself: a run's message or a hand-over's, cut by the same function in `pauseReason`, TC-PDFLOW-946.
    "Workflow.pauseReason",
  ],
  "a lock group's name, which the definition's parser holds to lowercase letters, digits and hyphens": [
    "WorkflowRun.dryRunFiles",
    "WorkflowRun.lockGroup",
  ],
  "an agent's answer, cleaned when a dispatch settles": [
    "SessionDispatch.code", "SessionDispatch.message",
  ],
  "a session key checked against the sessions the host reported (cleaned at ingest)": [
    "SessionAutomation.sessionKey", "SessionAutomationChoice.sessionKey", "SessionDispatch.sessionKey",
  ],
  "cleaned: GitIngestService.ingest": [
    "Repo.path", "Repo.name", "Repo.headBranch",
    "Repo.headSha", "Repo.error", "Repo.remoteError", "Repo.origin",
    "RepoCommit.sha", "RepoCommit.author", "RepoCommit.subject",
    "RepoRef.name", "RepoRef.sha", "RepoRef.upstream",
  ],
  "a claim's repository, issue and branch: the claim rule refuses a NUL or half of a character (CLAIM_*_INVALID), TC-PDFLOW-449": [
    "WorkClaim.repo", "WorkClaim.repoKey", "WorkClaim.issue", "WorkClaim.branch",
  ],
  "cleaned: claimOwnerName drops what the claim rule refuses (dropUnsafeText makes half of a character U+FFFD)": [
    "WorkClaim.ownerName",
  ],
  "a key that must match a session the host reported: a NUL or a lone surrogate matches none, so the claim ends as session not found": [
    "WorkClaim.sessionKey",
  ],
  "a note's session: a UUID or a tmux id that SessionNotesService.send finds in its host's last report (receiver), else 404": [
    "SessionNote.sessionKey",
  ],
  "a session whose notes are off: the route checks a UUID (native) or a tmux id (MuxSessionDto)": [
    "SessionNoteMute.sessionKey",
  ],
  "a note's sender, made by the server: `session:` with the host id and the checked session key, `person:` with the account id, or null for pdmux": [
    "SessionNote.senderKey",
  ],
  "cleaned: SessionNotesService.send runs cleanNoteText on the sender's name, TC-PDCOORD-108": [
    "SessionNote.senderName",
  ],
  "a word or id of ours, made from the definition's checked ids": [
    "WorkflowStep.branch", "WorkflowStep.wakeKey", "AutomationSlot.resource",
    "FleetSetting.key", "HostVm.idempotencyKey", "UserLayout.name",
    "AgentAuthFailure.reason", "HostVm.errorCode",
  ],
  "the desktop's local SQLite, which accepts both": [
    "DesktopRecord.id", "DesktopRecord.key", "DesktopRecord.connectionKey",
    "DesktopLink.recordKey",
  ],
  "a distribution id checked against the os-release ID alphabet on hello": ["Host.distributionId"],
  "a hostname checked against the hostname pattern": [
    "ServiceExposure.hostname",
  ],
};

/** Varchar columns fed from outside (a host, a provider, a chat): each must carry the transformer. */
const FED_VARCHARS = [
  // How a delivery ended, in the words of the host's agent.
  "HostCredentialStateRow.state", "HostCredentialStateRow.code",
  "AiCliInstallStateRow.state", "AiCliInstallStateRow.code",
  "Conversation.name", "Conversation.cliId", "ConversationMessage.eventId",
  "WorkflowIssueRecord.seenCommentId", "WorkflowIssueMove.assigneeBefore", "WorkflowIssueMove.assigneeAfter", "WorkflowIssueMove.subjectKey",
  "HostVm.externalId", "HostVm.name", "HostVm.operationTask", "HostConnector.externalId", "HostConnector.name", "VmProvider.lastErrorCode",
  "SessionDispatch.folderTrustFolder", "WorkflowRun.subjectKey", "WorkflowRun.subjectUrl", "WorkflowIssueRecord.subjectKey", "WorkflowIssueRecord.subjectUrl", "ServiceExposure.externalDnsRecordId", "ServiceExposure.externalAccessAppId", "ServiceExposure.errorCode",
];

const SRC = join(__dirname, "..");

/** The two transformers that clean: any other transformer (a date, a number) says nothing about NUL and surrogates. */
const CLEANING = [WELL_FORMED_TEXT, WELL_FORMED_JSON];

/** The column types that hold a string a person or a program can fill. `uuid`, numbers, dates and booleans cannot hold a NUL. */
const STRING_KINDS = new Set(["varchar", "character varying", "char", "character", "citext", "string", "String"]);

const KINDS = new Set(["jsonb", "json", "simple-json", "simple-array", "text"]);

async function columns(): Promise<{ name: string; kind: string; transformer: unknown; string: boolean }[]> {
  // TypeORM keeps one store for the whole process, so another spec's probe entity is in it whenever that file ran
  // first, and the order of the files differs between machines. Only the app's entities, and what they extend, count.
  const own = new Set<unknown>();
  for await (const file of new Bun.Glob("**/*.entity.ts").scan({ cwd: SRC })) {
    for (const value of Object.values((await import(join(SRC, file))) as Record<string, unknown>)) {
      for (let target: unknown = value; typeof target === "function" && target !== Function.prototype; target = Object.getPrototypeOf(target)) own.add(target);
    }
  }
  return getMetadataArgsStorage().columns.filter((column) => own.has(column.target)).map((column) => {
    const type = column.options.type;
    const kind = typeof type === "string" ? type : (type as { name?: string } | undefined)?.name ?? "";
    const text = column.options.array === true && kind === "text" ? "text" : kind;
    // A `@Column()` with no type, or a `String` type, is a string column when its TypeScript type says so.
    const design: unknown = Reflect.getMetadata("design:type", (column.target as { prototype: object }).prototype, column.propertyName);
    const string = STRING_KINDS.has(kind) || ((kind === "" || kind === "String") && design === String);
    return { name: `${(column.target as { name: string }).name}.${column.propertyName}`, kind: text, transformer: column.options.transformer, string };
  });
}

describe("[TC-PDHOST-058] every jsonb and text column is classified, so a new one cannot skip the question", () => {
  it("has a cleaning transformer on each jsonb, json, text and array column, or a reason it needs none", async (): Promise<void> => {
    const walked = (await columns()).filter((column) => KINDS.has(column.kind));
    expect(walked.length).toBeGreaterThan(40);
    const undecided = walked.filter((column) => !CLEANING.includes(column.transformer as never) && !(column.name in EXCEPTIONS)).map((column) => column.name);
    expect(undecided).toEqual([]);
  });

  it("keeps no exception for a column that has a transformer, or no longer exists", async (): Promise<void> => {
    const all = await columns();
    const known = new Map(all.map((column) => [column.name, column]));
    const stale = Object.keys(EXCEPTIONS).filter((name) => !known.has(name) || CLEANING.includes(known.get(name)?.transformer as never));
    expect(stale).toEqual([]);
  });

  it("leaves no exception open: each names why it is safe", (): void => {
    expect(Object.entries(EXCEPTIONS).filter(([, reason]) => /^OPEN/.test(reason) || reason.length < 8)).toEqual([]);
  });

  it("puts the transformer on every varchar fed from outside", async (): Promise<void> => {
    const all = new Map((await columns()).map((column) => [column.name, column]));
    const bare = FED_VARCHARS.filter((name) => !CLEANING.includes(all.get(name)?.transformer as never));
    expect(bare).toEqual([]);
  });

  it("answers the question for every string-typed column too: a varchar, a citext, a typed string", async (): Promise<void> => {
    const strings = (await columns()).filter((column) => column.string && !KINDS.has(column.kind));
    expect(strings.length).toBeGreaterThan(100);
    const safe = new Set(Object.values(VARCHAR_SAFE).flat());
    const undecided = strings.filter((column) => !CLEANING.includes(column.transformer as never) && !safe.has(column.name)).map((column) => column.name);
    expect(undecided).toEqual([]);
    const gone = [...safe].filter((name) => !strings.some((column) => column.name === name && !CLEANING.includes(column.transformer as never)));
    expect(gone).toEqual([]);
  });

  it("counts the app's own entities only, not one another spec declared in the same process", async (): Promise<void> => {
    class Stray {}
    const before = (await columns()).length;
    const stored = getMetadataArgsStorage().columns;
    stored.push({ target: Stray, propertyName: "id", mode: "regular", options: { type: "varchar" } });
    try {
      expect((await columns()).length).toBe(before);
    } finally {
      stored.splice(stored.findIndex((column) => column.target === Stray), 1);
    }
  });

  it("recognizes a bare varchar, a bare citext and an untyped string column", (): void => {
    for (const kind of ["varchar", "citext", "character varying", "char", "string"]) expect(STRING_KINDS.has(kind)).toBe(true);
    expect(STRING_KINDS.has("uuid")).toBe(false);
  });

  it("[TC-PDHOST-069] gives WorkClaim.sessionKey the reason that is true of it, not the claim fields' reason", (): void => {
    const reasons = Object.entries(VARCHAR_SAFE).filter(([, names]) => names.includes("WorkClaim.sessionKey")).map(([reason]) => reason);
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toMatch(/session the host reported/);
    expect(reasons[0]).not.toMatch(/CLAIM_/);
  });

  it("does not take another transformer for a cleaning one", (): void => {
    expect(CLEANING.includes({ to: (value: unknown) => value, from: (value: unknown) => value } as never)).toBe(false);
  });

  it("makes the transformers clean what they are given", (): void => {
    expect(WELL_FORMED_TEXT.to("a\u0000b\ud800c")).toBe("a�b�c");
    expect(WELL_FORMED_TEXT.to(["a\u0000", "ok"])).toEqual(["a�", "ok"]);
    expect(WELL_FORMED_JSON.to({ "k\u0000": ["x\ud800", 1, null] })).toEqual({ "k�": ["x�", 1, null] });
  });
});
