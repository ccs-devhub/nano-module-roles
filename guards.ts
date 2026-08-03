/**
 * GR-L3: the dangerous-permission denylist. A role carrying any of
 * these is listed inside the grant confirm prompt, and the restore
 * path never re-applies such a role by automation (EX9). Leaf
 * module — several pipelines import it, it imports nothing.
 */
export const PRIVILEGED_ROLE_PERMISSIONS: readonly string[] = [
  'Administrator',
  'ManageRoles',
  'ManageGuild',
  'ManageChannels',
  'KickMembers',
  'BanMembers',
  'ModerateMembers',
  'ManageMessages',
  'MentionEveryone',
  'ManageWebhooks',
];

/** The privileged subset of a role's current permission names. */
export function privilegedPermissionNames(
  permissions: string[]
): string[] {
  return permissions.filter((name: string): boolean => {
    return PRIVILEGED_ROLE_PERMISSIONS.includes(name);
  });
}
