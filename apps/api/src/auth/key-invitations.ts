/**
 * What the auth router asks about the invitations API keys made (`key-boundary.ts`), before Better Auth, which cannot tell
 * them from a person's, looks at them. Answered by `people/key-invitations.service.ts`.
 */
export interface InvitationRules {
  /** One that a person made may be accepted, as far as this is concerned. One of a key only while its permission lasts, and only by the account it was made for. */
  mayAccept: (invitationId: string, userId: string) => Promise<boolean>;
  /** A person is about to invite: ends what a key made that would be in the way. */
  beforePersonInvites: (inviting: PersonInvites) => Promise<void>;
}

export interface PersonInvites {
  inviterId: string;
  organizationId: string;
  email: string;
  /** The roles asked for, as Better Auth stores them. */
  role: string;
  /** Whether they asked to send again what waits. */
  resend: boolean;
  /** Where the request came from, for the audit row of what it cancels. */
  clientAddress: string | null;
}

let rules: InvitationRules | null = null;

/** Set once, where the server is put together. */
export function setInvitationRules(next: InvitationRules | null): void {
  rules = next;
}

export async function mayAcceptInvitation(invitationId: string, userId: string): Promise<boolean> {
  // ⚠ NOBODY TO ASK IS A NO: without an answer the router cannot tell a key's invitation from a person's.
  if (!rules) throw new Error("Nothing judges invitations yet");
  return rules.mayAccept(invitationId, userId);
}

export async function beforePersonInvites(inviting: PersonInvites): Promise<void> {
  await rules?.beforePersonInvites(inviting);
}
