// The actions PodoKit's modules record in the audit log. Each has a translated
// label under `auditActions` in every catalogue, keyed by the code with dots
// turned into underscores. The code itself stays on screen as quiet secondary
// text, so an admin can still match it against logs and the API.
export const BUILT_IN_AUDIT_ACTIONS = [
  "auth.signup",
  "auth.login",
  "auth.logout",
  "auth.password_change",
  "auth.email_change",
  "auth.password_reset",
  "auth.verification_sent",
  "auth.email_verified",
  "account.update",
  "account.delete",
  "session.revoke",
  "session.revoke_all",
  "session.revoke_others",
  "2fa.enable",
  "2fa.disable",
  "user.create",
  "user.update",
  "user.delete",
  "user.role_change",
  "user.password_set",
  "user.ban",
  "user.unban",
  "user.session_revoke",
  "user.session_revoke_all",
  "user.impersonate",
  "user.stop_impersonate",
  "organization.create",
  "organization.update",
  "organization.delete",
  "organization.invite",
  "organization.invite_cancel",
  "organization.invite_accept",
  "organization.invite_reject",
  "organization.member_add",
  "organization.member_remove",
  "organization.member_leave",
  "organization.member_role_change",
  "team.create",
  "team.update",
  "team.delete",
  "team.member_add",
  "team.member_remove",
  "team.member_leave",
  "team.manager_add",
  "team.manager_remove",
  "audit.pruned",
  "audit.dropped",
  "notifier.action",
  "notifier.config.update",
  "notifier.target.create",
  "notifier.target.update",
  "notifier.target.delete",
  "notifier.rule.create",
  "notifier.rule.update",
  "notifier.rule.delete",
  "notifier.telegram.link",
  "notifier.telegram.unlink",
] as const;

export function auditActionKey(code: string): string {
  return code.replaceAll(".", "_");
}

/** The translated label of a built-in action; a custom action shows its code. */
export function auditActionLabel(code: string, labels: Readonly<Record<string, string>>): string {
  return labels[auditActionKey(code)] ?? code;
}
