/**
 * Roles reach billing in three different spellings, so comparing the raw
 * strings would refuse legitimate callers:
 *
 * - SSO issues lowercase `user`, `garage`, `mechanic`, `single-garage`,
 *   `multiple-garage`.
 * - The subscription service passes the SSO role on unchanged (`user`,
 *   `mechanic`, ...); older subscriptions say `GARAGE`, `MECHANIC` or
 *   `CUSTOM`. Billing records it on the billing row as it arrived.
 * - SOS collapses everything to `USER` or `MECHANIC` before it calls verify,
 *   so a GARAGE customer's request says `MECHANIC`.
 *
 * Billing therefore compares the family a role belongs to, not its spelling:
 * that still stops a consumer from using a provider's plan (and the reverse),
 * which is what the check is for.
 */
export type RoleFamily = 'PROVIDER' | 'CONSUMER';

const PROVIDER_ROLES = new Set([
  'GARAGE',
  'MECHANIC',
  'SINGLE-GARAGE',
  'MULTIPLE-GARAGE',
]);

const CONSUMER_ROLES = new Set(['USER', 'CUSTOM', 'CUSTOMER']);

/** undefined for a spelling billing has never seen; those compare literally. */
export function roleFamily(role: string): RoleFamily | undefined {
  const normalized = role.trim().toUpperCase();

  if (PROVIDER_ROLES.has(normalized)) {
    return 'PROVIDER';
  }
  if (CONSUMER_ROLES.has(normalized)) {
    return 'CONSUMER';
  }
  return undefined;
}

/**
 * True when two role spellings describe the same kind of account. Falls back
 * to a literal comparison when either side is a spelling billing does not
 * know, so an unrecognised role is never silently accepted.
 */
export function rolesMatch(stored: string, presented: string): boolean {
  if (stored.trim().toUpperCase() === presented.trim().toUpperCase()) {
    return true;
  }

  const storedFamily = roleFamily(stored);
  const presentedFamily = roleFamily(presented);

  return storedFamily !== undefined && storedFamily === presentedFamily;
}

/**
 * Stricter than rolesMatch, for choosing a plan: a mechanic must not buy a
 * garage plan, so only spellings of the SAME account type match - SSO's
 * "user" and the catalogue's "CUSTOMER" (or older "CUSTOM") are one customer;
 * "single-garage" / "multiple-garage" are garages. Unknown spellings compare
 * literally.
 */
export function planRoleMatches(planRole: string, userRole: string): boolean {
  return planRoleGroup(planRole) === planRoleGroup(userRole);
}

function planRoleGroup(role: string): string {
  const normalized = role.trim().toUpperCase();

  if (CONSUMER_ROLES.has(normalized)) {
    return 'CUSTOMER';
  }
  if (normalized.endsWith('GARAGE')) {
    return 'GARAGE';
  }
  return normalized;
}

/**
 * What billing stores on a row: the role exactly as it arrived (only trimmed),
 * never renamed or re-cased - "user" stays "user". Comparisons above ignore
 * case and spelling, so the stored value can stay original.
 */
export function normaliseRole(role: unknown): string | undefined {
  if (typeof role !== 'string') {
    return undefined;
  }

  return role.trim() || undefined;
}
