// Built-in roles have a translated name; a custom role (from the server's
// access control) shows its key, since nothing else names it.
export type RoleWords = { roleAdmin: string; roleUser: string; roleModerator: string };

export function roleLabel(role: string, words: RoleWords): string {
  const builtIn: Record<string, string> = {
    admin: words.roleAdmin,
    user: words.roleUser,
    moderator: words.roleModerator,
  };
  return builtIn[role] ?? role;
}
