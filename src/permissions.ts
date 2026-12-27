/** Matches requests with permission rows, with the same rules as the PHP edition. */
import type { Id } from './source';

export const ADMINISTRATOR = 'administrator';

const trim = (path: string): string => path.replace(/^\/+|\/+$/g, '');

/** `*` stands for any text, slashes included. */
export function pathMatches(pattern: string, path: string): boolean {
  const parts = pattern.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&'));
  return new RegExp(`^${parts.join('.*')}$`, 's').test(path);
}

export interface Permission {
  slug: string;
  httpMethod: string;
  httpPath: string;
}

/** `path` is below the panel's mount point. A row with no method and no path allows everything. */
export function allows(permission: Permission, method: string, path: string): boolean {
  if (!permission.httpMethod && !permission.httpPath) {
    return true;
  }
  // The PHP edition puts the prefix before the rule, so a rule must start with a slash (or "*").
  const wanted = trim('admin/' + trim(path));
  return permission.httpPath.split(/\r?\n/).some((line) => {
    let [methods, rule] = [permission.httpMethod, line];
    if (line.includes(':')) {
      [methods, rule] = line.split(':') as [string, string];
    }
    const allowed = methods.split(',').filter(Boolean).map((one) => one.toUpperCase());
    return (allowed.length === 0 || allowed.includes(method)) && pathMatches(trim('admin' + rule), wanted);
  });
}

/** The signed-in admin. */
export class User {
  constructor(
    readonly id: Id,
    readonly username: string,
    readonly name: string,
    readonly password: string,
    readonly roleIds: Id[],
    /** Role slugs. */
    readonly roles: string[],
    /** Those of the account, of its roles, and of the accounts below it in the user hierarchy. */
    readonly permissions: Permission[],
    readonly permissionIds = new Set<Id>(),
    /** The highest level of the roles. */
    readonly level = 0,
  ) {}

  /** The IDs of the roles of the accounts below, for the menu. */
  inheritedRoles = new Set<Id>();

  get isAdministrator(): boolean {
    return this.roles.includes(ADMINISTRATOR);
  }

  can(slug: string): boolean {
    return this.isAdministrator || this.permissions.some((permission) => permission.slug === slug);
  }

  mayOpen(method: string, path: string): boolean {
    return this.permissions.some((permission) => allows(permission, method, path));
  }
}
